import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { normalizeRepositoryUrl } from '../../repository/repository-adapters.mjs';
import { collectScanInput, remoteReader } from '../../scan/scan-input.mjs';

const commit = 'a'.repeat(40);

test('selects an adapter, normalizes clone URLs and preserves nested GitLab groups', () => {
  for (const [host, platform, path] of [
    ['github.com', 'github', 'owner/repo'], ['gitlab.com', 'gitlab', 'group/subgroup/repo'],
    ['bitbucket.org', 'bitbucket', 'owner/repo'], ['gitee.com', 'gitee', 'owner/repo'],
  ]) {
    const { adapter, repository } = normalizeRepositoryUrl(` https://${host}/${path}.git/ `);
    assert.equal(adapter.id, platform);
    assert.equal(repository, `https://${host}/${path}.git`);
  }
});

test('rejects unsafe and unsupported repository URLs', () => {
  for (const url of [null, {}, 'http://gitee.com/a/b', 'https://gitee.com.evil.test/a/b', 'https://user@gitee.com/a/b',
    'https://gitee.com:443/a/b', 'https://gitee.com/a/../b/c', 'https://gitee.com/a/b/tree/master',
    'https://gitee.com/a/b?ref=master', 'https://gitee.com/a/b#anchor', 'https://gitlab.com/a/b/-/tree/main']) {
    assert.equal(normalizeRepositoryUrl(url), null);
  }
});

test('generates commit-pinned Gitee raw and evidence URLs with escaped paths', () => {
  const { adapter, repository } = normalizeRepositoryUrl('https://gitee.com/a/b');
  const path = '文档/a #.md';
  const encoded = '%E6%96%87%E6%A1%A3/a%20%23.md';
  assert.equal(adapter.rawUrl(repository, commit, path), `https://gitee.com/a/b/raw/${commit}/${encoded}`);
  assert.equal(adapter.sourceLink(repository, commit, path, 3), `https://gitee.com/a/b/blob/${commit}/${encoded}#L3`);
  assert.equal(adapter.sourceLink(repository, commit), `https://gitee.com/a/b/tree/${commit}`);
  assert.equal(adapter.sourceLink(repository, null), null);
  assert.equal(adapter.rawUrl(repository, commit, '../README.md'), null);
  assert.equal(adapter.sourceLink(repository, commit, path, 0), null);
});

test('Gitee raw follows one same-file redirect to its CDN and rejects other targets', async () => {
  const repository = 'https://gitee.com/a/b.git';
  const bytes = Buffer.from('# Fixture\n');
  const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const path = `/a/b/raw/${commit}/README.md`;
  for (const [target, allowed] of [
    [`https://raw.giteeusercontent.com${path}?signature=fixture`, true],
    [`https://other.example${path}`, false],
    [`https://raw.giteeusercontent.com${path}/other`, false],
  ]) {
    const calls = [];
    const read = remoteReader(repository, commit, async (url, options) => {
      calls.push({ url, redirect: options.redirect, credentials: options.credentials });
      return calls.length === 1 ? Response.redirect(target) : new Response(bytes);
    });
    const result = await collectScanInput([{ path: 'README.md', oid }], read);
    assert.equal(result.documents.size, allowed ? 1 : 0);
    assert.equal(calls.length, allowed ? 2 : 1);
    assert.equal(calls[0].redirect, 'manual');
    if (allowed) assert.deepEqual(calls[1], { url: target, redirect: 'error', credentials: 'omit' });
    else assert.equal(result.skipped[0].reason, 'unavailable');
  }
});
