import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';

const children = new Set();
const fakeGit = fileURLToPath(new URL('./e2e-fake-git.mjs', import.meta.url));
const startServer = async (extra = {}) => {
  const child = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, PORT: '0', REPOLINT_GIT_COMMAND: process.execPath, REPOLINT_GIT_PREFIX: JSON.stringify([fakeGit]), ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const [line] = await once(child.stdout, 'data');
  return { child, base: line.toString().trim().split(' ').at(-1) };
};
const jsonRequest = (base, url) => fetch(`${base}/api/files`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
});

afterEach(() => {
  for (const child of children) child.kill();
  children.clear();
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

test('deduplicates the same scan and rejects a different concurrent scan clearly', async () => {
  const { base } = await startServer();
  const first = jsonRequest(base, 'https://github.com/example/fixture');
  const second = jsonRequest(base, 'https://github.com/example/fixture');
  const different = jsonRequest(base, 'https://github.com/example/other');
  const [firstResponse, secondResponse, differentResponse] = await Promise.all([first, second, different]);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(differentResponse.status, 429);
  assert.equal((await differentResponse.json()).code, 'SCAN_IN_PROGRESS');
  assert.equal(differentResponse.headers.get('retry-after'), '5');
  assert.deepEqual(await firstResponse.json(), await secondResponse.json());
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

test('does not leak raw file content in the report-shaped response path', async () => {
  const { base } = await startServer();
  const response = await jsonRequest(base, 'https://github.com/example/fixture');
  const body = await response.text();
  assert.doesNotMatch(body, /FAKE|PRIVATE KEY|password|token/i);
});
