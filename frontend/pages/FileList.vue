<script setup lang='ts'>
import { computed, ref } from 'vue';
import { displayReport, isAiReview, isScanReport, isSetupContract, type AiReview, type RepositoryFile, type ScanReport, type ScanResponse } from '../api/scan-response';

const url = ref('');
const exampleUrl = 'https://github.com/octocat/Hello-World';
const status = ref('');
const busy = ref(false);
const attemptUrl = ref('');
const scanFailed = ref(false);
const scannedUrl = ref('');
const commit = ref<string | null>(null);
const files = ref<RepositoryFile[]>([]);
const pageSize = 100;
const page = ref(0);
const pageCount = computed(() => Math.ceil(files.value.length / pageSize));
const visibleFiles = computed(() => files.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const skippedLimit = ref(pageSize);
const report = ref<ScanReport | null>(null);
const aiReview = ref<AiReview | null>(null);
const aiSnapshot = ref<string | null>(null);
const aiBusy = ref(false);
const aiStatus = ref('');
const scoreDetails = ref<HTMLDetailsElement | null>(null);
const contract = computed(() => isSetupContract(report.value?.contract) ? report.value.contract : null);
const contractStatuses = { resolved: '静态一致', blocked: '确认不一致', ambiguous: '存在多个候选', unknown: '无法确认' };
const contractGroups = computed(() => contract.value ? [
  { label: '安装路径', status: contract.value.coverage.install, plans: contract.value.installPlans },
  { label: '启动路径', status: contract.value.coverage.start, plans: contract.value.startPlans },
] : []);

function exportContract() {
  if (!contract.value) return;
  const download = URL.createObjectURL(new Blob([JSON.stringify(contract.value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = download;
  link.download = 'repolint-contract.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(download), 1000);
}
const missingCategoryCoverage = computed(() => report.value?.categories.some(category => !category.coverage));
const severityLabels = { critical: '严重', high: '高', medium: '中', low: '低', info: '提示' };
const severityOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const topRisks = computed(() => report.value ? [...report.value.findings, ...report.value.limitations]
  .filter(item => item.severity !== 'info')
  .sort((left, right) => severityOrder[left.severity] - severityOrder[right.severity])
  .slice(0, 3) : []);
const coverageLabels = { checked: '已检查', partial: '部分检查', insufficient: '证据不足' };
const skipLabels: Record<string, string> = { binary: '二进制', submodule: '子模块', symlink: '符号链接', generated: '生成或第三方产物', time: '超时', count: '文件数超限', 'remote-count': '远程读取文件数超限', budget: '总读取量超限', size: '单文件过大', encoding: '编码不支持', integrity: '内容与提交不一致', unavailable: '读取失败', 'long-line': '超长行（仅跳过这些行）' };
Object.assign(skipLabels, { 'remote-time': '远程读取超时', 'remote-budget': '远程读取量超限', 'lfs-pointer': '仅有 Git LFS 指针，未读取实际内容', 'path-encoding': '路径不是有效 UTF-8' });
const skippedSummary = computed(() => {
  const counts = new Map<string, number>();
  for (const { reason } of report.value?.coverage.skipped ?? []) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].sort((left, right) => right[1] - left[1]).map(([reason, count]) => `${skipLabels[reason] ?? reason} ${count} 项`).join('；');
});

function evidence(id: string) {
  return report.value?.findings.find(item => item.id === id) ?? report.value?.limitations.find(item => item.id === id);
}

function scanRepository(repository: string) {
  if (busy.value) return;
  url.value = repository;
  return lookup();
}

async function lookup() {
  if (busy.value) return;
  const repository = url.value.trim();
  attemptUrl.value = repository;
  scanFailed.value = false;
  busy.value = true;
  status.value = '正在静态扫描仓库…';
  try {
    const response = await fetch('/api/files', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: repository, report: true, aiSnapshot: true }),
    });
    const result: ScanResponse | null = await response.json().catch(() => null);
    if (!response.ok) {
      scanFailed.value = true;
      status.value = result?.error ? `${result.error}（HTTP ${response.status}）` : `本地服务返回 HTTP ${response.status}，没有提供错误说明。`;
      return;
    }
    if (!Array.isArray(result?.files) || (result.commit !== null && typeof result.commit !== 'string')) {
      scanFailed.value = true;
      status.value = '本地服务返回的文件清单格式无效。';
      return;
    }
    const nextReport = isScanReport(result.report) ? displayReport(result.report) : null;
    if (!nextReport && report.value) {
      scanFailed.value = true;
      status.value = '本次检查报告缺失或格式无效。';
      return;
    }
    scannedUrl.value = repository;
    page.value = 0;
    skippedLimit.value = pageSize;
    files.value = result.files;
    commit.value = result.commit;
    report.value = nextReport;
    aiReview.value = null;
    aiStatus.value = '';
    aiSnapshot.value = typeof result.aiSnapshot === 'string' ? result.aiSnapshot : null;
    status.value = !report.value ? `文件清单可用（${files.value.length} 项），但检查报告缺失或格式无效。` :
      files.value.length ? `共 ${files.value.length} 项。` : '仓库没有已提交的文件。';
  } catch {
    scanFailed.value = true;
    status.value = '无法连接本地服务，请检查服务是否正在运行。';
  } finally {
    busy.value = false;
  }
}

async function requestAiReview() {
  const token = aiSnapshot.value;
  if (aiBusy.value || !report.value || !token || !commit.value) return;
  aiBusy.value = true;
  aiStatus.value = '正在请求 AI 复核（只发送脱敏结构化结果）…';
  try {
    const response = await fetch('/api/ai-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const result = await response.json().catch(() => null) as { aiReview?: unknown; error?: string } | null;
    if (token !== aiSnapshot.value) return;
    if (!response.ok) {
      aiStatus.value = result?.error ? `${result.error}（HTTP ${response.status}）` : `AI 服务返回 HTTP ${response.status}。`;
      return;
    }
    if (!isAiReview(result?.aiReview) || result.aiReview.commit !== commit.value) {
      aiStatus.value = '未采用 AI 建议：返回结果无效或与当前提交不一致。';
      return;
    }
    aiReview.value = result.aiReview;
    aiStatus.value = 'AI 建议仅供参考，不会改变规则评分或 CI 结论。';
  } catch { if (token === aiSnapshot.value) aiStatus.value = '无法连接 AI 复核接口。'; }
  finally { aiBusy.value = false; }
}
</script>

<template>
  <main class='pixel-shell'>
    <nav class='pixel-nav' aria-label='页面导航'>
      <span class='pixel-brand'>REPOLINT</span>
      <a href='/' aria-current='page'>仓库扫描</a><a href='/__debug'>扫描调试</a>
    </nav>
    <header class='pixel-panel pixel-hero'>
      <p class='pixel-kicker'>01 / REPOSITORY SCAN</p>
      <h1>仓库安装与启动契约</h1>
      <p>静态扫描公开仓库的默认分支，只读取文件，不运行目标仓库代码。</p>
      <div class='pixel-tags' aria-label='支持的平台'>
        <span>GitHub</span><span>GitLab.com</span><span>Bitbucket</span><span>Gitee</span>
      </div>
    </header>
    <form id='lookup' class='pixel-panel' @submit.prevent='lookup'>
      <p class='pixel-kicker'>02 / INPUT</p>
      <label for='url'>公开仓库 HTTPS 链接</label>
      <div class='controls'>
        <input id='url' v-model.trim='url' type='url' required maxlength='2048' :disabled='busy' placeholder='https://github.com/owner/repo'>
        <button type='submit' :disabled='busy'>{{ busy ? '扫描中…' : '扫描仓库' }}</button>
        <button type='button' :disabled='busy' @click='scanRepository(exampleUrl)'>试用示例仓库</button>
      </div>
    </form>
    <p id='status' class='pixel-status' role='status'>{{ status || '等待仓库链接。' }}</p>
    <div v-if='scanFailed' class='pixel-panel'>
      <p>未能完成检查：<code>{{ attemptUrl }}</code></p>
      <button type='button' @click='scanRepository(attemptUrl)'>重试该仓库</button>
    </div>
    <section v-if='report' class='pixel-panel' aria-labelledby='overview-title'>
      <p class='pixel-kicker'>03 / SCAN SUMMARY</p>
      <h2 id='overview-title'>接入就绪度</h2>
      <p v-if='busy || scanFailed' class='pixel-status'>以下为上次成功的报告，不是本次扫描结果。</p>
      <p><code>{{ contract?.repository ?? scannedUrl }}</code> · 提交 <code>{{ commit ?? '无提交' }}</code></p>
      <p class='score-value' :class='{ pending: report.score === null }'>{{ report.score === null ? '覆盖不足，暂不评分' : report.score + ' / ' + report.maxScore }}</p>
      <p>这是静态检查结果，不代表项目已验证可运行。<a href='#score-details' @click='scoreDetails && (scoreDetails.open = true)'>查看评分与扣分明细</a></p>
      <ul class='category-grid overview-categories'>
        <li v-for='category in report.categories' :key='category.id' class='score-category'>
          <strong>{{ category.label }}</strong> · {{ category.score === null ? '未评分' : category.score + ' / ' + category.weight }}
          <div>{{ category.coverage ? coverageLabels[category.coverage.state] : '未提供覆盖数据' }}</div>
        </li>
      </ul>
      <h3>主要风险</h3>
      <ol v-if='topRisks.length'>
        <li v-for='item in topRisks' :key='item.id'>
          <strong :class='`severity-${item.severity}`'>{{ severityLabels[item.severity] }}</strong> ·
          <a :href='`#risk-${item.id}`'>{{ item.reason }}</a>
        </li>
      </ol>
      <p v-else>已覆盖范围内未发现需优先处理的风险。</p>
      <a href='#risk-title'>查看全部风险和证据</a>
    </section>
    <section v-if='report' class='pixel-panel' aria-labelledby='contract-title'>
      <p class='pixel-kicker'>04 / SETUP CONTRACT</p>
      <h2 id='contract-title'>安装与启动契约</h2>
      <p v-if='!contract'>当前响应没有可用的契约预览。文件清单和旧报告仍可查看。</p>
      <template v-else>
        <p v-if='contract.repository'><code>{{ contract.repository }}</code></p>
        <p>扫描提交：<code>{{ contract.commit ?? '无提交' }}</code> · 规则 {{ report.version }} · 契约 {{ contract.schemaVersion }}</p>
        <p>「静态一致」只表示已解析的引用一致，不代表命令已运行或项目能启动。</p>
        <p v-if='contract.coverage.readme === "unknown"'>README 缺失或未完整读取，不能确认完整计划。</p>
        <section v-for='group in contractGroups' :key='group.label' class='contract-group'>
          <h3>{{ group.label }} · {{ contractStatuses[group.status] }}</h3>
          <p v-if='!group.plans.length'>没有可解析的候选命令。</p>
          <ol v-else>
            <li v-for='item in group.plans' :key='item.id'>
              <strong>{{ contractStatuses[item.status] }}</strong> · <code>{{ item.command ?? '命令未确认或已隐藏' }}</code>
              <span v-if='item.role === "alternative"'> · 文档标注为备选</span>
              <div>工作目录：<code>{{ item.cwd ?? '未知' }}</code><template v-if='item.platforms.includes("windows")'> · Windows</template></div>
              <div v-if='item.targets.length'>引用目标：<code>{{ item.targets.join(' → ') }}</code></div>
              <div v-for='(proof, index) in item.evidence' :key='index'>
                证据：<a v-if='proof.url' :href='proof.url' target='_blank' rel='noopener noreferrer'><code>{{ proof.line === null ? '查看提交文件树' : `${proof.path}:${proof.line}` }}</code></a><span v-else>不可定位</span>
              </div>
              <div v-for='issue in item.issues' :key='issue'><a v-if='evidence(issue)' :href='`#risk-${issue}`'>查看判定原因</a></div>
            </li>
          </ol>
        </section>
        <h3>运行时与配置声明</h3>
        <p v-if='!contract.runtimeRequirements?.length && !contract.configurationRequirements?.length'>未提取到声明，不代表没有要求。</p>
        <p v-if='contract.configurationRequirements?.length'>配置名称来自示例文件，不代表全部必填；不显示配置值。</p>
        <ul v-if='contract.runtimeRequirements?.length || contract.configurationRequirements?.length'>
          <li v-for='(item, index) in [...(contract.runtimeRequirements ?? []), ...(contract.configurationRequirements ?? [])]' :key='index'>
            <code>{{ item.name }}</code> {{ item.version }} · <a v-if='item.evidence.url' :href='item.evidence.url' target='_blank' rel='noopener noreferrer'>{{ item.evidence.path }}:{{ item.evidence.line }}</a>
          </li>
        </ul>
        <button type='button' @click='exportContract'>导出契约 JSON</button>
      </template>
    </section>
    <section v-if='report' class='pixel-panel' aria-labelledby='ai-title'>
      <p class='pixel-kicker'>AI / ADVISORY REVIEW</p>
      <h2 id='ai-title'>AI 接手建议</h2>
      <p>点击后仅向已配置的 AI 服务发送检查状态、规则编号等结构化数据，不发送仓库原文、命令、路径或链接。AI 只为建议排序，不参与评分。</p>
      <p v-if='!aiSnapshot'>AI 未启用，或本次报告没有可定位的证据。</p>
      <button v-else-if='!aiReview' type='button' :disabled='busy || aiBusy' @click='requestAiReview'>{{ aiBusy ? '复核中…' : '获取 AI 建议' }}</button>
      <p v-if='aiStatus' class='pixel-status' role='status'>{{ aiStatus }}</p>
      <template v-if='aiReview'>
        <p>建议排序：{{ aiReview.provider === 'openai' ? 'OpenAI' : '阿里云百炼' }}</p>
        <p v-if='!aiReview.recommendations.length'>AI 未选出需要优先处理的建议；这不代表所有检查通过。</p>
        <ol v-else><li v-for='item in aiReview.recommendations' :key='item.id'>
          {{ item.text }}
          <a :href='item.evidence.url' target='_blank' rel='noopener noreferrer'><code>{{ item.evidence.line === null ? '查看提交文件树' : `${item.evidence.path}:${item.evidence.line}` }}</code></a>
        </li></ol>
      </template>
    </section>
    <details v-if='report' ref='scoreDetails' class='pixel-panel score-panel'>
      <summary id='score-details'>评分、扣分与文件覆盖明细</summary>
      <p v-if='missingCategoryCoverage'>当前响应没有完整的分项覆盖数据。请重启更新后的本地服务，再重新扫描。</p>
      <p>规则版本 {{ report.version }}。{{ report.scoring }}</p>
      <p>完整检查 {{ report.coverage.complete }} / {{ report.coverage.total }} 项，部分检查 {{ report.coverage.partial }} 项。</p>
      <p v-if='skippedSummary'>未完整检查原因：{{ skippedSummary }}。</p>
      <details v-if='report.coverage.skipped.length'>
        <summary>查看未完整检查的文件（{{ report.coverage.skipped.length }}）</summary>
        <ul><li v-for='(item, index) in report.coverage.skipped.slice(0, skippedLimit)' :key='index'><code>{{ item.path }}</code>：{{ skipLabels[item.reason] ?? item.reason }}</li></ul>
        <button v-if='skippedLimit < report.coverage.skipped.length' @click='skippedLimit += pageSize'>再显示 {{ pageSize }} 项</button>
      </details>
      <div class='category-grid'>
      <details v-for='category in report.categories' :key='category.id' class='score-category'>
        <summary>
          {{ category.label }}（{{ category.weight }} 分）：{{ category.coverage ? coverageLabels[category.coverage.state] : '未提供覆盖数据' }}
          <template v-if='category.score !== null'> · {{ category.score }} / {{ category.weight }}</template>
          <span v-if='category.score !== null' class='pixel-meter' aria-hidden='true'>
            <span v-for='step in 10' :key='step' :style='{ "--fill": Math.max(0, Math.min(100, (category.score / category.weight * 10 - step + 1) * 100)) + "%" }'></span>
          </span>
        </summary>
        <p v-if='category.coverage'>完整检查 {{ category.coverage.complete }} / {{ category.coverage.total }} 项，部分检查 {{ category.coverage.partial }} 项。</p>
        <ul v-if='category.deductions.length'>
          <li v-for='deduction in category.deductions' :key='deduction.code'>
            规则扣 {{ deduction.rulePoints }} 分，实际扣 {{ deduction.points }} 分：{{ deduction.reason }}
            <a v-if='evidence(deduction.findingId)' :href='`#risk-${deduction.findingId}`'>查看证据</a>
          </li>
        </ul>
        <p v-else>在已覆盖范围内未触发扣分规则。</p>
      </details>
      </div>
    </details>
    <section v-if='report' class='pixel-panel risk-panel' aria-labelledby='risk-title'>
      <p class='pixel-kicker'>05 / FINDINGS</p>
      <h2 id='risk-title'>契约问题与其他风险</h2>
      <p v-if='!report.findings.length'>在已覆盖范围内没有可定位的发现。</p>
      <ol v-else>
        <li v-for='item in report.findings' :id='`risk-${item.id}`' :key='item.id'>
          <strong :class='`severity-${item.severity}`'>{{ severityLabels[item.severity] }}</strong> · {{ item.reason }}
          <div>
            <a v-if='item.location.url' :href='item.location.url' target='_blank' rel='noopener noreferrer'><code>{{ item.location.path }}:{{ item.location.line }}</code></a>
            <code v-else>{{ item.location.path }}:{{ item.location.line }}</code>
            <span v-if='item.location.context'>（缺失项的上下文）</span>
          </div>
          <div>建议：{{ item.fix }}</div>
        </li>
      </ol>
      <p v-for='item in report.omittedFindings' :key='item.code'>{{ item.code }} 另有 {{ item.count }} 处同类发现未展开。</p>
      <h3 v-if='report.limitations.length'>无法定位到具体行</h3>
      <ul v-if='report.limitations.length'>
        <li v-for='item in report.limitations' :id='`risk-${item.id}`' :key='item.id'>
          <strong :class='`severity-${item.severity}`'>{{ severityLabels[item.severity] }}</strong> · {{ item.reason }}
          <code v-if='item.path'>{{ item.path }}</code>
          <a v-if='item.url' :href='item.url' target='_blank' rel='noopener noreferrer'>查看此提交的文件树</a>
          <div>建议：{{ item.fix }}</div>
        </li>
      </ul>
    </section>
    <section v-if='commit' id='results' class='pixel-panel' aria-label='文件清单'>
      <p class='pixel-kicker'>06 / FILE TREE</p>
      <details>
        <summary>文件清单（{{ files.length }} 项）</summary>
        <p>提交：<code id='commit'>{{ commit }}</code></p>
        <p v-if='pageCount > 1'>
          <button :disabled='page === 0' @click='page--'>上一页</button>
          第 {{ page + 1 }} / {{ pageCount }} 页
          <button :disabled='page + 1 === pageCount' @click='page++'>下一页</button>
        </p>
        <ol id='files' :start='page * pageSize + 1'>
          <li v-for='(file, index) in visibleFiles' :key='index'><code>{{ file.path }}</code><template v-if='file.submodule'>（子模块，未展开）</template></li>
        </ol>
      </details>
    </section>
  </main>
</template>

<style>
  :root {
    font: 16px/1.55 system-ui, sans-serif;
    color: #182821;
    background: #eef1e4;
    --pixel-ink: #182821;
    --pixel-paper: #fcfdf6;
    --pixel-accent: #c1f47b;
    --pixel-dim: #455948;
    --pixel-mono: ui-monospace, Consolas, monospace;
  }
  body { margin: 0; background-image: linear-gradient(#18282112 1px, transparent 1px), linear-gradient(90deg, #18282112 1px, transparent 1px); background-size: 20px 20px; }
  .pixel-shell { box-sizing: border-box; display: grid; gap: 1.25rem; max-width: 72rem; margin: auto; padding: 1.5rem 1rem 3rem; }
  .pixel-shell a { color: #264d36; text-underline-offset: .18em; }
  .pixel-shell :focus-visible { outline: 3px solid #345dcc; outline-offset: 3px; }
  .pixel-nav { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
  .pixel-brand { margin-right: auto; font: 900 1.05rem var(--pixel-mono); letter-spacing: .12em; }
  .pixel-nav a { padding: .4rem .65rem; border: 2px solid var(--pixel-ink); background: var(--pixel-paper); text-decoration: none; font-weight: 700; }
  .pixel-nav a[aria-current], .pixel-nav a:hover { background: var(--pixel-accent); }
  .pixel-panel { min-width: 0; padding: clamp(1rem, 3vw, 1.6rem); border: 2px solid var(--pixel-ink); background: var(--pixel-paper); box-shadow: 4px 4px 0 var(--pixel-ink); overflow-wrap: anywhere; }
  .pixel-kicker { margin: 0 0 .5rem; color: var(--pixel-dim); font: 800 .78rem/1.5 var(--pixel-mono); letter-spacing: .09em; }
  .pixel-hero { background: var(--pixel-ink); color: var(--pixel-paper); }
  .pixel-hero .pixel-kicker { color: var(--pixel-accent); }
  .pixel-hero h1 { margin: 0; font-size: clamp(1.65rem, 5vw, 3rem); line-height: 1.2; }
  .pixel-tags { display: flex; flex-wrap: wrap; gap: .45rem; }
  .pixel-tags span { border: 1px solid #aabda1; padding: .2rem .5rem; font: .8rem/1.5 var(--pixel-mono); }
  .pixel-status { margin: 0; padding: .65rem .8rem; border: 1px dashed var(--pixel-dim); background: #f1f5e8; overflow-wrap: anywhere; }
  .pixel-shell input, .pixel-shell select, .pixel-shell button { box-sizing: border-box; border: 2px solid var(--pixel-ink); border-radius: 0; padding: .55rem .75rem; font: inherit; color: inherit; background: var(--pixel-paper); }
  .pixel-shell button { color: var(--pixel-ink); background: var(--pixel-accent); font-weight: 750; cursor: pointer; }
  .pixel-shell button:hover:not(:disabled) { box-shadow: 2px 2px 0 var(--pixel-ink); }
  .pixel-shell button:disabled { background: #e3e9d9; cursor: default; color: var(--pixel-dim); }
</style>

<style scoped>
  label { display: block; font-weight: 600; margin-bottom: .5rem; }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
  input { flex: 1 1 15rem; min-width: 0; font-family: var(--pixel-mono); }
  ol, ul { padding-left: 1.5rem; }
  li { padding: .2rem 0; }
  code { white-space: pre-wrap; overflow-wrap: anywhere; }
  h2 { margin-top: 0; font-size: 1.15rem; }
  summary { cursor: pointer; font-weight: 700; }
  .score-value { margin: 0; font: 900 clamp(1.75rem, 5vw, 3rem)/1.2 var(--pixel-mono); }
  .score-value.pending { font: 750 1.25rem/1.4 system-ui, sans-serif; }
  .category-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; margin-top: 1rem; align-items: start; }
  .overview-categories { padding: 0; list-style: none; }
  .score-category { border: 1px solid var(--pixel-ink); padding: .7rem; background: #f1f5e8; }
  .pixel-meter { display: grid; grid-template-columns: repeat(10, minmax(0, 1fr)); gap: 3px; margin-top: .55rem; }
  .pixel-meter span { height: .55rem; border: 1px solid #55715b; background: linear-gradient(90deg, #396d42 var(--fill), var(--pixel-paper) var(--fill)); }
  .risk-panel li + li, #files li + li { border-top: 1px dashed #b7c3b1; }
  .contract-group { border-top: 1px dashed #b7c3b1; }
  li:target { background: var(--pixel-accent); outline: 2px solid var(--pixel-ink); scroll-margin-top: 1rem; }
  .severity-critical, .severity-high { color: #a12823; }
  .severity-medium { color: #855500; }
  @media (max-width: 38rem) { .category-grid { grid-template-columns: 1fr; } }
</style>
