import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { repositoryError } from './repository-error.mjs';
import { collectScanInput, remoteReader } from './scan-input.mjs';
import { buildReport, safePath } from './scan-report.mjs';

const run = promisify(execFile);
const dist = new URL('./dist/', import.meta.url);
const debugConfig = new URL('./debug-repositories.json', import.meta.url);
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const providers = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
const gitCommand = process.env.REPOLINT_GIT_COMMAND ?? 'git';
const gitPrefix = process.env.REPOLINT_GIT_PREFIX ? JSON.parse(process.env.REPOLINT_GIT_PREFIX) : [];
const activeScans = new Map();

function repositoryUrl(input) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  const match = /^https:\/\/([^/]+)\/([\w.-]+(?:\/[\w.-]+)*)\/?$/i.exec(input.trim());
  if (!match) return null;
  const provider = match[1].toLowerCase();
  const parts = match[2].replace(/\.git$/, '').split('/');
  if (!providers.has(provider) || parts.length < 2 ||
      (provider !== 'gitlab.com' && parts.length !== 2) ||
      !parts.every(part => /^[\w][\w.-]*$/.test(part))) return null;
  return `https://${provider}/${parts.join('/')}.git`;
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

async function listFiles(url, includeReport) {
  const parent = resolve(tmpdir());
  const workspace = resolve(await mkdtemp(join(parent, 'repolint-')));
  if (dirname(workspace) !== parent || !workspace.startsWith(join(parent, 'repolint-'))) {
    throw new Error('Unexpected temporary directory');
  }
  const repository = join(workspace, 'repository');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(workspace, 'unused-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  const git = (gitStage, args) => run(gitCommand, [...gitPrefix, ...[
    '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
    '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=15',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    ...args,
  ]], { cwd: workspace, env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }).catch(error => {
    error.gitStage = gitStage;
    throw error;
  });

  let readFailed = false;
  try {
    const clone = await git('clone', [
      'clone', '--bare', '--depth=1', '--filter=blob:none', '--no-tags',
      '--no-recurse-submodules', '--template=', '--', url, repository,
    ]);
    if (clone.stderr.includes('You appear to have cloned an empty repository.')) {
      const result = { commit: null, files: [] };
      if (includeReport) result.report = buildReport([], await collectScanInput([], null), { repository: url });
      return result;
    }
    const head = await git('rev-parse', ['-C', repository, 'rev-parse', '--verify', 'HEAD']);
    const commit = head.stdout.trim();
    const { stdout } = await git('ls-tree', ['-C', repository, 'ls-tree', '-rz', '--full-tree', commit]);
    const entries = stdout.split('\0').filter(Boolean).map(entry => {
      const separator = entry.indexOf('\t');
      const [mode, , oid] = entry.slice(0, separator).split(' ');
      return { path: entry.slice(separator + 1), submodule: mode === '160000', mode, oid };
    });
    const files = entries.map(({ path, submodule }) => ({ path: safePath(path), submodule }));
    const result = { commit, files };
    if (includeReport) {
      const input = await collectScanInput(entries, remoteReader(url, commit));
      result.report = buildReport(entries, input, { repository: url, commit });
    }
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
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(result));
}

function scanBusy(response, url) {
  response.setHeader('Retry-After', '5');
  return json(response, 429, {
    code: 'SCAN_IN_PROGRESS',
    error: url ? '正在读取另一个仓库，请等待当前扫描完成后再试。' : '正在读取仓库，请等待当前扫描完成后再试。',
  });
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
  if (request.method !== 'POST' || request.url !== '/api/files') {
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
        return json(response, 413, { error: '链接太长。' });
      }
      chunks.push(chunk);
    }
    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return json(response, 400, { error: '无法读取请求。' });
    }
    const url = repositoryUrl(input?.url);
    if (!url) return json(response, 400, { error: '请输入 GitHub、GitLab.com 或 Bitbucket 的公开仓库 HTTPS 首页链接。' });
    const key = `${url}\u0000${input.report === true ? 'report' : 'files'}`;
    const current = activeScans.get(key);
    if (current) return json(response, 200, await current);
    if (activeScans.size > 0) return scanBusy(response, url);
    const scan = listFiles(url, input.report === true);
    activeScans.set(key, scan);
    try {
      return json(response, 200, await scan);
    } finally {
      activeScans.delete(key);
    }
  } catch (error) {
    const { status, body } = repositoryError(error);
    return json(response, status, body);
  }
});

server.listen(port, host, () => console.log(`RepoLint: http://${host}:${server.address().port}`));
