import { createHash } from 'node:crypto';
import { adapterForRepository } from '../repository/repository-adapters.mjs';

export const scanLimits = { fileBytes: 1024 * 1024, totalBytes: 8 * 1024 * 1024, files: 120, milliseconds: 45_000, lineLength: 64 * 1024, concurrency: 4 };
export const gitScanLimits = { ...scanLimits, totalBytes: 32 * 1024 * 1024, files: 20_000, milliseconds: 60_000, remoteFiles: scanLimits.files, remoteBytes: scanLimits.totalBytes, remoteMilliseconds: scanLimits.milliseconds, batchFiles: 32 };
const generated = /(?:^|\/)(?:node_modules|vendor|dist|generated|__generated__|coverage)(?:\/|$)|\.min\.js$/i;
const binary = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|jar|wasm|exe|dll|woff2?|ttf|mp[34]|bin)$/i;
const basename = path => path.split('/').at(-1);
const lfsPointer = /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[\w.-]+ sha256:[a-f0-9]{64}\r?\n)*oid sha256:[a-f0-9]{64}\r?\nsize \d+\r?\n?$/;

export const isStylesheet = path => /\.css$/i.test(path);

export function priority(path) {
  if (/^(?:readme(?:\.[^.]+)?|package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(?:py|cfg)|pipfile|cargo\.toml|go\.mod|pom\.xml|gemfile|composer\.json|build\.gradle(?:\.kts)?|[^/]+\.csproj|pnpm-workspace\.yaml)$/i.test(basename(path))) return 0;
  if (/^\.env(?:\.|$)|\.(?:pem|key|pfx|p12)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i.test(basename(path))) return 1;
  if (/\.(?:bat|cmd|ps1|vbs|sh)$/i.test(path) || /^(?:makefile|dockerfile|compose\.ya?ml|\.gitattributes)$/i.test(basename(path))) return 2;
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

export function gitBatchReader(runBatch, fallback, { deadline = performance.now() + gitScanLimits.remoteMilliseconds, remoteFiles = gitScanLimits.remoteFiles, remoteBytes = gitScanLimits.remoteBytes } = {}) {
  let remoteAttempts = 0;
  let used = 0;
  let reserved = 0;
  const read = async (entry, options) => {
    const time = Math.floor(deadline - performance.now());
    if (time <= 0) return { reason: 'remote-time' };
    if (remoteAttempts >= remoteFiles) return { reason: 'remote-count' };
    const cap = Math.min(options.cap, remoteBytes - used - reserved);
    if (cap <= 0) return { reason: 'remote-budget' };
    remoteAttempts++;
    reserved += cap;
    let bytes = 0;
    const timeout = AbortSignal.timeout(time);
    const signal = AbortSignal.any([options.signal, timeout]);
    try {
      const result = await fallback(entry, { cap, signal, consume: size => { bytes = Math.min(cap, bytes + size); } });
      return result.reason === 'size' && cap < options.cap ? { reason: 'remote-budget' } : result;
    } catch (error) {
      if (timeout.aborted) return { reason: 'remote-time' };
      throw error;
    } finally {
      reserved -= cap;
      used += bytes;
      options.consume(bytes);
    }
  };
  read.remoteRemaining = () => remoteBytes - used - reserved;
  read.localSize = entry => Number.isSafeInteger(entry.size) && entry.size >= 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.oid) ? entry.size : null;
  read.batch = async (entries, cap, signal) => {
    const local = [...new Map(entries.filter(entry => read.localSize(entry) !== null && entry.size <= cap).map(entry => [entry.oid, entry])).values()];
    const blobs = new Map();
    if (local.length) {
      const output = await runBatch(local, signal);
      let offset = 0;
      for (const { oid, size } of local) {
        const header = Buffer.from(`${oid} blob ${size}\n`);
        const end = offset + header.length + size;
        if (!header.equals(output.subarray(offset, offset + header.length)) || output[end] !== 10) throw new Error('Unexpected Git blob framing');
        const bytes = output.subarray(offset + header.length, end);
        const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`).update(bytes).digest('hex');
        blobs.set(oid, hash === oid ? { bytes } : { reason: 'integrity' });
        offset = end + 1;
      }
      if (offset !== output.length) throw new Error('Unexpected Git batch output');
    }
    return (entry, options) => {
      if (entry.size > cap) return { reason: 'size' };
      const result = blobs.get(entry.oid);
      if (!result) return read(entry, options);
      options.consume(entry.size);
      return result;
    };
  };
  return read;
}

export async function collectScanInput(entries, read, limits = scanLimits, scanDeadline = Infinity) {
  const milliseconds = Math.max(0, Math.min(limits.milliseconds, Math.floor(scanDeadline - performance.now())));
  const deadline = performance.now() + milliseconds;
  const documents = new Map();
  const skipped = [];
  let bytes = 0;
  let attempts = 0;
  const groups = [[], [], [], []];
  const ordered = [...entries].sort((left, right) => Number(left.path.includes('/')) - Number(right.path.includes('/')) || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  for (const entry of ordered) {
    const reason = entry.path.startsWith('\0') ? 'path-encoding' : entry.submodule ? 'submodule' : entry.mode === '120000' ? 'symlink' :
      !isStylesheet(entry.path) && generated.test(entry.path) ? 'generated' : binary.test(entry.path) ? 'binary' : null;
    if (reason) skipped.push({ path: entry.path, reason });
    else groups[priority(entry.path)].push(entry);
  }
  const populated = groups.filter(group => group.length);
  for (const [index, group] of populated.entries()) {
    const laterGroups = populated.length - index - 1;
    const attemptLimit = limits.files - laterGroups * Math.floor(limits.files / populated.length);
    const byteLimit = limits.totalBytes - laterGroups * Math.floor(limits.totalBytes / populated.length);
    const groupDeadline = deadline - laterGroups * Math.floor(milliseconds / populated.length);
    for (let offset = 0; offset < group.length;) {
      const time = Math.floor(groupDeadline - performance.now());
      const remaining = byteLimit - bytes;
      const reason = time <= 0 ? 'time' : attempts >= attemptLimit ? 'count' : remaining <= 0 ? 'budget' : null;
      if (reason) {
        for (const { path } of group.slice(offset)) skipped.push({ path, reason });
        break;
      }
      const cap = Math.min(remaining, limits.fileBytes);
      const concurrency = limits.concurrency ?? scanLimits.concurrency;
      const batch = [];
      let reserved = 0;
      let remote = 0;
      const remoteCapacity = read.remoteRemaining?.() ?? Infinity;
      const batchLimit = Math.min(limits.batchFiles ?? concurrency, attemptLimit - attempts, group.length - offset);
      for (let index = 0; index < batchLimit; index++) {
        const entry = group[offset + index];
        const localSize = read.localSize?.(entry) ?? null;
        const cost = localSize === null ? cap : localSize > cap ? 0 : localSize;
        if (reserved + cost > remaining || (localSize === null && remote >= concurrency)) break;
        if (localSize === null && remote && remoteCapacity > 0 && (remote + 1) * cap > remoteCapacity) break;
        reserved += cost;
        if (localSize === null) remote++;
        batch.push(entry);
      }
      const signal = AbortSignal.timeout(time);
      attempts += batch.length;
      offset += batch.length;
      let reader = read;
      if (read.batch) {
        try { reader = await read.batch(batch, cap, signal); }
        catch { reader = () => ({ reason: signal.aborted ? 'time' : 'unavailable' }); }
      }
      const results = await Promise.all(batch.map(entry => inspect(entry, cap, signal, reader)));
      for (const [index, result] of results.entries()) {
        const { path } = batch[index];
        bytes += result.bytes;
        if (result.reason) skipped.push({ path, reason: result.reason });
        if (result.lines) documents.set(path, result.lines);
      }
    }
  }
  return { documents, skipped, bytes, limits };

  async function inspect(entry, cap, signal, reader) {
    let bytes = 0;
    const skip = reason => ({ bytes, reason });
    try {
      const result = await reader(entry, { cap, signal, consume: size => { bytes = Math.min(cap, bytes + size); } });
      if (result.reason) return skip(result.reason === 'size' && cap < limits.fileBytes ? 'budget' : result.reason);
      const data = result.bytes;
      const utf16 = /\.ps1$/i.test(entry.path) && (data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' :
        data[0] === 0xff && data[1] === 0xfe && !(data[2] === 0 && data[3] === 0) ? 'utf-16le' : null);
      if (!utf16 && data.includes(0)) return skip('binary');
      let content;
      try { content = new TextDecoder(utf16 || 'utf-8', { fatal: true }).decode(data); }
      catch {
        if (!/\.(?:bat|cmd)$/i.test(entry.path)) return skip('encoding');
        try { content = new TextDecoder('gbk', { fatal: true }).decode(data); }
        catch { return skip('encoding'); }
      }
      if (/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(content)) return skip('binary');
      if (!utf16 && data.length < 1024 && lfsPointer.test(content)) return skip('lfs-pointer');
      const lines = content ? content.split(/\r\n|\n|\r/) : [];
      if (lines.at(-1) === '') lines.pop();
      let reason = null;
      const width = utf16 ? 2 : 1;
      const codeUnit = offset => utf16 === 'utf-16le' ? data[offset] + 256 * data[offset + 1] :
        utf16 === 'utf-16be' ? 256 * data[offset] + data[offset + 1] : data[offset];
      let start = utf16 ? 2 : data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0;
      let lineIndex = 0;
      for (let offset = start; offset <= data.length; offset += width) {
        const unit = codeUnit(offset);
        if (offset < data.length && unit !== 10 && unit !== 13) continue;
        if (offset - start > limits.lineLength) {
          lines[lineIndex] = null;
          reason = 'long-line';
        }
        if (unit === 13 && codeUnit(offset + width) === 10) offset += width;
        start = offset + width;
        lineIndex++;
      }
      return { bytes, reason, lines };
    } catch {
      return skip(signal.aborted ? 'time' : 'unavailable');
    }
  }
}
