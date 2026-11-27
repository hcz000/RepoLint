import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../cli/setup-cli.mjs', import.meta.url));
const repository = 'https:' + '//github.com/example/fixture';

async function cli(...args) {
  let result;
  try { result = { ...(await run(process.execPath, [script, ...args, '--json'])), code: 0 }; }
  catch (error) { result = error; }
  assert.equal(result.stderr, '');
  const value = JSON.parse(result.stdout);
  assert.equal(result.code, value.exitCode);
  return value;
}

test('setup CLI compares committed trees, not worktree changes or README line numbers', async () => {
  const parent = resolve(tmpdir());
  const prefix = join(parent, 'repolint-cli-test-');
  const cwd = resolve(await mkdtemp(prefix));
  assert.ok(dirname(cwd) === parent && cwd.startsWith(prefix));
  const git = async (...args) => (await run('git', ['-c', 'core.hooksPath=unused-hooks', '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd })).stdout.trim();
  const write = (name, data) => writeFile(join(cwd, name), data);
  const commit = async label => {
    await git('add', '--all');
    await git('commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  const local = ['--local', cwd, '--repository', repository];
  const compare = (base, head) => cli('compare', ...local, '--base', base, '--head', head);
  try {
    await git('init', '-q');
    await write('README.md', 'npm ci\nnpm start\n');
    await write('package.json', '{"scripts":{"start":"node app.js"}}');
    await write('package-lock.json', '{}');
    await write('app.js', 'throw new Error("Never execute target code");');
    const good = await commit('good');
    await rm(join(cwd, 'app.js'));
    const broken = await commit('removed entry');
    await write('README.md', '# Changed heading\n\nnpm ci\nnpm start\n');
    const moved = await commit('move evidence lines');
    await write('app.js', 'export {};');
    const fixed = await commit('restore entry');
    await write('README.md', 'npm ci\n');
    const unknown = await commit('remove startup documentation');
    await write('README.md', 'npm ci\nnpm start\n');
    const regression = await compare(good, broken);
    assert.equal(regression.exitCode, 1);
    assert.equal(regression.added.length, 1);
    assert.equal(regression.added[0].evidence[0].url, `${repository}/blob/${broken}/README.md#L2`);
    const stable = await compare(broken, moved);
    assert.equal(stable.exitCode, 0);
    assert.equal(stable.added.length, 0);
    assert.equal(stable.existing[0].evidence[0].line, 4);
    const repaired = await compare(moved, fixed);
    assert.equal(repaired.exitCode, 0);
    assert.equal(repaired.resolved.length, 1);
    assert.equal((await cli('scan', ...local)).exitCode, 2);
    const uncertain = await compare(unknown, broken);
    assert.equal(uncertain.exitCode, 2);
    assert.equal(uncertain.unconfirmed.length, 1);
    const missing = await compare('a'.repeat(40), fixed);
    assert.equal(missing.exitCode, 3);
    assert.equal(missing.code, 'LOCAL_COMMIT_UNAVAILABLE');
    await write('README.md', 'npm ci\nnpm start\nAlternate: npm run preview\n');
    const alternateCommit = await commit('document unavailable alternate');
    const alternate = await compare(fixed, alternateCommit);
    assert.equal(alternate.exitCode, 0);
    assert.equal(alternate.added.length, 0);
    assert.equal(alternate.contract.startPlans.find(plan => plan.role === 'alternative').status, 'blocked');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
