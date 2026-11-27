import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';

const enabled = process.env.REPOLINT_NETWORK_TEST === '1';
let child;

test('GitHub public repository network smoke test', { skip: !enabled, timeout: 90_000 }, async context => {
  const server = fileURLToPath(new URL('../../http/server.mjs', import.meta.url));
  child = spawn(process.execPath, [server], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const [line] = await once(child.stdout, 'data');
  const base = line.toString().trim().split(' ').at(-1);
  const response = await fetch(`${base}/api/files`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/octocat/Hello-World' }),
    signal: AbortSignal.timeout(80_000),
  });
  const result = await response.json();
  if (response.ok) {
    assert.ok(result.commit);
    assert.ok(result.files.some(file => file.path === 'README'));
    context.diagnostic('GitHub reachable: verified README in the public file tree');
    return;
  }
  assert.ok(['REMOTE_CONNECTION_ERROR', 'DNS_ERROR', 'TLS_ERROR', 'READ_TIMEOUT', 'REMOTE_UNAVAILABLE', 'REMOTE_RATE_LIMIT', 'REPOSITORY_NOT_VISIBLE'].includes(result.code), `unexpected network error: ${result.code}`);
  context.diagnostic(`GitHub did not return a usable tree: ${result.code}`);
});

after(() => child?.kill());
