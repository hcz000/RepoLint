import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { collectScanInput, gitBatchReader, gitScanLimits, remoteReader } from './scan-input.mjs';
import { buildReport, safePath } from './scan-report.mjs';

const run = promisify(execFile);
const gitCommand = process.env.REPOLINT_GIT_COMMAND ?? 'git';
const gitPrefix = process.env.REPOLINT_GIT_PREFIX ? JSON.parse(process.env.REPOLINT_GIT_PREFIX) : [];
const treeBytes = 8 * 1024 * 1024;
const treeEntries = gitScanLimits.files;
const pathBytes = 8 * 1024;
const packBytes = 128 * 1024 * 1024;
const configuredTimeout = Number(process.env.REPOLINT_SCAN_TIMEOUT_MS);
const scanMilliseconds = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 60_000 ? configuredTimeout : 60_000;

export async function listFiles(url, includeReport, local = null) {
  const started = performance.now();
  const deadline = started + scanMilliseconds;
  const remoteDeadline = Math.min(deadline, started + gitScanLimits.remoteMilliseconds);
  const parent = resolve(tmpdir());
  const workspace = resolve(await mkdtemp(join(parent, 'repolint-')));
  if (dirname(workspace) !== parent || !workspace.startsWith(join(parent, 'repolint-'))) {
    throw new Error('Unexpected temporary directory');
  }
  const repository = local ? resolve(local.directory) : join(workspace, 'repository');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT_|REPOLINT_AI_)/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(workspace, 'unused-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    ...(local ? { GIT_ALLOW_PROTOCOL: '' } : {}),
    LC_ALL: 'C',
  };
  const git = async (gitStage, args, { stdin, signal, maxBuffer = treeBytes, encoding = stdin ? 'buffer' : 'utf8' } = {}) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw Object.assign(new Error(), { code: 'SCAN_DEADLINE' });
    const command = run(gitCommand, [...gitPrefix, ...[
      '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
      '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=15',
      '-c', 'protocol.allow=never', '-c', `protocol.https.allow=${local ? 'never' : 'always'}`, '-c', 'fetch.unpackLimit=1',
      '-c', 'core.fsmonitor=false',
      ...args,
    ]], { cwd: workspace, env, timeout: remaining, maxBuffer, signal, encoding, windowsHide: true });
    if (stdin) {
      command.child.stdin.on('error', () => {});
      command.child.stdin.end(stdin);
    }
    const packDirectory = join(repository, 'objects', 'pack');
    let timer;
    let oversized = false;
    let packReadFailed = false;
    async function monitorPack() {
      try {
        let size = 0;
        for (const entry of await readdir(packDirectory, { withFileTypes: true })) {
          if (entry.isFile()) size += await stat(join(packDirectory, entry.name)).then(item => item.size, error => {
            if (error.code !== 'ENOENT') throw error;
            return 0;
          });
        }
        if (size > packBytes) {
          oversized = true;
          command.child.kill();
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          packReadFailed = true;
          command.child.kill();
        }
      }
    }
    let pending;
    if (gitStage === 'clone') timer = setInterval(() => {
      if (!pending) pending = monitorPack().finally(() => { pending = null; });
    }, 100);
    try {
      const result = await command;
      clearInterval(timer);
      await pending;
      if (gitStage === 'clone') await monitorPack();
      if (oversized) throw Object.assign(new Error(), { code: 'REPOSITORY_PACK_TOO_LARGE' });
      if (packReadFailed) throw Object.assign(new Error(), { code: 'PACK_MONITOR_IO' });
      if (performance.now() >= deadline) throw Object.assign(new Error(), { code: 'SCAN_DEADLINE' });
      return result;
    } catch (error) {
      clearInterval(timer);
      await pending;
      if (oversized) throw Object.assign(new Error(), { code: 'REPOSITORY_PACK_TOO_LARGE' });
      if (packReadFailed) throw Object.assign(new Error(), { code: 'PACK_MONITOR_IO' });
      error.gitStage = gitStage;
      throw error;
    } finally {
      clearInterval(timer);
      await pending;
    }
  };

  let readFailed = false;
  try {
    const clone = !local && await git('clone', [
      'clone', '--bare', '--depth=1', ...(includeReport ? [] : ['--filter=blob:none']), '--no-tags',
      '--no-recurse-submodules', '--template=', '--', url, repository,
    ]);
    if (clone && clone.stderr.includes('You appear to have cloned an empty repository.')) {
      const result = { commit: null, files: [] };
      if (includeReport) result.report = buildReport([], await collectScanInput([], null, gitScanLimits, deadline), { repository: url });
      return result;
    }
    const head = await git('rev-parse', ['-C', repository, 'rev-parse', '--verify', '--end-of-options', local ? `${local.commit ?? 'HEAD'}^{commit}` : 'HEAD']);
    const commit = head.stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Object.assign(new Error(), { code: 'INVALID_GIT_COMMIT' });
    const { stdout } = await git('ls-tree', ['-C', repository, 'ls-tree', '-rz', ...(includeReport ? ['-l'] : []), '--full-tree', commit], { encoding: 'buffer' });
    const entries = [];
    const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (let start = 0, end; start < stdout.length; start = end + 1) {
      end = stdout.indexOf('\0', start);
      if (end < 0 || end - start > pathBytes + 128 || entries.length >= treeEntries) {
        throw Object.assign(new Error(), { code: 'FILE_LIST_TOO_LARGE' });
      }
      const entry = stdout.subarray(start, end);
      const separator = entry.indexOf('\t');
      const rawPath = entry.subarray(separator + 1);
      if (separator < 0 || rawPath.length > pathBytes) throw Object.assign(new Error(), { code: 'FILE_LIST_TOO_LARGE' });
      const [mode, , oid, size] = entry.toString('ascii', 0, separator).split(/\s+/);
      let path;
      try { path = pathDecoder.decode(rawPath); }
      catch { path = `\0${entries.length + 1}`; }
      entries.push({ path, submodule: mode === '160000', mode, oid, size: /^\d+$/.test(size ?? '') ? Number(size) : null });
    }
    const files = entries.map(({ path, submodule }) => ({ path: safePath(path), submodule }));
    const result = { commit, files };
    if (includeReport) {
      const read = gitBatchReader(async (batch, signal) => {
        const stdin = batch.map(({ oid }) => `${oid}\n`).join('');
        const maxBuffer = batch.reduce((sum, { size }) => sum + size + 100, 0);
        return (await git('cat-file', ['-C', repository, 'cat-file', '--batch'], { stdin, signal, maxBuffer })).stdout;
      }, local ? async () => ({ reason: 'unavailable' }) : remoteReader(url, commit), { deadline: remoteDeadline });
      const input = await collectScanInput(entries, read, gitScanLimits, deadline);
      if (performance.now() >= deadline) throw Object.assign(new Error(), { code: 'SCAN_DEADLINE' });
      result.report = buildReport(entries, input, { repository: url, commit });
    }
    if (performance.now() >= deadline) throw Object.assign(new Error(), { code: 'SCAN_DEADLINE' });
    return result;
  } catch (error) {
    readFailed = true;
    throw error;
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
      if (!readFailed) throw error;
    });
  }
}
