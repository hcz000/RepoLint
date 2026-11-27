import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { repositoryError } from '../repository/repository-error.mjs';
import { normalizeRepositoryUrl } from '../repository/repository-adapters.mjs';
import { createAiReview } from '../ai/ai-review.mjs';
import { listFiles } from '../scan/repository-scan.mjs';
import { createScanQueue } from '../scan/scan-queue.mjs';

export { listFiles };

const dist = new URL('../../dist/', import.meta.url);
const debugConfig = new URL('../../debug-repositories.json', import.meta.url);
const defaultDebugRepositories = [
  { name: 'GitHub 示例 · octocat/Hello-World', url: 'https://github.com/octocat/Hello-World' },
];
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const responseBytes = 16 * 1024 * 1024;
const ai = createAiReview();
const scans = createScanQueue(async ({ url, includeReport, aiSnapshot }) => {
  const result = await listFiles(url, includeReport);
  if (aiSnapshot) result.aiSnapshot = ai.remember(result.report);
  const body = JSON.stringify(result);
  if (Buffer.byteLength(body) > responseBytes) throw Object.assign(new Error(), { code: 'RESPONSE_TOO_LARGE' });
  return body;
}, { maxQueued: 4, maxSubscribers: 16 });

function repositoryUrl(input) {
  return normalizeRepositoryUrl(input)?.repository ?? null;
}

async function debugRepositories(response) {
  let content;
  try {
    content = await readFile(debugConfig, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return json(response, 200, defaultDebugRepositories);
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
    return json(response, 200, repositories.length ? repositories : defaultDebugRepositories);
  } catch {
    return json(response, 500, { error: 'debug-repositories.json 格式有误：请提供包含 name 和公开仓库 HTTPS 链接 url 的 JSON 数组。' });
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
      if (result.retryAfter) response.setHeader('Retry-After', result.retryAfter);
      return json(response, result.status, result.body);
    }
    const url = repositoryUrl(input?.url);
    if (!url) return json(response, 400, { error: '请输入 GitHub、GitLab.com、Bitbucket 或 Gitee 的公开仓库 HTTPS 首页链接。' });
    const identity = url.slice(8).startsWith('github.com/') ? url.toLowerCase() : url;
    const aiSnapshot = input.report === true && input.aiSnapshot === true;
    const key = `${identity}\u0000${aiSnapshot ? 'ai-snapshot' : input.report === true ? 'report' : 'files'}`;
    const subscription = scans.subscribe(key, { url, aiSnapshot, includeReport: input.report === true });
    if (!subscription) return scanBusy(response);
    response.once('close', subscription.cancel);
    if (response.destroyed) subscription.cancel();
    try {
      const body = await subscription.promise;
      if (body !== null) return jsonBody(response, 200, body);
    } finally {
      response.off('close', subscription.cancel);
    }
  } catch (error) {
    const { status, body } = repositoryError(error);
    return json(response, status, body);
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(port, host, () => console.log(`RepoLint: http://${host}:${server.address().port}`));
}
