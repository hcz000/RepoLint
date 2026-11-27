import { adapterForRepository } from './repository-adapters.mjs';
import { priority } from './scan-input.mjs';

const version = '2.0.0';
const categories = [
  ['documentation', '接手资料完整度', 40], ['windows', 'Windows 兼容性', 15],
  ['paths', '硬编码路径', 15], ['secrets', '凭据风险', 30],
];
const severityOrder = ['critical', 'high', 'medium', 'low', 'info'];
const readmeName = /^readme(?:\.[^.]+)?$/i;
const manifestName = /^(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(?:py|cfg)|pipfile|cargo\.toml|go\.mod|pom\.xml|gemfile|composer\.json|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/i;
const lockName = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|go\.sum|poetry\.lock|pipfile\.lock|uv\.lock|gemfile\.lock|composer\.lock|packages\.lock\.json)$/i;
const windowsScript = /\.(?:bat|cmd|ps1|vbs)$/i;
const testPath = /(?:^|[/.])(?:tests?|testdata|testutils|testcerts|fixtures?|spec|e2e)(?:[/.]|$)/i;
const placeholder = /^(?:fake(?:[_-]|test|$)|example(?:[_-]|$)|sample(?:[_-]|$)|fixture(?:[_-]|$)|test[_-]?only(?:[_-]|$)|replace[_-]?me(?:[_-]|$)|your[_-]|placeholder(?:[_-]|$)|x+$)/i;
const pathLiteral = /(?:[A-Za-z]:[\\/]+[^\s'"`<>|;,]+|\/(?:Users|home|private\/var|opt|srv)\/[^\s'"`<>|;,]+|["'`]\/(?!\/|api\/|v\d\/)[^\s'"`<>|;,]+["'`])/i;
const genericPath = /^["'`]\/(?:usr|etc|tmp|var|dev|proc|sys|bin|sbin|api)(?:\/|["'`])/i;
const base = path => path.split('/').at(-1);

function secretSignals(line, nextLine) {
  const signals = [];
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(line)) signals.push(['KEY', /^FAKE_TEST_ONLY_NOT_A_VALID_PRIVATE_KEY$/.test(nextLine?.trim() ?? '')]);
  if (/-----BEGIN CERTIFICATE-----/.test(line)) signals.push(['CERT', false]);
  for (const [kind, pattern] of [
    ['TOKEN', /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:AKIA|AKID)[A-Z0-9]{12,}|xox[baprs]-[A-Za-z0-9_-]{12,})\b/g],
    ['BEARER', /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{12,})\b/gi],
    ['CONNECTION', /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis):\/\/[^\s'"`:@/]+:([^\s'"`@/]+)@/gi],
    ['ASSIGNMENT', /\b(?:[\w-]{0,80}(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password))["']?\s*[:=]\s*["']?([A-Za-z0-9_~.+/-]{12,})/gi],
  ]) {
    const matches = [...line.matchAll(pattern)];
    if (matches.length) signals.push([kind, matches.every(match => placeholder.test((match[1] ?? match[0]).replace(/^(?:sk-|AKI[AD]|xox[baprs]-(?:0+-)*)/i, '')))]);
  }
  return signals;
}

export function safePath(path) {
  return secretSignals(path).length ? '（路径含疑似凭据，已隐藏）' : path;
}

export function sourceLink(repository, commit, path, line) {
  const adapter = repository && adapterForRepository(repository);
  if (!adapter) return null;
  if (path && safePath(path) !== path) return null;
  return adapter.sourceLink(repository, commit, path, line);
}

export function buildReport(entries, input, { repository = null, commit = null } = {}) {
  const { documents, skipped, bytes, limits } = input;
  const scores = categories.map(([id, label, weight]) => ({ id, label, weight, score: weight, deductions: [] }));
  const treeUrl = sourceLink(repository, commit);
  const findings = [];
  const limitations = [];
  const counts = new Map();
  const readable = path => (documents.get(path)?.findIndex(line => line !== null && line.trim()) ?? -1) + 1;
  const rootEntries = entries.filter(entry => !entry.path.includes('/') && !entry.submodule && entry.mode !== '120000');
  const manifests = rootEntries.filter(entry => manifestName.test(entry.path));
  const readme = rootEntries.find(entry => readmeName.test(entry.path)) ?? entries.find(entry => /^\.(?:github|gitlab)\/readme(?:\.[^/]+)?$/i.test(entry.path));
  const context = [readme?.path, ...manifests.map(entry => entry.path), ...rootEntries.map(entry => entry.path)].find(path => path && readable(path)) ?? [...documents.keys()].find(readable);
  const incompleteStartup = skipped.some(item => item.path === readme?.path || item.path === 'package.json' || /^(?:makefile|(?:start|run|serve)\.(?:sh|bat|cmd|ps1|vbs))$/i.test(item.path));

  function report(category, code, severity, points, reason, fix, path, line, isContext = false) {
    const id = `${code}-${(counts.get(code) ?? 0) + 1}`;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    const score = scores.find(item => item.id === category);
    const deduction = score.deductions.find(item => item.code === code);
    if (points && !deduction) {
      score.deductions.push({ code, rulePoints: points, findingId: id, reason });
    }
    if (counts.get(code) > 20) return;
    const safe = path && safePath(path);
    const location = safe && line ? { path: safe, line, url: sourceLink(repository, commit, path, line), context: isContext } : null;
    const item = { id, category, code, severity, reason, fix, location };
    if (location) findings.push(item);
    else limitations.push({ ...item, path: safe || null, url: treeUrl });
  }

  const docs = (code, points, reason, fix, preferred = readme?.path) => {
    const path = readable(preferred) ? preferred : context;
    report('documentation', code, 'medium', points, reason, fix, path, readable(path), true);
  };
  if (!readme) docs('DOC-README', 10, '未发现主 README。', '添加 README，写明环境、安装和启动步骤。');
  const readmeLines = documents.get(readme?.path);
  const docsContain = pattern => readmeLines?.some(line => line && pattern.test(line));
  if (readmeLines && !readmeLines.includes(null)) {
    if (!docsContain(/先决条件|前置条件|环境要求|运行环境|prerequisites?|requirements?|node(?:\.js)?\s*(?:>=|v)?\s*\d|python\s*(?:>=|v)?\s*\d/i)) docs('DOC-ENV', 5, 'README 未说明运行环境或版本要求。', '列出运行时、版本和必要的系统依赖。');
    if (!docsContain(/安装|installation|\binstall\b|\bnpm\s+ci\b|依赖准备|无需依赖|no dependencies/i)) docs('DOC-INSTALL', 7, 'README 未找到安装说明。', '补充可复制的依赖安装步骤。');
  }
  if (!manifests.length && !docsContain(/无需(?:安装)?依赖|no (?:external )?dependencies/i)) docs('DOC-DEPENDENCIES', 8, '未发现根目录依赖清单。', '添加依赖清单，或在 README 明确说明无需依赖。');
  else if (!rootEntries.some(entry => lockName.test(entry.path))) docs('DOC-LOCK', 4, '已发现依赖清单，但未发现根目录锁文件。', '在适用的生态中提交锁文件，或记录如何复现依赖版本。', manifests[0].path);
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
  const commands = /\b(?:pnpm\s+(?:run\s+)?(?:dev|start)|yarn\s+(?:run\s+)?(?:dev|start)|(?:python3?|node|dotnet|go|cargo|docker(?:\s+compose)?)\s+(?:-m\s+(?!pip\b)\S+|run\b|up\b|[^\s`]+\.(?:py|m?js))|make\s+(?:run|start)|[\w./\\-]+\.(?:sh|bat|cmd|ps1|vbs))\b/i;
  const rootStartup = [...documents].some(([path, lines]) => /^(?:start|run|serve)\.(?:sh|bat|cmd|ps1|vbs)$/i.test(path) && lines.some(line => line?.trim()) || /^makefile$/i.test(path) && lines.some(line => /^(?:run|start|serve)\s*:/.test(line ?? '')));
  const startNames = ['start', 'dev', 'serve'];
  let hasStartup = Boolean(docsContain(commands) || rootStartup || startNames.some(name => typeof scripts?.[name] === 'string'));
  const npmCommand = /\bnpm\s+(?:run\s+([\w:-]+)|(start)\b)/gi;
  if (readmeLines && scripts) {
    readmeLines.forEach((line, index) => {
      if (!line) return;
      for (const match of line.matchAll(npmCommand)) {
        if (typeof scripts[match[1] ?? match[2]] === 'string') continue;
        report('documentation', 'DOC-NPM-SCRIPT', 'high', 8, 'README 引用的 npm 命令不在 package.json 的 scripts 中。', '修正文档命令，或补充对应脚本。', readme.path, index + 1);
      }
    });
    hasStartup ||= readmeLines.some(line => line && [...line.matchAll(npmCommand)].some(match => {
      const name = match[1] ?? match[2];
      return !/^(?:build|test|lint|install|format|check)(?::|$)/i.test(name) && typeof scripts[name] === 'string';
    }));
  }
  if (!hasStartup && !incompleteStartup) docs('DOC-START', 12, '未验证到明确的启动入口。', '在 README 中写明启动命令和入口；不要求独立脚本。');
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

  const normalize = path => path.replaceAll('\\', '/').toLowerCase();
  const windows = entries.filter(entry => !entry.submodule && entry.mode !== '120000' && windowsScript.test(entry.path));
  const normalizedPaths = new Set(entries.filter(entry => !entry.submodule && entry.mode !== '120000').map(entry => normalize(entry.path)));
  const workflowScripts = new Set([...documents].filter(([path]) => /^\.github\/workflows\//i.test(path)).flatMap(([, lines]) => lines.flatMap(line => (line ?? '').match(/[\w.-]+\.(?:bat|cmd|ps1|vbs)\b/gi) ?? [])).map(normalize));
  const startupLines = (readmeLines ?? []).map((line, index) => ({ line: normalize(line ?? ''), index })).filter(({ line }) => /\b(?:run|start|build|install|launch|execute)\b|运行|启动|安装|执行/.test(line));
  const hasPosixEntry = rootEntries.some(entry => /^(?:makefile|configure|(?:start|run|build|setup)\.sh)$/i.test(entry.path));
  const hasCrossPlatformStart = scripts && ['start', 'dev', 'serve'].some(name => typeof scripts[name] === 'string' && !/\.(?:bat|cmd|vbs)\b|\bpowershell(?:\.exe)?\b/i.test(scripts[name]));
  for (const entry of windows) {
    const path = entry.path;
    if (/(?:^|\/)(?:\.github|testdata|tests?|fixtures?)(?:\/|$)/i.test(path) || /\/executor\/powershell\//i.test(path)) continue;
    const name = base(path).toLowerCase();
    const sibling = normalize(path).replace(windowsScript, '');
    const alternatives = hasPosixEntry || hasCrossPlatformStart || normalizedPaths.has(sibling) || normalizedPaths.has(`${sibling}.sh`);
    const docIndex = startupLines.find(({ line }) => line.includes(name))?.index ?? -1;
    const scriptIndex = pkg?.findIndex(line => line && normalize(line).includes(name)) ?? -1;
    const requiredScript = scripts && ['start', 'dev', 'serve', 'preinstall', 'install', 'postinstall'].some(key => typeof scripts[key] === 'string' && normalize(scripts[key]).includes(name));
    const psPortable = /\.ps1$/i.test(path) && Boolean(docsContain(/\bpwsh\b|cross.platform|跨平台/i));
    if (docIndex < 0 && !requiredScript && workflowScripts.has(name)) continue;
    const conventionalEntry = /^(?:start|run|serve)\.(?:bat|cmd|vbs)$/i.test(path) && readable(path);
    if (!alternatives && !psPortable && (docIndex >= 0 || requiredScript || conventionalEntry)) {
      const evidencePath = docIndex >= 0 ? readme.path : requiredScript ? 'package.json' : path;
      const evidenceLine = docIndex >= 0 ? docIndex + 1 : requiredScript ? scriptIndex + 1 : readable(path);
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
    const parser = /(?:^|\/)(?:paths\.rs|clipboard_paste\.rs|homedir\.go)$/.test(path);
    const doc = /\.(?:md|rst|adoc)$/i.test(path);
    const sandbox = /sandbox.*(?:profile|allowlist)/i.test(path);
    lines.forEach((line, index) => {
      if (!line) return;
      const pathMatch = pathLiteral.exec(line.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]+/gi, ''))?.[0];
      const pathValue = pathMatch?.replace(/^["'`]/, '');
      const fixedProfile = /(?:^|\/)install\.(?:cmd|bat|ps1)$/i.test(path) && /(?:%USERPROFILE%|\$env:USERPROFILE)[\\/]AppData[\\/]/i.test(line);
      const parserExpression = parser && /regex|pattern|match|parse|byte|prefix|starts_with|components/i.test(line);
      if (!parserExpression && (fixedProfile || (pathMatch && !genericPath.test(pathMatch) && (/^[A-Za-z]:|^\/(?:Users|home|private\/var|opt|srv)/i.test(pathValue) || /\b(?:path|directory|folder|dir|root|file|workdir|cd)\b/i.test(line))))) {
        const low = doc || test || sandbox;
        report('paths', sandbox || doc ? 'PATH-CONTEXT' : test ? 'PATH-TEST' : 'PATH-HARDCODED', sandbox || doc ? 'info' : test ? 'low' : 'high', low ? (test && !sandbox && !doc ? 3 : 0) : 15,
          sandbox ? '沙箱白名单包含固定路径。' : doc ? '文档示例包含固定路径。' : test ? '测试文件包含固定路径。' : '发现固定的本机路径或安装目录布局。',
          '优先使用仓库相对路径、运行环境提供的目录或可配置参数。', path, index + 1);
      }
      if (windowsScript.test(path) && /%~dp0/i.test(line)) report('paths', 'PATH-BATCH-RELATIVE', 'info', 0, '批处理脚本使用脚本目录作为相对锚点，并非硬编码个人路径。', '确认跨平台入口有等效的定位方式。', path, index + 1);
      const signals = secretSignals(line, lines[index + 1]);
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
  const excluded = new Set(skipped.map(item => item.path));
  for (const category of scores) {
    const relevant = entries.filter(({ path }) => category.id === 'documentation'
      ? priority(path) === 0 || priority(path) === 2
      : category.id === 'windows' ? windowsScript.test(path) || /^\.github\/workflows\//i.test(path) || priority(path) === 0 || priority(path) === 2
        : true);
    const complete = relevant.filter(({ path }) => documents.has(path) && !excluded.has(path)).length;
    const partial = relevant.filter(({ path }) => documents.has(path) && excluded.has(path)).length;
    const state = !commit ? 'insufficient' : complete === relevant.length ? 'checked' : complete || partial ? 'partial' : 'insufficient';
    category.coverage = { state, complete, partial, total: relevant.length };
    if (state !== 'checked') category.score = null;
  }
  const provisional = scores.some(item => item.score === null);
  const total = provisional ? null : scores.reduce((sum, item) => sum + item.score, 0);
  return {
    version, commit, treeUrl, score: total, maxScore: 100, provisional,
    scoring: '各项从满分起算；同一规则最多扣一次，各项最低 0 分。覆盖不足时不出正式分数，只列已确认的扣分及证据。静态检查不代表已验证项目能运行。',
    categories: scores, findings: findings.sort((left, right) => severityOrder.indexOf(left.severity) - severityOrder.indexOf(right.severity)), limitations,
    omittedFindings: [...counts].filter(([, count]) => count > 20).map(([code, count]) => ({ code, count: count - 20 })),
    coverage: { total: entries.length, complete: [...documents.keys()].filter(path => !excluded.has(path)).length, partial: skipped.filter(item => item.reason === 'long-line').length,
      bytes, limits, unlocated, skipped: skipped.map(item => ({ reason: item.reason, path: safePath(item.path) })) },
  };
}
