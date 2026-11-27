import { createHash } from 'node:crypto';
import { adapterForRepository } from './repository-adapters.mjs';

export const scanLimits = { fileBytes: 1024 * 1024, totalBytes: 8 * 1024 * 1024, files: 120, milliseconds: 20_000, lineLength: 16_384 };
const generated = /(?:^|\/)(?:node_modules|vendor|dist|generated|__generated__|coverage)(?:\/|$)|\.min\.(?:js|css)$/i;
const binary = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|jar|wasm|exe|dll|woff2?|ttf|mp[34]|bin)$/i;
const basename = path => path.split('/').at(-1);

export function priority(path) {
  if (/^\.env(?:\.|$)/i.test(basename(path))) return 0;
  if (/^(?:readme(?:\.[^.]+)?|package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(?:py|cfg)|makefile|dockerfile|compose\.ya?ml|cargo\.toml|go\.mod|pom\.xml|gemfile)$/i.test(basename(path))) return 1;
  if (/\.(?:bat|cmd|ps1|vbs|sh|pem|key)$/i.test(path)) return 2;
  return 3;
}

export function remoteReader(repository, commit, fetchFile = fetch) {
  const adapter = adapterForRepository(repository);
  if (!adapter) throw new Error('Unsupported repository provider');
  return async (entry, { cap, signal, consume }) => {
    const url = adapter.rawUrl(repository, commit, entry.path);
    if (!url) return { reason: 'unavailable' };
    const options = { signal, redirect: 'error', credentials: 'omit' };
    let response = await fetchFile(url, { ...options, redirect: adapter.rawRedirectOrigin ? 'manual' : 'error' });
    if (adapter.rawRedirectOrigin && [301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) return { reason: 'unavailable' };
      const target = new URL(location, url);
      if (target.origin !== adapter.rawRedirectOrigin || target.username || target.password || target.pathname !== new URL(url).pathname) {
        return { reason: 'unavailable' };
      }
      response = await fetchFile(target.href, options);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { reason: 'unavailable' };
    }
    if (Number(response.headers.get('content-length')) > cap && !response.headers.get('content-encoding')) {
      await response.body.cancel();
      return { reason: 'size' };
    }
    const chunks = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        consume(value.byteLength);
        size += value.byteLength;
        if (size > cap) {
          await reader.cancel();
          return { reason: 'size' };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, size);
    const hash = createHash(entry.oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`).update(bytes).digest('hex');
    return hash === entry.oid ? { bytes } : { reason: 'integrity' };
  };
}

export async function collectScanInput(entries, read, limits = scanLimits, scanDeadline = Infinity) {
  const milliseconds = Math.max(0, Math.min(limits.milliseconds, Math.floor(scanDeadline - performance.now())));
  const signal = AbortSignal.timeout(milliseconds);
  const deadline = performance.now() + milliseconds;
  const documents = new Map();
  const skipped = [];
  let bytes = 0;
  let attempts = 0;
  const ordered = [...entries].sort((left, right) => priority(left.path) - priority(right.path) || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  for (const entry of ordered) {
    const skip = reason => skipped.push({ path: entry.path, reason });
    if (entry.submodule || entry.mode === '120000') { skip(entry.submodule ? 'submodule' : 'symlink'); continue; }
    if (generated.test(entry.path)) { skip('generated'); continue; }
    if (binary.test(entry.path)) { skip('binary'); continue; }
    if (signal.aborted || performance.now() >= deadline) { skip('time'); continue; }
    if (attempts >= limits.files) { skip('count'); continue; }
    const remaining = limits.totalBytes - bytes;
    if (remaining <= 0) { skip('budget'); continue; }
    const cap = Math.min(remaining, limits.fileBytes);
    attempts++;
    try {
      const result = await read(entry, { cap, signal, consume: size => { bytes = Math.min(limits.totalBytes, bytes + size); } });
      if (result.reason) { skip(result.reason === 'size' && cap < limits.fileBytes ? 'budget' : result.reason); continue; }
      const data = result.bytes;
      if (data.includes(0)) { skip('binary'); continue; }
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(data); }
      catch {
        if (!/\.(?:bat|cmd)$/i.test(entry.path)) { skip('encoding'); continue; }
        try { content = new TextDecoder('gbk', { fatal: true }).decode(data); }
        catch { skip('encoding'); continue; }
      }
      if (/[\x01-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(content)) { skip('binary'); continue; }
      const lines = content ? content.split(/\r\n|\n|\r/) : [];
      if (lines.at(-1) === '') lines.pop();
      if (lines.some(line => line.length > limits.lineLength)) skip('long-line');
      documents.set(entry.path, lines.map(line => line.length > limits.lineLength ? null : line));
    } catch {
      skip(signal.aborted ? 'time' : 'unavailable');
    }
  }
  return { documents, skipped, bytes, limits };
}
