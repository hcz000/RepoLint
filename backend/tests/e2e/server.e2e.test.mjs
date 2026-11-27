import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testFixtures } from '../fixtures/test-fixtures.mjs';

const children = new Set();
const fakeGit = fileURLToPath(new URL('../fixtures/e2e-fake-git.mjs', import.meta.url));
const server = fileURLToPath(new URL('../../http/server.mjs', import.meta.url));
const startServer = async (extra = {}) => {
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, PORT: '0', REPOLINT_GIT_COMMAND: process.execPath, REPOLINT_GIT_PREFIX: JSON.stringify([fakeGit]), ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const [line] = await once(child.stdout, 'data');
  return { child, base: line.toString().trim().split(' ').at(-1) };
};
const jsonRequest = (base, url, report = false) => fetch(`${base}/api/files`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, report }),
});

afterEach(() => {
  for (const child of children) child.kill();
  children.clear();
});

test('a scan timeout does not block queued requests', async () => {
  const { base } = await startServer({ REPOLINT_SCAN_TIMEOUT_MS: '2500' });
  const submit = (name, signal) => fetch(new URL('/api/files', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: new URL(name, 'https:' + '//github.com/example/').href }), signal,
  });
  const slow = submit('slow');
  await setTimeout(100);
  const controller = new AbortController();
  const abandoned = assert.rejects(submit('abandoned', controller.signal), { name: 'AbortError' });
  const queued = ['first', 'second', 'third'].map(name => submit(name));
  await setTimeout(100);
  assert.equal((await submit('full')).status, 429);
  controller.abort();
  await abandoned;
  let replacement;
  for (let retry = 0; retry < 10; retry++) {
    replacement = await submit('replacement');
    if (replacement.status !== 429) break;
    await setTimeout(20);
  }
  assert.equal(replacement.status, 200);
  const response = await slow;
  assert.equal(response.status, 504);
  assert.equal((await response.json()).code, 'READ_TIMEOUT');
  assert.deepEqual((await Promise.all(queued)).map(item => item.status), [200, 200, 200]);
});

test('serves both Vue pages and keeps server files private', async () => {
  const { base } = await startServer();
  const [home, debug, serverFile, missingApi] = await Promise.all([
    fetch(`${base}/`), fetch(`${base}/__debug`), fetch(`${base}/server.mjs`), fetch(`${base}/api/unknown`), fetch(`${base}/favicon.ico`),
  ]);
  assert.equal(home.status, 200);
  assert.equal(debug.status, 200);
  assert.equal(serverFile.status, 404);
  assert.equal(missingApi.status, 404);
  assert.equal((await fetch(`${base}/favicon.ico`)).status, 204);
  assert.match(await home.text(), /id=['"]app['"]/);
  assert.match(await debug.text(), /id=['"]app['"]/);
});

test('AI is opt-in and only accepts a server-issued snapshot', async () => {
  const endpoint = (base, input) => fetch(`${base}/api/ai-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const disabled = await startServer({ REPOLINT_AI_PROVIDER: '', REPOLINT_AI_MODEL: '', REPOLINT_AI_API_KEY: '', REPOLINT_AI_URL: '' });
  const unavailable = await endpoint(disabled.base, {});
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, 'AI_NOT_CONFIGURED');
  const enabled = await startServer({ REPOLINT_AI_PROVIDER: 'openai', REPOLINT_AI_MODEL: 'fixture', REPOLINT_AI_API_KEY: 'fixture', REPOLINT_AI_URL: '', REPOLINT_TEST_REPORT: '1' });
  const url = 'https://github.com/example/fixture';
  const badInput = await endpoint(enabled.base, { url, report: { invented: true } });
  assert.equal(badInput.status, 400);
  assert.equal((await badInput.json()).code, 'AI_SNAPSHOT_REQUIRED');
  const ordinary = await (await jsonRequest(enabled.base, url, true)).json();
  assert.equal(ordinary.aiSnapshot, undefined);
  const scan = await fetch(`${enabled.base}/api/files`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, report: true, aiSnapshot: true }),
  });
  assert.equal(scan.status, 200);
  const { aiSnapshot, ...withSnapshot } = await scan.json();
  assert.match(aiSnapshot, /^[a-f0-9-]{36}$/);
  assert.deepEqual(withSnapshot, ordinary);
});

test('shares duplicate scans, queues different scans and bounds queue saturation', async () => {
  const { base } = await startServer({ REPOLINT_TEST_CLONE_DELAY: '300' });
  const first = jsonRequest(base, 'https://github.com/example/fixture');
  const second = jsonRequest(base, 'https:' + '//github.com/Example/FIXTURE.git');
  const others = Array.from({ length: 5 }, (_, index) => jsonRequest(base, `https://github.com/example/other-${index}`));
  const [firstResponse, secondResponse, ...different] = await Promise.all([first, second, ...others]);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.deepEqual(different.map(response => response.status).sort(), [200, 200, 200, 200, 429]);
  const differentResponse = different.find(response => response.status === 429);
  assert.equal((await differentResponse.json()).code, 'SCAN_IN_PROGRESS');
  assert.equal(differentResponse.headers.get('retry-after'), '5');
  assert.deepEqual(await firstResponse.json(), await secondResponse.json());
});

test('rejects oversized Git packs and trees without returning incomplete snapshots', async () => {
  for (const [setting, code] of [['REPOLINT_TEST_PACK_LIMIT', 'REPOSITORY_PACK_TOO_LARGE'], ['REPOLINT_TEST_TREE_LIMIT', 'FILE_LIST_TOO_LARGE']]) {
    const { base } = await startServer({ [setting]: '1' });
    const response = await jsonRequest(base, 'https://github.com/example/fixture');
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.equal(result.code, code);
    assert.equal(result.files, undefined);
  }
});

test('Git pack monitor I/O failure is not reported as a timeout', async () => {
  const { base } = await startServer({ REPOLINT_TEST_PACK_IO: '1' });
  const response = await jsonRequest(base, 'https:' + '//github.com/example/.github');
  assert.equal(response.status, 500);
  assert.equal((await response.json()).code, 'PACK_MONITOR_IO');
});

test('invalid UTF-8 tree paths cannot merge into one fully scanned document', async () => {
  const { base } = await startServer({ REPOLINT_TEST_TREE_LIMIT: 'encoding' });
  const response = await jsonRequest(base, 'https:' + '//github.com/example/.github', true);
  assert.equal(response.status, 200);
  const { files, commit, report } = await response.json();
  assert.equal(new Set(files.map(item => item.path)).size, 2);
  assert.equal(report.coverage.total, 2);
  assert.equal(report.coverage.complete, 0);
  assert.equal(report.score, null);
  assert.deepEqual(report.coverage.skipped.map(item => item.reason), ['path-encoding', 'path-encoding']);
  assert.equal(report.limitations.filter(item => item.code === 'FILE-PATH-ENCODING' && item.url.endsWith(`/tree/${commit}`) && !item.location).length, 2);
});

test('enforces path and JSON response limits without returning a truncated list', async () => {
  for (const [mode, code] of [['path', 'FILE_LIST_TOO_LARGE'], ['response', 'RESPONSE_TOO_LARGE']]) {
    const { base } = await startServer({ REPOLINT_TEST_TREE_LIMIT: mode });
    const url = new URL('fixture', 'https:' + '//github.com/example/').href;
    const response = await jsonRequest(base, url);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, code);
  }
});

test('lists a default-commit tree through the HTTP API without running repository code', async () => {
  const { base } = await startServer();
  const response = await jsonRequest(base, 'https://github.com/example/fixture');
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.commit, '0123456789abcdef0123456789abcdef01234567');
  assert.deepEqual(result.files, [
    { path: 'README.md', submodule: false }, { path: 'package.json', submodule: false },
    { path: 'scripts/start.sh', submodule: false }, { path: 'vendor/fixture', submodule: true },
  ]);
});

test('rejects invalid input and reports the exact validation class', async () => {
  const { base } = await startServer();
  const invalid = await jsonRequest(base, 'https://example.com/not-supported');
  const malformed = await fetch(`${base}/api/files`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not-json' });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /GitHub|GitLab|Bitbucket/);
  assert.equal(malformed.status, 415);
  assert.match((await malformed.json()).error, /JSON/);
});

test('accepts Gitee repository links through the file list API', async () => {
  const { base } = await startServer();
  const response = await jsonRequest(base, 'https://gitee.com/example/fixture.git');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).files[0].path, 'README.md');
});

test('reads local Git blobs in batch without network or raw credential output', async () => {
  const { files } = testFixtures.find(item => item.id === 'tracked-dotenv');
  const preload = 'globalThis.fetch = async () => { throw new Error("Unexpected network request"); };';
  const { base } = await startServer({ REPOLINT_TEST_REPORT: '1', NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(preload).toString('base64')}` });
  const response = await jsonRequest(base, 'https://github.com/example/fixture', true);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(!/FAKE|PRIVATE KEY|mysql:\/\//i.test(body), 'HTTP response must not expose credential material');
  const report = JSON.parse(body).report;
  assert.equal(report.coverage.complete, files.length);
  assert.deepEqual(report.contract.configurationRequirements.map(item => [item.name, item.evidence.path, item.evidence.line]), [['OPENAI_API_KEY', '.env.example', 1]]);
  assert.match(report.findings.find(item => item.code === 'SEC-DOTENV').location.url, /0123456789abcdef0123456789abcdef01234567\/\.env#L1$/);
});
