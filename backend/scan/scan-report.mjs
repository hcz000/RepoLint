import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { adapterForRepository } from '../repository/repository-adapters.mjs';
import { isStylesheet, priority } from './scan-input.mjs';

const version = '2.6.2';
const categories = [
  ['documentation', '接手资料完整度', 40], ['windows', 'Windows 兼容性', 15],
  ['paths', '硬编码路径', 15], ['secrets', '凭据风险', 30],
];
const severityOrder = ['critical', 'high', 'medium', 'low', 'info'];
const readmeName = /^readme(?:\.[^.]+)?$/i;
const setupTopic = /\b(?:setup|install(?:ation)?|quick[\s_-]*start|getting[\s_-]*started|start(?:up)?|running)\b|安装|启动|快速开始|上手/i;
const alternativeStep = line => /^\s*(?:(?:[-*+]\s|\d+\.\s)\s*)?\*{0,2}(?:alternative|alternate|alternatively|备选(?:方式|命令)?|替代(?:方式|命令)?)\*{0,2}\s*[:：]\*{0,2}/i.test(line);
const manifestName = /^(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(?:py|cfg)|pipfile|cargo\.toml|go\.mod|pom\.xml|gemfile|composer\.json|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/i;
const lockRules = [
  [/^package\.json$/i, /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i],
  [/^pyproject\.toml$/i, /^(?:poetry|uv)\.lock$/i], [/^pipfile$/i, /^pipfile\.lock$/i],
  [/^cargo\.toml$/i, /^cargo\.lock$/i], [/^gemfile$/i, /^gemfile\.lock$/i], [/^composer\.json$/i, /^composer\.lock$/i],
];
const nodeLocks = { npm: /^(?:package-lock\.json|npm-shrinkwrap\.json)$/i, pnpm: /^pnpm-lock\.yaml$/i, yarn: /^yarn\.lock$/i, bun: /^bun\.lockb?$/i };
const windowsScript = /\.(?:bat|cmd|ps1|vbs)$/i;
const testPath = /(?:^|[/.])(?:tests?|testdata|testutils|testcerts|fixtures?|spec|e2e)(?:[/.]|$)/i;
const placeholder = /^(?:fake(?:[_-]|test|$)|example(?:[_-]|$)|sample(?:[_-]|$)|fixture(?:[_-]|$)|test[_-]?only(?:[_-]|$)|replace[_-]?me(?:[_-]|$)|your[_-]|placeholder(?:[_-]|$)|x+$)/i;
const pathLiteral = /(?:[A-Za-z]:[\\/]+[^\s'"`<>|;,]+|\/(?:Users|home|private\/var|opt|srv)\/[^\s'"`<>|;,]+|["'`]\/(?!\/|api\/|v\d\/)[^\s'"`<>|;,]+["'`])/gi;
const machinePrefix = /^(?:[A-Za-z]:|\/(?:Users|home|private\/var|var\/(?:home|users)|opt|srv)(?:\/|$))/i;
const spinKitName = /\bsk-(?:spinner-(?:rotating-plane|double-bounce|wave|wandering-cubes|pulse|chasing-dots|three-bounce|circle|cube-grid|fading-circle|folding-cube|wordpress)|inner-circle|double-bounce[12]|rotatePlane|doubleBounce|waveStretchDelay|wanderingCubeMove|pulseScaleOut|chasingDotsRotate|chasingDotsBounce|threeBounceDelay|circleBounceDelay|circleFadeDelay|cubeGridScaleDelay|innerCircle|foldCubeAngle)\b(?!-)/g;
const regexLiteralArgument = /\b(?:RegExp|re\.compile|regexp\.Compile|Regex::new)\s*\(\s*(?:r(?=["']))?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\$])*`)(?=\s*[,)]|\s*$)|\br(?:"(?=[^\S\r\n]*[\^\[])(?:\\.|[^"\\])*"|'(?=[^\S\r\n]*[\^\[])(?:\\.|[^'\\])*')/g;
const optionalStep = line => /^(?:\s*(?:[-*+]\s|\d+\.\s))?\s*\*{0,2}(?:optional(?:\s+(?:step|setup))?|可选(?:步骤)?)\*{0,2}\s*[:：]\*{0,2}/i.test(line);
const base = path => path.split('/').at(-1);
const directory = path => path.slice(0, path.lastIndexOf('/') + 1);
const normalize = path => path.replaceAll('\\', '/').replace(/^\.\//, '');
function relativePath(folder, path) {
  const value = normalize(path);
  if (/^(?:\/|[A-Za-z]:)/.test(value)) return null;
  const resolved = posix.normalize(`${folder}${value}`).replace(/\/$/, '');
  return resolved === '..' || resolved.startsWith('../') ? null : resolved === '.' ? '' : resolved;
}

function changeDirectory(folder, command) {
  const argument = command.trim().match(/^cd\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s'"`]+))\s*$/i)?.slice(1).find(Boolean);
  if (folder === null || !argument || !/^[\p{L}\p{N}_./\\ -]+$/u.test(argument) || argument === '-') return null;
  const path = relativePath(folder, argument);
  return path ? `${path}/` : path;
}

function* commandsWithFolder(line, pattern, folder) {
  let start = 0;
  let separator = line.indexOf('&&');
  for (const match of line.matchAll(pattern)) {
    while (separator !== -1 && separator < match.index) {
      const candidate = line.slice(start, separator).trim().replace(/^.*`(?=cd\s)/i, '');
      if (/^cd(?:\s|$)/i.test(candidate)) folder = changeDirectory(folder, candidate);
      start = separator + 2;
      separator = line.indexOf('&&', start);
    }
    yield [match, folder];
  }
}
const readJson = lines => {
  if (!lines || lines.includes(null)) return null;
  try { return JSON.parse(lines.join('\n')); } catch { return null; }
};

function matchWorkspacePattern(pattern, member) {
  if (typeof pattern !== 'string') return null;
  const parts = normalize(pattern).replace(/\/$/, '').split('/');
  if (parts.length > 64 || parts.some(part => !part || part === '.' || part === '..' || !/^(?:[\w.-]*(?:\*[\w.-]*)?|\*\*)$/.test(part))) return null;
  if (!pattern.includes('*')) return parts.join('/') === member;
  const folders = member.split('/');
  let matches = [true];
  for (const part of parts) {
    const next = [part === '**' && matches[0]];
    const [prefix, suffix] = part.split('*');
    for (const [index, folder] of folders.entries()) {
      const visible = !folder.startsWith('.');
      if (part === '**') next.push(matches[index + 1] || (visible && next[index]));
      else next.push(matches[index] && (suffix === undefined ? folder === part :
        (visible || prefix.startsWith('.')) && folder.length >= prefix.length + suffix.length && folder.startsWith(prefix) && folder.endsWith(suffix)));
    }
    matches = next;
  }
  return Boolean(matches.at(-1));
}

function workspaceMember(patterns, member, excluded = []) {
  if (!Array.isArray(patterns) || !Array.isArray(excluded)) return false;
  const negated = patterns.filter(pattern => typeof pattern === 'string' && pattern.startsWith('!')).map(pattern => pattern.slice(1));
  return patterns.some(pattern => matchWorkspacePattern(pattern, member) === true) &&
    ![...negated, ...excluded].some(pattern => matchWorkspacePattern(pattern, member) !== false);
}

function workspaceArray(workspace, key) {
  if (!workspace) return [];
  const declaration = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*`, 'm').exec(workspace);
  if (!declaration) return [];
  const tail = workspace.slice(declaration.index + declaration[0].length);
  const array = /^\[((?:"[^"\r\n]*"|'[^'\r\n]*'|#[^\r\n]*|[,\s])*)\]/.exec(tail)?.[1];
  if (array === undefined) return null;
  const tokens = [...array.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'|#[^\r\n]*/g)];
  return tokens.filter(token => token[1] !== undefined || token[2] !== undefined).map(token => token[1] ?? token[2]);
}

function stylesheetSecretSource(line) {
  const brace = line.indexOf('{');
  if (brace !== -1) {
    const head = line.slice(0, brace);
    if (/^\s*(?:[.#\w][\w\s.,#>+~:*()-]*|@(?:-webkit-)?keyframes\s+[\w-]+)\s*$/.test(head)) {
      const keyframes = /^\s*@(?:-webkit-)?keyframes\s+[\w-]+\s*$/.test(head);
      line = head.replace(spinKitName, (name, index) => head[index - 1] === '.' || keyframes ? ' ' : name) + line.slice(brace);
    }
  }
  if (/^\s*(?:\/\*|\*)/.test(line)) {
    line = line.replace(/\bclass=(["'])([\w\s-]+)\1/g, (attribute, quote, classes) => `class=${quote}${classes.replace(spinKitName, ' ')}${quote}`);
  }
  return line.replace(/(^|[;{])\s*(?:-webkit-)?animation(?:-name)?\s*:\s*([\w\s.,-]+)(?=;|}|$)/g,
    declaration => declaration.replace(spinKitName, ' '));
}

function pathSourceFor(line, path) {
  const preserveMachinePath = (match, prefix, quote, route) => machinePrefix.test(route) ? match : prefix;
  if (/\.html?$/i.test(path)) {
    line = line.replace(/(\$\.modal\.open\(\s*(?:"[^"\r\n]*"|'[^'\r\n]*')\s*,\s*[\w$]+\s*\+\s*)(["'])(\/[\w./-]+)\2/g, preserveMachinePath);
  } else if (/\.sql$/i.test(path)) {
    line = line.replace(/(\binsert\s+into\s+sys_menu\s+values\s*\((?:\s*'[^'\r\n]*'\s*,){4}\s*)(')(\/[\w./-]+)\2/gi, preserveMachinePath);
  } else if (/\.java$/i.test(path)) {
    line = line.replace(/(\baddResourceHandler\(\s*[\w.]+\s*\+\s*)"\/\*\*"/g, '$1');
  }
  return line.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]+/gi, ' ').replace(regexLiteralArgument, ' ');
}

function secretSignals(line, nextLine, closingLine, jsExpressions = false) {
  const signals = [];
  const keyMarker = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/.exec(line);
  if (keyMarker) {
    const [marker, keyLabel] = keyMarker;
    const footer = `-----END ${keyLabel}-----`;
    const wrapped = line[keyMarker.index - 1] === '`';
    const sample = /^(?:FAKE_TEST_ONLY_NOT_A_VALID_PRIVATE_KEY|<\s*(?:your|example|placeholder) (?:[a-z0-9]+ )*private key\s*>|\.{3}|…)$/i.test(nextLine?.trim() ?? '') &&
      closingLine?.trim() === (wrapped ? footer + '`' : footer) && !line.slice(keyMarker.index + marker.length).trim();
    signals.push(['KEY', Boolean(sample)]);
  }
  if (/-----BEGIN CERTIFICATE-----/.test(line)) signals.push(['CERT', false]);
  for (const [kind, pattern] of [
    ['TOKEN', /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:AKIA|AKID)[A-Z0-9]{12,}|xox[baprs]-[A-Za-z0-9_-]{12,})\b/g],
    ['BEARER', /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{12,})\b/gi],
    ['CONNECTION', /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis):\/\/[^\s'"`:@/]+:([^\s'"`@/]+)@/gi],
    ['ASSIGNMENT', /\b(?:[\w-]{0,80}(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password))["']?\s*[:=]\s*(["'`]?)([A-Za-z0-9_~.+/-]{12,})/gi],
  ]) {
    const matches = [...line.matchAll(pattern)].filter(match => kind !== 'ASSIGNMENT' || !jsExpressions || match[1] || !/^process\.env\.[A-Za-z_$][\w$]*$/.test(match[2]));
    if (matches.length) signals.push([kind, matches.every(match => placeholder.test((kind === 'ASSIGNMENT' ? match[2] : match[1] ?? match[0]).replace(/^(?:sk-|AKI[AD]|xox[baprs]-(?:0+-)*)/i, '')))]);
  }
  return signals;
}

export function safePath(path) {
  if (path.startsWith('\0')) return `（无法解码的 Git 路径 #${path.slice(1)}）`;
  return secretSignals(path).length ? '（路径含疑似凭据，已隐藏）' : path;
}

export function sourceLink(repository, commit, path, line) {
  const adapter = repository && adapterForRepository(repository);
  if (!adapter || safePath(repository) !== repository) return null;
  if (path && safePath(path) !== path) return null;
  return adapter.sourceLink(repository, commit, path, line);
}

export function buildReport(entries, input, { repository = null, commit = null } = {}) {
  const { documents, skipped, bytes, limits } = input;
  const scores = categories.map(([id, label, weight]) => ({ id, label, weight, score: weight, deductions: [] }));
  const treeUrl = sourceLink(repository, commit);
  const findings = [];
  const limitations = [];
  const plans = { install: new Map(), start: new Map() };
  const lockByManifest = new Map();
  const runtimeRequirements = [];
  const configurationRequirements = [];
  const truncatedPlans = new Set();
  const sensitiveDocLines = new Map();
  const excluded = new Set(skipped.map(item => item.path));
  const counts = new Map();
  const readable = path => (documents.get(path)?.findIndex(line => line !== null && line.trim()) ?? -1) + 1;
  const rootEntries = entries.filter(entry => !entry.path.includes('/') && !entry.path.startsWith('\0') && !entry.submodule && entry.mode !== '120000');
  const manifests = rootEntries.filter(entry => manifestName.test(entry.path));
  const filePaths = new Set(entries.filter(entry => !entry.path.startsWith('\0') && !entry.submodule && entry.mode !== '120000').map(entry => entry.path));
  const readme = rootEntries.find(entry => readmeName.test(entry.path)) ?? entries.find(entry => /^\.(?:github|gitlab)\/readme(?:\.[^/]+)?$/i.test(entry.path));
  const context = [readme?.path, ...manifests.map(entry => entry.path), ...rootEntries.map(entry => entry.path)].find(path => path && readable(path)) ?? [...documents.keys()].find(readable);
  let incompleteStartup = skipped.some(item => item.reason === 'path-encoding' || item.path === readme?.path || item.path === 'package.json' || /^(?:makefile|(?:start|run|serve)\.(?:sh|bat|cmd|ps1|vbs))$/i.test(item.path));

  function report(category, code, severity, points, reason, fix, path, line, isContext = false) {
    const id = `${code}-${(counts.get(code) ?? 0) + 1}`;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    const score = scores.find(item => item.id === category);
    const deduction = score.deductions.find(item => item.code === code);
    if (points && !deduction) {
      score.deductions.push({ code, rulePoints: points, findingId: id, reason });
    }
    if (counts.get(code) > 20) return null;
    const safe = path && safePath(path);
    const url = path && line ? sourceLink(repository, commit, path, line) : null;
    const location = url ? { path: safe, line, url, context: isContext } : null;
    const item = { id, category, code, severity, reason, fix, location };
    if (location) findings.push(item);
    else limitations.push({ ...item, path: safe || null, url: treeUrl });
    return id;
  }

  function contractPlan(kind, path, cwd, command, targets, status, line, issues = []) {
    if (!commit) return;
    const url = sourceLink(repository, commit, path, line);
    const raw = documents.get(path)[line - 1];
    const key = `${path}\0${line}`;
    if (!sensitiveDocLines.has(key)) sensitiveDocLines.set(key, Boolean(secretSignals(raw).length));
    const restricted = !url || cwd && safePath(cwd) !== cwd || targets.some(path => safePath(path) !== path) ||
      secretSignals(command ?? '').length || sensitiveDocLines.get(key);
    const folder = restricted ? null : cwd === null ? null : cwd.replace(/\/$/, '') || '.';
    const publicCommand = restricted ? null : command;
    const paths = restricted ? [] : [...new Set(targets)];
    const publicStatus = restricted ? 'unknown' : status;
    const id = `${kind}-${createHash('sha256').update(JSON.stringify([folder, publicCommand ?? paths])).digest('hex').slice(0, 16)}`;
    const existing = plans[kind].get(id);
    const evidence = url ? { path, line, url } : { path: safePath(path), line: null, url: treeUrl };
    const alternative = kind === 'start' && alternativeStep(raw);
    if (existing) {
      if (existing.evidence.length < 20 && !existing.evidence.some(item => item.path === evidence.path && item.line === evidence.line)) existing.evidence.push(evidence);
      existing.issues = [...new Set([...existing.issues, ...issues.filter(Boolean)])];
      if (existing.status !== publicStatus) existing.status = 'unknown';
      if (!alternative) delete existing.role;
    } else if (plans[kind].size < 120) {
      plans[kind].set(id, { id, cwd: folder, command: publicCommand, source: path === readme.path ? 'readme' : 'linked-doc', targets: paths,
        ...(alternative ? { role: 'alternative' } : {}),
        platforms: paths.some(path => /\.(?:bat|cmd|vbs)$/i.test(path)) ? ['windows'] : [], requiredServices: [],
        status: publicStatus, confidence: publicStatus === 'unknown' ? 'unsupported' : 'declared', evidence: [evidence], issues: issues.filter(Boolean) });
    } else truncatedPlans.add(kind);
  }

  for (const { path } of entries) {
    if (path.startsWith('\0')) report('documentation', 'FILE-PATH-ENCODING', 'info', 0, '文件名不是有效 UTF-8，未读取文本或定位到具体文件。', '用 UTF-8 文件名提交后重新扫描。', path);
    else if (safePath(path) !== path) report('secrets', 'SEC-PATH', 'high', 0, '文件名含疑似凭据，路径已隐藏。', '检查文件名是否含敏感值；如确认泄漏，请由持有者轮换。', path);
  }

  const docs = (code, points, reason, fix, preferred = readme?.path) => {
    const path = readable(preferred) ? preferred : context;
    report('documentation', code, 'medium', points, reason, fix, path, readable(path), true);
  };
  if (!readme && !skipped.some(item => item.reason === 'path-encoding')) docs('DOC-README', 10, '未发现主 README。', '添加 README，写明环境、安装和启动步骤。');
  const readmeLines = documents.get(readme?.path);
  const instruction = line => line && !/^\s*(?:<!--|>|#{1,6}\s|(?:for example|e\.g\.|例如|示例)\s*[:：,])/i.test(line);
  const setupDocuments = new Map(readmeLines ? [[readme.path, readmeLines]] : []);
  let linkedDocsIncomplete = false;
  const linkedPaths = new Set();
  let linkFence = null;
  links: for (const [index, line] of (readmeLines ?? []).entries()) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line ?? '');
    if (marker && (!linkFence || (marker[1][0] === linkFence[0] && marker[1].length >= linkFence.length && !marker[2].trim()))) {
      linkFence = linkFence ? null : marker[1];
      continue;
    }
    if (linkFence || !line || /^\s*(?:<!--|>)/.test(line)) continue;
    for (const match of line.matchAll(/(?<!!)\[([^\[\]\r\n]+)\]\(([^\s()[\]#?]+)(?:#[^\s()[\]]*)?\)/g)) {
      const [, label, target] = match;
      if (!/^[\p{L}\p{N}_./-]+\.(?:md|markdown|rst|adoc)$/iu.test(target) || !setupTopic.test(`${label} ${base(target)}`)) continue;
      const path = relativePath(directory(readme.path), target);
      if (!path || path === readme.path || linkedPaths.has(path)) continue;
      if (linkedPaths.size < 20) {
        linkedPaths.add(path);
        const lines = filePaths.has(path) && safePath(path) === path && documents.get(path);
        if (lines) setupDocuments.set(path, lines);
        if (lines && !excluded.has(path) && !lines.includes(null)) continue;
      }
      linkedDocsIncomplete = true;
      report('documentation', 'DOC-SETUP-LINK-UNCHECKED', 'info', 0, '未能完整读取 README 引用的接手文档。', '确认接手文档已提交且在扫描限制内。', readme.path, index + 1);
      if (!linkedPaths.has(path)) break links;
    }
  }
  incompleteStartup ||= linkedDocsIncomplete;
  const docsContain = pattern => [...setupDocuments.values()].some(lines => lines.some(line => instruction(line) && pattern.test(line)));
  function requirement(list, path, index, fields) {
    if (list.length >= 120 || !commit || index < 0) return;
    const url = sourceLink(repository, commit, path, index + 1);
    if (url) list.push({ ...fields, evidence: { path, line: index + 1, url } });
  }

  const versionRange = /^(?:[v~^<>=!*\s-]*\d[\d.xX*]*(?:[\s,|~^<>=!*+-]+v?\d[\d.xX*]*)*)$/;
  const runtimeRange = value => typeof value === 'string' && value.length <= 80 && versionRange.test(value);
  for (const [path, lines] of documents) {
    if (excluded.has(path)) continue;
    if (base(path) === 'package.json') {
      const versions = readJson(lines)?.engines;
      for (const name of ['node', 'npm', 'pnpm', 'yarn', 'bun']) {
        const version = versions?.[name];
        if (!runtimeRange(version)) continue;
        const index = lines.findIndex(line => line.includes(`"${name}"`) && line.includes(JSON.stringify(version)));
        requirement(runtimeRequirements, path, index, { name, version });
      }
    } else if (base(path) === 'pyproject.toml') {
      let project = false;
      for (const [index, line] of lines.entries()) {
        if (/^\s*\[/.test(line)) project = /^\s*\[project\]\s*(?:#.*)?$/.test(line);
        const version = project && /^\s*requires-python\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/.exec(line)?.[1];
        if (runtimeRange(version)) requirement(runtimeRequirements, path, index, { name: 'python', version });
      }
    } else if (/^\.env\.(?:example|sample|template|dist|defaults)$/i.test(base(path))) {
      for (const [index, line] of lines.entries()) {
        const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,79})\s*=/.exec(line)?.[1];
        if (name && safePath(name) === name) requirement(configurationRequirements, path, index, { name });
      }
    }
  }
  if (readmeLines && !excluded.has(readme.path) && !readmeLines.includes(null) && !linkedDocsIncomplete) {
    if (!docsContain(/(?:node(?:\.js)?|python|ruby|php|java|jdk|go|rust|dotnet|\.NET|docker)\s*[:：]?[ \t]*(?:>=?|v|version\s*|版本\s*)?\d|(?:需要|requires?|must have)\s*(?:Docker|Node(?:\.js)?|Python|Java|JDK|Ruby|PHP|Rust|\.NET)\b/i)) docs('DOC-ENV', 5, 'README 未说明具体运行环境或版本要求。', '列出运行时、版本和必要的系统依赖。');
    if (!docsContain(/\b(?:npm\s+(?:ci|install|i)|(?:pnpm|yarn|bun|poetry|composer)\s+install|uv\s+sync|(?:pip3?|python3?\s+-m\s+pip)\s+install\s+[^\s`]+|bundle\s+install|go\s+mod\s+download|dotnet\s+restore|cargo\s+fetch)\b|无需(?:安装)?依赖|\bno (?:external )?dependencies\b/i)) docs('DOC-INSTALL', 7, 'README 未找到明确的依赖安装步骤。', '补充可复制的依赖安装步骤，或明确说明无需依赖。');
  }
  const allManifests = [...filePaths].filter(path => manifestName.test(base(path)));
  if (!allManifests.length && !docsContain(/无需(?:安装)?依赖|no (?:external )?dependencies/i)) docs('DOC-DEPENDENCIES', 8, '未发现已支持的依赖清单。', '添加依赖清单，或在 README 明确说明无需依赖。');
  const pathsByDirectory = new Map();
  for (const path of filePaths) {
    const folder = directory(path);
    if (!pathsByDirectory.has(folder)) pathsByDirectory.set(folder, []);
    pathsByDirectory.get(folder).push(base(path));
  }
  for (const path of allManifests) {
    const rule = lockRules.find(([manifest]) => manifest.test(base(path)));
    if (!rule) continue;
    const folder = directory(path);
    const lines = documents.get(path);
    const node = /^package\.json$/i.test(base(path));
    const versionedManager = node && readJson(lines)?.packageManager;
    const manager = typeof versionedManager === 'string' ? versionedManager.split('@')[0] : null;
    const lock = Object.hasOwn(nodeLocks, manager) ? nodeLocks[manager] : rule[1];
    const localLock = pathsByDirectory.get(folder).find(name => lock.test(name));
    if (localLock) lockByManifest.set(path, `${folder}${localLock}`);
    if (localLock || !lines || lines.includes(null)) continue;
    let shared;
    for (let ancestor = directory(folder.slice(0, -1)); folder && !shared;) {
      const member = folder.slice(ancestor.length, -1);
      const parentPackage = readJson(documents.get(`${ancestor}package.json`));
      const workspaces = parentPackage?.workspaces;
      const pnpmLines = documents.get(`${ancestor}pnpm-workspace.yaml`) ?? [];
      const pnpmSection = pnpmLines.findIndex(line => /^packages:\s*$/.test(line ?? ''));
      const pnpmPatterns = [];
      if (pnpmSection >= 0) for (const line of pnpmLines.slice(pnpmSection + 1)) {
        if (/^\S/.test(line ?? '')) break;
        const pattern = /^\s+-\s+['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(line ?? '');
        if (pattern) pnpmPatterns.push(pattern[1]);
      }
      const memberOfPackage = workspaceMember(workspaces?.packages ?? workspaces, member);
      shared = node && (pathsByDirectory.get(ancestor) ?? []).find(name => lock.test(name) &&
        (nodeLocks.pnpm.test(name) ? workspaceMember(pnpmPatterns, member) : memberOfPackage));
      if (!node && /^cargo\.toml$/i.test(base(path)) && (pathsByDirectory.get(ancestor) ?? []).some(name => lock.test(name))) {
        const cargo = documents.get(`${ancestor}Cargo.toml`);
        const workspace = cargo && !cargo.includes(null) ? /(?:^|\n)\[workspace\]\s*\n([^]*?)(?=\n\s*\[|$)/.exec(cargo.join('\n'))?.[1] : null;
        shared = workspaceMember(workspaceArray(workspace, 'members'), member, workspaceArray(workspace, 'exclude'));
      }
      if (node && shared) lockByManifest.set(path, `${ancestor}${shared}`);
      if (!ancestor) break;
      ancestor = directory(ancestor.slice(0, -1));
    }
    if (!shared) docs('DOC-LOCK', 4, '未找到与该清单的生态、包管理器和目录匹配的锁文件。', '提交对应锁文件，或明确记录依赖版本如何复现。', path);
  }
  const python = manifests.filter(entry => /^(?:setup\.(?:py|cfg)|pyproject\.toml)$/i.test(entry.path));
  if (python.length > 1) {
    const path = python.find(entry => readable(entry.path))?.path;
    report('documentation', 'DOC-MANIFESTS', 'info', 0, '多份 Python 项目清单并存，不一定是错误。', '说明每份清单的用途和推荐入口。', path, readable(path));
  }
  let scripts = null;
  const pkg = documents.get('package.json');
  if (pkg && !pkg.includes(null)) {
    try { scripts = JSON.parse(pkg.join('\n'))?.scripts ?? {}; }
    catch { docs('DOC-MANIFEST-PARSE', 5, '无法解析 package.json。', '修复 JSON 格式并检查 scripts。', 'package.json'); }
  }
  const localCommand = /(?:^|[\s`])(?:(?:(?:node|python3?|bash|sh|pwsh|powershell)\s+|(?=\.[/\\]))([\p{L}\p{N}_./\\-]+\.(?:py|[cm]?js|ts|sh|bat|cmd|ps1|vbs))|([\p{L}\p{N}_./\\-]+\.(?:bat|cmd)))(?=$|[\s`.,;])/giu;
  const launchCommand = /\b(?:go\s+run\s+\.|cargo\s+run\b|dotnet\s+run\b|docker\s+compose\s+up\b|python3?\s+-m\s+(?!pip\b)[\w.]+|make\s+(start|run|serve)\b)/i;
  const rootStartup = [...documents].some(([path, lines]) => /^(?:start|run|serve)\.(?:sh|bat|cmd|ps1|vbs)$/i.test(path) && lines.some(line => line?.trim()) || /^makefile$/i.test(path) && lines.some(line => /^(?:run|start|serve)\s*:/.test(line ?? '')));
  const startNames = ['start', 'dev', 'serve'];
  const packageCommand = /\b(?:npm\s+(?:run\s+([\w:-]+)|(start)\b)|(?:pnpm|yarn|bun)\s+(?:run\s+([\w:-]+)|(start|dev|serve)\b))/gi;
  const contractInstall = /\b(?:npm\s+(?:ci|install)|(?:pnpm|yarn|bun)\s+install|(?:pip3?|python3?\s+-m\s+pip)\s+install\s+-r\s+([\w./-]+\.txt))(?=\s*(?:$|`|\.(?:\s|$)))/gi;
  const isStartup = name => /^(?:start|dev|serve|run|preview)(?::|$)/i.test(name);
  const nonStartup = name => /^(?:(?:pre|post)?install|setup|build|compile|bundle|test|lint|format|check)(?:[:_.-]|$)/i.test(name);
  const isExplicitStart = line => /\b(?:start(?:up)?|launch|serve)\b|启动|运行服务/i.test(line);
  const scriptBody = (name, packageScripts = scripts) => Object.hasOwn(packageScripts ?? {}, name) && typeof packageScripts[name] === 'string' && packageScripts[name].trim();
  const missingTargets = (line, folder = '') => [...line.matchAll(localCommand)].some(match => !filePaths.has(relativePath(folder, match[1] ?? match[2])));
  let documentedStartup = false;
  let unknownStartupFolder = false;
  const packages = new Map([['package.json', readJson(pkg)]]);
  for (const [docPath, lines] of setupDocuments) {
    let fence = null;
    let folder = '';
    function unknownFolder(index) {
      unknownStartupFolder = true;
      incompleteStartup = true;
      report('documentation', 'DOC-START-DIRECTORY', 'info', 0, '无法静态解析 README 启动命令的工作目录。', '在 README 中给出明确的仓库相对目录。', docPath, index + 1);
    }
    function unknownCommand(index) {
      unknownStartupFolder = true;
      incompleteStartup = true;
      report('documentation', 'DOC-START-UNKNOWN', 'info', 0, '仅凭静态证据无法确认该命令是否用于启动。', '标明命令用途，并单独记录启动步骤。', docPath, index + 1);
    }
    lines.forEach((line, index) => {
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line ?? '');
      if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
        fence = fence ? null : marker[1];
        folder = '';
        return;
      }
      if (fence && line === null) folder = null;
      if (!instruction(line) || optionalStep(line)) return;
      if (fence && /^\s*cd(?:\s|$)/i.test(line) && !line.includes('&&')) {
        folder = changeDirectory(folder, line);
        return;
      }
      for (const [match, cwd] of commandsWithFolder(line, contractInstall, folder)) {
        const target = cwd === null ? null : relativePath(cwd, match[1] ?? 'package.json');
        const command = match[0].replace(/\s+/g, ' ');
        const requireLock = /^npm ci$/i.test(command);
        const candidate = lockByManifest.get(target);
        const manager = command.split(' ')[0].toLowerCase();
        const lock = candidate && nodeLocks[manager]?.test(base(candidate)) ? candidate : null;
        const status = !target || excluded.has(target) ? 'unknown' : !filePaths.has(target) ? 'blocked' :
          !match[1] && !readJson(documents.get(target)) || requireLock && (!lock || excluded.has(lock)) ? 'unknown' : 'resolved';
        const issue = status === 'blocked' ? report('documentation', 'DOC-INSTALL-TARGET', 'high', 0, 'README 安装命令引用的依赖清单不在本次提交中。', '修正工作目录或依赖清单的引用。', docPath, index + 1) :
          status === 'unknown' && requireLock && target && !excluded.has(target) && (!lock || excluded.has(lock)) ?
            report('documentation', 'DOC-INSTALL-LOCK-UNKNOWN', 'info', 0, '未能确认 npm ci 可用的锁文件。', '检查本项目或所属工作区的 npm 锁文件是否可读。', docPath, index + 1) : null;
        contractPlan('install', docPath, cwd, command, [target, lock].filter(Boolean), status, index + 1, [issue]);
      }
      for (const [match, cwd] of commandsWithFolder(line, packageCommand, folder)) {
        const name = match.slice(1).find(Boolean);
        const startup = !nonStartup(name) && (isStartup(name) || isExplicitStart(line));
        const trailing = line.slice(match.index + match[0].length).trim();
        const port = /^(--\s+)?--port(?:\s+|=)(\d{1,5})(?=$|\s*`|\s*\.(?:\s|$))/.exec(trailing);
        const flags = port && Number(port[2]) >= 1 && Number(port[2]) <= 65535 ? ` ${port[1] ? '-- ' : ''}--port ${port[2]}` : null;
        const command = flags !== null || /^(?:$|`|\.(?:\s|$))/.test(trailing) ? match[0].replace(/\s+/g, ' ') + (flags ?? '') : null;
        if (cwd === null) {
          if (startup) {
            unknownFolder(index);
            contractPlan('start', docPath, cwd, command, [], 'unknown', index + 1);
          }
          continue;
        }
        const manifest = `${cwd}package.json`;
        if (!packages.has(manifest)) packages.set(manifest, readJson(documents.get(manifest)));
        const manifestData = packages.get(manifest);
        if (filePaths.has(manifest) && (!manifestData || excluded.has(manifest))) {
          incompleteStartup ||= startup;
          if (startup) contractPlan('start', docPath, cwd, command, [manifest], 'unknown', index + 1);
          continue;
        }
        const body = scriptBody(name, manifestData?.scripts ?? null);
        const dependencies = body ? [...body.matchAll(localCommand)].map(target => relativePath(cwd, target[1] ?? target[2])).filter(Boolean) : [];
        if (body && !missingTargets(body, cwd)) {
          if (nonStartup(name)) continue;
          if (startup) {
            documentedStartup = true;
            const vite = body === 'vite' && ['dependencies', 'devDependencies'].some(section =>
              typeof manifestData?.[section]?.vite === 'string' && manifestData[section].vite.trim());
            const status = command && (vite || dependencies.length && dependencies.every(path => documents.has(path) && !excluded.has(path))) ? 'resolved' : 'unknown';
            contractPlan('start', docPath, cwd, command, [manifest, ...dependencies], status, index + 1);
          } else {
            unknownCommand(index);
            contractPlan('start', docPath, cwd, command, [manifest, ...dependencies], 'unknown', index + 1);
          }
          continue;
        }
        const issue = report('documentation', 'DOC-NPM-SCRIPT', 'high', 8, 'README 引用的包脚本未定义，或其可定位入口不在仓库内。', '修正文档命令，或补充对应脚本与入口。', docPath, index + 1);
        if (startup) contractPlan('start', docPath, cwd, command, [manifest, ...dependencies], command ? 'blocked' : 'unknown', index + 1, [issue]);
      }
      const targets = [...commandsWithFolder(line, localCommand, folder)].flatMap(([match, cwd]) => {
        const path = match[1] ?? match[2];
        const filename = base(normalize(path));
        if (nonStartup(filename) || /^\s+(?:install|build|check|test)\b/i.test(line.slice(match.index + match[0].length))) return [];
        const trailing = line.slice(match.index + match[0].length).trim();
        const command = /^(?:$|`|\.(?:\s|$))/.test(trailing) ? match[0].trim().replace(/^`/, '').replace(/\s+/g, ' ') : null;
        if (cwd === null) {
          contractPlan('start', docPath, cwd, command, [], 'unknown', index + 1);
          return [null];
        }
        const target = relativePath(cwd, path);
        if (!filePaths.has(target)) {
          const issue = report('documentation', 'DOC-ENTRY-TARGET', 'high', 8, 'README 启动命令引用了未提交的本地入口。', '修正文件路径，或补充对应入口文件。', docPath, index + 1);
          contractPlan('start', docPath, cwd, command, target ? [target] : [], command ? 'blocked' : 'unknown', index + 1, [issue]);
          return [false];
        }
        if (!documents.has(target) || !/\.(?:bat|cmd)$/i.test(filename) && !/^(?:start|run|serve|dev|app|main|server|manage)(?:[.-]|$)/i.test(filename) && !isExplicitStart(line)) {
          unknownCommand(index);
          contractPlan('start', docPath, cwd, command, [target], 'unknown', index + 1);
          return [];
        }
        contractPlan('start', docPath, cwd, command, [target], command && !excluded.has(target) ? 'resolved' : 'unknown', index + 1);
        return [true];
      });
      if (targets.includes(null)) unknownFolder(index);
      if (targets.length && targets.every(Boolean)) documentedStartup = true;
      const launch = launchCommand.exec(line);
      if (launch) {
        const target = launch[1];
        if (target) documentedStartup ||= (documents.get('Makefile') ?? []).some(text => text?.startsWith(`${target}:`));
        else if (/^cargo/i.test(launch[0])) documentedStartup ||= filePaths.has('Cargo.toml');
        else if (/^go/i.test(launch[0])) documentedStartup ||= filePaths.has('go.mod') && [...rootEntries].some(entry => /\.go$/.test(entry.path));
        else if (/^dotnet/i.test(launch[0])) documentedStartup ||= rootEntries.some(entry => /\.csproj$/i.test(entry.path));
        else if (/^docker/i.test(launch[0])) documentedStartup ||= rootEntries.some(entry => /^(?:docker-)?compose\.ya?ml$/i.test(entry.path));
        else {
          const module = launch[0].split(/\s+/).at(-1).replace(/\.$/, '').replaceAll('.', '/');
          documentedStartup ||= ['', 'src/'].some(prefix => filePaths.has(`${prefix}${module}.py`) || filePaths.has(`${prefix}${module}/__main__.py`));
        }
      }
    });
  }
  const hasStartup = documentedStartup || rootStartup || startNames.some(name => scriptBody(name) && !missingTargets(scriptBody(name)));
  if (!hasStartup && !incompleteStartup) docs('DOC-START', 12, '未验证到明确的启动入口。', '在 README 中写明启动命令和入口；不要求独立脚本。');
  else if (hasStartup && !incompleteStartup && readmeLines && !documentedStartup) docs('DOC-START-GUIDE', 6, '发现静态启动入口，但 README 没有给出可确认的启动命令。', '在 README 中记录对应启动命令。');
  const attributes = documents.get('.gitattributes');
  const eolLine = attributes?.findIndex(line => /\beol=(?:crlf|lf)\b/i.test(line ?? '')) ?? -1;
  if (eolLine >= 0) report('documentation', 'DOC-EOL', 'info', 0, '仓库显式配置了 Git 行尾规则。', '确保启动脚本按目标平台使用预期的行尾。', '.gitattributes', eolLine + 1);
  const ecosystems = new Set(manifests.map(entry => /^(?:package\.json)$/i.test(entry.path) ? 'node' : /^(?:pyproject|setup|requirements|pipfile)/i.test(entry.path) ? 'python' : entry.path.toLowerCase()));
  if (ecosystems.size > 1) {
    const path = manifests.find(entry => readable(entry.path))?.path;
    report('documentation', 'DOC-ECOSYSTEMS', 'info', 0, '根目录存在多个生态的依赖清单，不一定是错误。', '说明各生态的安装顺序和各自的用途。', path, readable(path));
  }
  const makefile = rootEntries.find(entry => /^makefile$/i.test(entry.path));
  if (makefile && readmeLines && !docsContain(/\bmake(?:file)?\b/i)) report('documentation', 'DOC-MAKEFILE', 'info', 0, 'README 未提及根目录 Makefile。', '如果它用于接手流程，请记录推荐目标。', makefile.path, readable(makefile.path));

  const foldPath = path => normalize(path).toLowerCase();
  const windows = entries.filter(entry => !entry.submodule && entry.mode !== '120000' && windowsScript.test(entry.path));
  const workflowScripts = new Set([...documents].filter(([path]) => /^\.github\/workflows\//i.test(path)).flatMap(([, lines]) => lines.flatMap(line => (line ?? '').match(/[\w.-]+\.(?:bat|cmd|ps1|vbs)\b/gi) ?? [])).map(foldPath));
  const windowsNames = new Map();
  for (const entry of windows) {
    const name = base(entry.path).toLowerCase();
    windowsNames.set(name, (windowsNames.get(name) ?? 0) + 1);
  }
  const references = line => line.split(/[\s`'";,|&()]+/).map(token => foldPath(token).replace(/\.$/, '')).filter(token => windowsScript.test(token));
  const docByScript = new Map();
  for (const [docPath, lines] of setupDocuments) {
    for (const [index, raw] of lines.entries()) {
      if (!raw) continue;
      for (const token of new Set(references(raw))) {
        if (!docByScript.has(token)) docByScript.set(token, []);
        docByScript.get(token).push({ raw, line: raw.toLowerCase(), index, docPath });
      }
    }
  }
  const requiredScripts = ['start', 'dev', 'serve', 'preinstall', 'install', 'postinstall'].filter(key => scriptBody(key)).map(key => [key, new Set(references(scriptBody(key)))]);
  for (const entry of windows) {
    const path = entry.path;
    if (/(?:^|\/)(?:\.github|testdata|tests?|fixtures?)(?:\/|$)/i.test(path) || /\/executor\/powershell\//i.test(path)) continue;
    const name = base(path).toLowerCase();
    const sibling = path.replace(windowsScript, '');
    const fullPath = foldPath(path);
    const fallback = fullPath !== name && windowsNames.get(name) === 1;
    const docReferences = [...docByScript.get(fullPath) ?? [], ...(fallback ? docByScript.get(name) ?? [] : [])];
    const requiredReferences = docReferences.filter(({ raw }) => !optionalStep(raw) && !alternativeStep(raw));
    const primaryReference = requiredReferences[0];
    const requiredScript = requiredScripts.find(([, targets]) => targets.has(fullPath) || (fallback && targets.has(name)))?.[0];
    const scriptIndex = requiredScript ? pkg?.findIndex(line => line?.includes(`"${requiredScript}"`)) ?? -1 : -1;
    const posix = docReferences.some(({ line, raw }) => /\b(?:unix|linux|macos|posix)\b|跨平台/.test(line) && /\bor\b|或者|或/.test(line) &&
      ((/\bmake\b/.test(line) && filePaths.has('Makefile')) || [...raw.matchAll(localCommand)].some(match => /\.sh$/i.test(match[1] ?? '') && filePaths.has(normalize(match[1])))));
    const siblingEntry = [sibling, `${sibling}.sh`].some(candidate => documents.get(candidate)?.some(line => /^#!.*\b(?:ba|da|z|k)?sh\b/.test(line ?? '')) || (candidate.endsWith('.sh') && readable(candidate)));
    const alternatives = !requiredScript && (posix || siblingEntry);
    const psWinOnly = (documents.get(path) ?? []).some(line => /\b(?:cmd\.exe|reg\.exe|WScript|COMObject|HKLM:|HKCU:)\b|\$env:(?:APPDATA|LOCALAPPDATA)\b|[A-Za-z]:\\/i.test(line ?? ''));
    const requiredCommands = [...requiredReferences.map(item => item.line), scriptBody(requiredScript) || ''];
    const psPortable = /\.ps1$/i.test(path) && !psWinOnly && requiredCommands.some(line => /\bpwsh\b/i.test(line));
    const windowsRequired = !/\.ps1$/i.test(path) || psWinOnly || requiredCommands.some(line => /\bpowershell(?:\.exe)?\b/i.test(line));
    if (!docReferences.length && !requiredScript && workflowScripts.has(name)) continue;
    const conventionalEntry = !docReferences.length && /^(?:start|run|serve)\.(?:bat|cmd|vbs)$/i.test(path) && readable(path);
    if (!alternatives && !psPortable && windowsRequired && (primaryReference || requiredScript || conventionalEntry)) {
      const evidencePath = primaryReference?.docPath ?? (requiredScript ? 'package.json' : path);
      const evidenceLine = primaryReference ? primaryReference.index + 1 : requiredScript ? scriptIndex + 1 || readable('package.json') : readable(path);
      report('windows', 'WIN-02', 'high', 15, '接手步骤指向 Windows 脚本，未发现等效的非 Windows 入口。', '提供等效的跨平台命令，或明确记录 Windows 要求。', evidencePath, evidenceLine);
    } else {
      report('windows', 'WIN-SCRIPT', 'info', 0, '发现 Windows 相关脚本，未确认它是必经步骤。', '如为必经步骤，请记录平台要求及替代方式。', path, readable(path));
    }
  }

  for (const entry of entries) {
    const path = entry.path;
    if (!entry.submodule && entry.mode !== '120000' && /^\.env(?:\.|$)/i.test(base(path)) && !/\.(?:example|sample|template|dist|defaults)$/i.test(path)) {
      report('secrets', 'SEC-DOTENV', 'high', 12, '提交中包含 .env 配置文件；其中可能存放敏感设置。', '只提交不含敏感值的模板，使用忽略规则和安全配置注入。', path, readable(path));
    }
  }
  for (const [path, lines] of documents) {
    const test = testPath.test(path);
    const stylesheet = isStylesheet(path);
    const doc = readmeName.test(base(path)) || /\.(?:md|rst|adoc)$/i.test(path);
    const jsExpressions = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i.test(path);
    const sandbox = /sandbox.*(?:profile|allowlist)/i.test(path);
    lines.forEach((line, index) => {
      if (!line) return;
      const pathSource = pathSourceFor(line, path);
      const fixedProfile = /(?:^|\/)install\.(?:cmd|bat|ps1)$/i.test(path) && /(?:%USERPROFILE%|\$env:USERPROFILE)[\\/]AppData[\\/]/i.test(line);
      const comment = /^\s*(?:\/\/|\/\*|\*\s|#(?![!])|<!--|--\s|REM\s|::)/i.test(line);
      const use = /\b(?:path|directory|folder|dir|root|file|target|workdir|cd|open|readFile|writeFile|copy|chmod|load|chdir)\b|\b(?:file|dir|folder|root|path)\s*[:=]/i.test(line);
      const assetOffsets = stylesheet ? new Set(Array.from(pathSource.matchAll(/\burl\(\s*/gi), match => match.index + match[0].length)) : null;
      let convention = false;
      let localPath = fixedProfile;
      let assetUse = false;
      for (const match of pathSource.matchAll(pathLiteral)) {
        const value = match[0].replace(/^["'`]|["'`]$/g, '');
        if (value === '/users' || value === '/users/') continue;
        if (/^\/(?:usr|etc|tmp|var|dev|proc|sys|bin|sbin)(?:[\/"'`]|$)/i.test(value) && !/^\/var\/(?:home|users)\//i.test(value)) convention = true;
        else if (use || /^[A-Za-z]:|^\/(?:Users|home|private\/var|var\/(?:home|users)|opt|srv)/i.test(value)) {
          localPath = true;
          if (assetOffsets?.has(match.index) || /^["']$/.test(pathSource[match.index - 1] ?? '') && assetOffsets?.has(match.index - 1)) assetUse = true;
        }
      }
      if (localPath || convention) {
        convention &&= !localPath;
        const context = doc || comment || sandbox || convention || (!test && !use && !assetUse && !fixedProfile);
        report('paths', context ? 'PATH-CONTEXT' : test ? 'PATH-TEST' : 'PATH-HARDCODED', context ? 'info' : test ? 'low' : 'high', context ? 0 : test ? 3 : 15,
          doc || comment ? '文档或注释中包含固定路径。' : sandbox ? '沙箱白名单包含固定路径。' : convention ? '发现通用系统目录，未确认是本机绑定。' : test ? '测试文件包含固定路径。' : !use && !assetUse && !fixedProfile ? '发现路径字面量，未确认运行时使用。' : '运行配置或操作引用了固定本机路径或安装目录布局。',
          '优先使用仓库相对路径、运行环境提供的目录或可配置参数。', path, index + 1);
      }
      if (windowsScript.test(path) && /%~dp0/i.test(line)) report('paths', 'PATH-BATCH-RELATIVE', 'info', 0, '批处理脚本使用脚本目录作为相对锚点，并非硬编码个人路径。', '确认跨平台入口有等效的定位方式。', path, index + 1);
      const signals = secretSignals(stylesheet ? stylesheetSecretSource(line) : line, lines[index + 1], lines[index + 2], jsExpressions);
      if (!signals.length) return;
      const key = signals.some(([kind]) => kind === 'KEY');
      const cert = !key && signals.every(([kind]) => kind === 'CERT');
      const connection = signals.some(([kind]) => kind === 'CONNECTION');
      const example = signals.every(([, sample]) => sample);
      const contextOnly = cert || example;
      report('secrets', cert ? 'SEC-CERT' : example ? (test ? 'SEC-TEST' : 'SEC-EXAMPLE') : connection ? 'SEC-CONNECTION' : key ? 'SEC-KEY' : 'SEC-TOKEN',
        contextOnly ? 'info' : connection || key ? 'critical' : 'high',
        contextOnly ? 0 : connection || key ? 30 : 20,
        cert ? '发现证书标记；证书本身不等同于私钥。' : example ? '发现有明确占位符特征的凭据样本，未验证其有效性。' : connection ? '发现包含内嵌凭据的连接串，内容已隐藏。' : key ? '发现私钥标记，内容已隐藏。' : '发现疑似令牌或凭据，内容已隐藏。',
        contextOnly ? '确认这是专用合成样本，不要复制生产凭据。' : '从仓库移除敏感值并改用受控注入；若确认真实泄漏，请由持有者轮换。', path, index + 1);
    });
  }

  for (const category of scores) {
    category.deductions.sort((left, right) => right.rulePoints - left.rulePoints || (left.code < right.code ? -1 : 1));
    for (const deduction of category.deductions) {
      deduction.points = Math.min(deduction.rulePoints, category.score);
      category.score -= deduction.points;
    }
  }
  const unlocated = limitations.length;
  for (const category of scores) {
    const relevant = entries.filter(({ path }) => category.id === 'documentation'
      ? linkedPaths.has(path) || path.startsWith('\0') || priority(path) === 0 || priority(path) === 2
      : category.id === 'windows' ? path.startsWith('\0') || windowsScript.test(path) || /^\.github\/workflows\//i.test(path) || priority(path) === 0 || priority(path) === 2
        : true);
    const complete = relevant.filter(({ path }) => documents.has(path) && !excluded.has(path)).length;
    const partial = relevant.filter(({ path }) => documents.has(path) && excluded.has(path)).length;
    const state = !commit ? 'insufficient' : complete === relevant.length && !(category.id === 'documentation' && (unknownStartupFolder || linkedDocsIncomplete)) ? 'checked' : complete || partial ? 'partial' : 'insufficient';
    category.coverage = { state, complete, partial, total: relevant.length };
    if (state !== 'checked') category.score = null;
  }
  const provisional = scores.some(item => item.score === null);
  const total = provisional ? null : scores.reduce((sum, item) => sum + item.score, 0);
  const installPlans = [...plans.install.values()];
  const startPlans = [...plans.start.values()];
  const readmeCovered = Boolean(readme && documents.has(readme.path) && !excluded.has(readme.path));
  const selection = (kind, candidates) => {
    if (!readmeCovered || linkedDocsIncomplete || truncatedPlans.has(kind)) return 'unknown';
    const primary = candidates.filter(candidate => candidate.role !== 'alternative');
    return primary.length > 1 ? 'ambiguous' : primary[0]?.status ?? (candidates.length > 1 ? 'ambiguous' : 'unknown');
  };
  const contract = {
    schemaVersion: '1-preview', repository: repository && safePath(repository) === repository ? repository.replace(/\.git$/i, '') : null, commit,
    installPlans, startPlans, runtimeRequirements, configurationRequirements,
    coverage: { install: selection('install', installPlans), start: selection('start', startPlans),
      readme: readmeCovered ? 'checked' : 'unknown', truncated: [...truncatedPlans] },
  };
  return {
    version, commit, treeUrl, score: total, maxScore: 100, provisional, contract,
    scoring: '各项从满分起算；同一规则最多扣一次，各项最低 0 分。覆盖不足时不出正式分数，只列已确认的扣分及证据。静态检查不代表已验证项目能运行。',
    categories: scores, findings: findings.sort((left, right) => severityOrder.indexOf(left.severity) - severityOrder.indexOf(right.severity)), limitations,
    omittedFindings: [...counts].filter(([, count]) => count > 20).map(([code, count]) => ({ code, count: count - 20 })),
    coverage: { total: entries.length, complete: [...documents.keys()].filter(path => !excluded.has(path)).length, partial: skipped.filter(item => item.reason === 'long-line').length,
      bytes, limits, unlocated, skipped: skipped.map(item => ({ reason: item.reason, path: safePath(item.path) })) },
  };
}
