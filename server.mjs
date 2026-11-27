import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { repositoryError } from './repository-error.mjs';
import { collectScanInput, gitBatchReader, gitScanLimits, remoteReader } from './scan-input.mjs';
import { buildReport, safePath } from './scan-report.mjs';
import { normalizeRepositoryUrl } from './repository-adapters.mjs';
import { createAiReview } from './ai-review.mjs';

const run = promisify(execFile);
const dist = new URL('./dist/', import.meta.url);
const debugConfig = new URL('./debug-repositories.json', import.meta.url);
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const gitCommand = process.env.REPOLINT_GIT_COMMAND ?? 'git';
const gitPrefix = process.env.REPOLINT_GIT_PREFIX ? JSON.parse(process.env.REPOLINT_GIT_PREFIX) : [];
const activeScans = new Map();
const waitingScans = [];
const maxQueued = 4;
const maxSubscribers = 16;
const treeBytes = 8 * 1024 * 1024;
const treeEntries = gitScanLimits.files;
const pathBytes = 8 * 1024;
const responseBytes = 16 * 1024 * 1024;
const packBytes = 128 * 1024 * 1024;
const configuredTimeout = Number(process.env.REPOLINT_SCAN_TIMEOUT_MS);
const scanMilliseconds = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 60_000 ? configuredTimeout : 60_000;
const ai = createAiReview();

function repositoryUrl(input) {
  return normalizeRepositoryUrl(input)?.repository ?? null;
}

async function debugRepositories(response) {
  let content;
  try {
    content = await readFile(debugConfig, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return json(response, 200, []);
    return json(response, 500, { error: '无法读取 debug-repositories.json，请检查文件权限。' });
  }
  try {
    const entries = JSON.parse(content.replace(/^\uFEFF/, ''));
    if (!Array.isArray(entries)) throw new Error();
    const repositories = entries.map(entry => {
      const url = repositoryUrl(entry?.url);
      if (!url || typeof entry?.name !== 'string' || !entry.name.trim()) throw new Error();
      return { name: entry.name.trim(), url };
    });
    return json(response, 200, repositories);
  } catch {
    return json(response, 500, { error: 'debug-repositories.json 格式有误：请提供包含 name 和公开仓库 HTTPS 链接 url 的 JSON 数组。' });
  }
}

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

function json(response, status, result) {
  return jsonBody(response, status, JSON.stringify(result));
}

function jsonBody(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

function scanBusy(response) {
  response.setHeader('Retry-After', '5');
  return json(response, 429, {
    code: 'SCAN_IN_PROGRESS',
    error: '扫描队列或当前任务的等待名额已满，请稍后重试。',
  });
}

function startNextScan() {
  const job = waitingScans.shift();
  if (!job) return;
  function finish(result) {
    activeScans.delete(job.key);
    for (const complete of job.subscribers) complete(result);
    startNextScan();
  }
  listFiles(job.url, job.includeReport).then(result => {
    if (job.aiSnapshot) result.aiSnapshot = ai.remember(result.report);
    const body = JSON.stringify(result);
    if (Buffer.byteLength(body) > responseBytes) throw Object.assign(new Error(), { code: 'RESPONSE_TOO_LARGE' });
    return body;
  }).then(
    body => finish({ status: 200, body }),
    error => {
      const { status, body } = repositoryError(error);
      finish({ status, body: JSON.stringify(body) });
    },
  );
}

async function serveFrontend(response, path, contentType) {
  let content;
  try {
    content = await readFile(new URL(path, dist));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (path === 'index.html') return json(response, 503, { error: '前端尚未构建，请先运行 npm run build。' });
      return json(response, 404, { error: '找不到前端资源。' });
    }
    return json(response, 500, { error: '无法读取本地前端文件。' });
  }
  response.writeHead(200, { 'Content-Type': contentType });
  response.end(content);
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (request.headers.host !== `${host}:${server.address().port}`) {
    return json(response, 403, { error: '请从本地地址访问。' });
  }
  if (request.method === 'GET') {
    if (request.url === '/favicon.ico') {
      response.writeHead(204);
      return response.end();
    }
    if (request.url === '/__debug/repositories') return debugRepositories(response);
    if (request.url === '/' || request.url === '/__debug') {
      return serveFrontend(response, 'index.html', 'text/html; charset=utf-8');
    }
    const asset = /^\/(assets\/[\w-]+\.(js|css))$/.exec(request.url);
    if (asset) {
      const contentType = asset[2] === 'js' ? 'text/javascript' : 'text/css';
      return serveFrontend(response, asset[1], `${contentType}; charset=utf-8`);
    }
  }
  if (request.method !== 'POST' || !['/api/files', '/api/ai-review'].includes(request.url)) {
    return json(response, 404, { error: '找不到这个地址。' });
  }
  if (request.headers['content-type'] !== 'application/json') {
    return json(response, 415, { error: '请求必须使用 JSON。' });
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 4096) {
        response.setHeader('Connection', 'close');
        return json(response, 413, { error: request.url === '/api/ai-review' ? '请求体不能超过 4 KiB。' : '链接太长。' });
      }
      chunks.push(chunk);
    }
    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return json(response, 400, { error: '无法读取请求。' });
    }
    if (request.url === '/api/ai-review') {
      const result = await ai.review(input?.token);
      return json(response, result.status, result.body);
    }
    const url = repositoryUrl(input?.url);
    if (!url) return json(response, 400, { error: '请输入 GitHub、GitLab.com、Bitbucket 或 Gitee 的公开仓库 HTTPS 首页链接。' });
    const identity = url.slice(8).startsWith('github.com/') ? url.toLowerCase() : url;
    const aiSnapshot = input.report === true && input.aiSnapshot === true;
    const key = `${identity}\u0000${aiSnapshot ? 'ai-snapshot' : input.report === true ? 'report' : 'files'}`;
    let job = activeScans.get(key);
    if (!job) {
      if (waitingScans.length >= maxQueued) return scanBusy(response);
      job = { key, url, aiSnapshot, includeReport: input.report === true, subscribers: new Set() };
      activeScans.set(key, job);
      waitingScans.push(job);
      if (activeScans.size === 1) startNextScan();
    }
    if (job.subscribers.size >= maxSubscribers) return scanBusy(response);
    const completion = Promise.withResolvers();
    job.subscribers.add(completion.resolve);
    function disconnect() { completion.resolve(null); }
    response.once('close', disconnect);
    if (response.destroyed) disconnect();
    try {
      const result = await completion.promise;
      if (result) return jsonBody(response, result.status, result.body);
    } finally {
      response.off('close', disconnect);
      job.subscribers.delete(completion.resolve);
      if (job.subscribers.size === 0) {
        const index = waitingScans.indexOf(job);
        if (index >= 0) {
          waitingScans.splice(index, 1);
          activeScans.delete(key);
        }
      }
    }
  } catch (error) {
    const { status, body } = repositoryError(error);
    return json(response, status, body);
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(port, host, () => console.log(`RepoLint: http://${host}:${server.address().port}`));
}
