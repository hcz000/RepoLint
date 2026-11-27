<script setup lang='ts'>
import { computed, onUnmounted, ref } from 'vue';
import { displayReport, isAiReview, isScanReport, isSetupContract, retryAfterDeadline, scanFailureMessage, type AiReview, type ApiError, type RepositoryFile, type ScanReport, type ScanResponse } from '../api/scan-response';

const url = ref('');
const exampleUrl = 'https://github.com/octocat/Hello-World';
const status = ref('');
const busy = ref(false);
const attemptUrl = ref('');
const scanFailed = ref(false);
const { seconds: retrySeconds, wait: waitToRetry } = retryCountdown();
const scanDisabled = computed(() => busy.value || retrySeconds.value > 0);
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
const aiFailed = ref(false);
const aiSnapshotExpired = ref(false);
const { seconds: aiRetrySeconds, wait: waitToRetryAi } = retryCountdown();
const aiDisabled = computed(() => busy.value || aiBusy.value || aiRetrySeconds.value > 0);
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
const topRisks = computed(() => {
  if (!report.value) return [];
  const items = [...report.value.findings, ...report.value.limitations];
  const groups = new Map<string, string[]>();
  for (const [first, ...related] of report.value.riskGroups ?? []) {
    if (!first) continue;
    groups.set(first, related);
    for (const id of related) groups.set(id, []);
  }
  return items.filter(item => item.severity !== 'info' && (!groups.has(item.id) || groups.get(item.id)?.length))
    .sort((left, right) => severityOrder[left.severity] - severityOrder[right.severity])
    .slice(0, 3).map(item => ({ item, related: groups.get(item.id) ?? [] }));
});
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

function findingLabel(id: string) {
  const finding = evidence(id);
  return finding && 'location' in finding ? `${finding.location.path}:${finding.location.line}` : '查看风险明细';
}

function scanRepository(repository: string) {
  if (scanDisabled.value) return;
  url.value = repository;
  return lookup();
}

function retryCountdown() {
  const seconds = ref(0);
  let timer: number | undefined;
  onUnmounted(() => window.clearInterval(timer));
  function wait(deadline: number) {
    window.clearInterval(timer);
    const update = () => {
      seconds.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (!seconds.value) window.clearInterval(timer);
    };
    update();
    if (seconds.value) timer = window.setInterval(update, 250);
  }
  return { seconds, wait };
}

async function lookup() {
  if (scanDisabled.value) return;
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
    const deadline = retryAfterDeadline(response.headers.get('Retry-After'));
    const result: ScanResponse | null = await response.json().catch(() => null);
    if (!response.ok) {
      scanFailed.value = true;
      status.value = scanFailureMessage(response.status, result);
      if (deadline !== null) waitToRetry(deadline);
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
    aiFailed.value = false;
    aiSnapshotExpired.value = false;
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
  if (aiDisabled.value || aiSnapshotExpired.value || !report.value || !token || !commit.value) return;
  aiBusy.value = true;
  aiFailed.value = false;
  aiStatus.value = '正在请求 AI 复核（只发送脱敏结构化结果）…';
  try {
    const response = await fetch('/api/ai-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const deadline = retryAfterDeadline(response.headers.get('Retry-After'));
    const result = await response.json().catch(() => null) as (ApiError & { aiReview?: unknown }) | null;
    if (!response.ok && deadline !== null) waitToRetryAi(deadline);
    if (token !== aiSnapshot.value) return;
    if (!response.ok) {
      aiFailed.value = true;
      aiSnapshotExpired.value = result?.code === 'AI_SNAPSHOT_EXPIRED' || response.status === 410;
      aiStatus.value = aiSnapshotExpired.value ? 'AI 复核所需的扫描结果已过期，请重新扫描仓库。' :
        typeof result?.error === 'string' && result.error ? `${result.error}（HTTP ${response.status}）` : `AI 服务返回 HTTP ${response.status}。`;
      return;
    }
    if (!isAiReview(result?.aiReview) || result.aiReview.commit !== commit.value) {
      aiFailed.value = true;
      aiStatus.value = '未采用 AI 建议：返回结果无效或与当前提交不一致。';
      return;
    }
    aiReview.value = result.aiReview;
    aiStatus.value = 'AI 建议仅供参考，不会改变规则评分或 CI 结论。';
  } catch {
    if (token === aiSnapshot.value) {
      aiFailed.value = true;
      aiStatus.value = '无法连接 AI 复核接口。';
    }
  } finally { aiBusy.value = false; }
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
        <button type='submit' :disabled='scanDisabled'>{{ busy ? '扫描中…' : '扫描仓库' }}</button>
        <button type='button' :disabled='scanDisabled' @click='scanRepository(exampleUrl)'>试用示例仓库</button>
      </div>
    </form>
    <p id='status' class='pixel-status' role='status'>{{ status || '等待仓库链接。' }}</p>
    <div v-if='scanFailed' class='pixel-panel'>
      <p>未能完成检查：<code>{{ attemptUrl }}</code></p>
      <p v-if='retrySeconds'>{{ retrySeconds }} 秒后可手动重试。</p>
      <button type='button' :disabled='scanDisabled' @click='scanRepository(attemptUrl)'>重试该仓库</button>
    </div>
    <section v-if='report' class='pixel-panel' aria-labelledby='overview-title'>
      <p class='pixel-kicker'>03 / SCAN SUMMARY</p>
      <h2 id='overview-title'>接入就绪度</h2>
      <p v-if='busy || scanFailed' class='pixel-status'>以下为上次成功的报告，不是本次扫描结果。</p>
      <p><code>{{ contract?.repository ?? scannedUrl }}</code> · {{ busy || scanFailed ? '旧提交（commit）' : '提交' }} <code>{{ commit ?? '无提交' }}</code></p>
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
        <li v-for='{ item, related } in topRisks' :key='item.id'>
          <strong :class='`severity-${item.severity}`'>{{ severityLabels[item.severity] }}</strong> ·
          <a :href='`#risk-${item.id}`'>{{ item.reason }}</a>
          <span v-if='"location" in item'> · <code>{{ item.location.path }}</code></span>
          <details v-if='related.length'>
            <summary>同文件同规则，已定位 {{ related.length + 1 }} 处</summary>
            <ul><li v-for='id in [item.id, ...related]' :key='id'>
              <a :href='`#risk-${id}`'>{{ findingLabel(id) }}</a>
            </li></ul>
          </details>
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
      <button v-else-if='aiSnapshotExpired' type='button' :disabled='scanDisabled' @click='scanRepository(scannedUrl)'>重新扫描该仓库</button>
      <button v-else-if='!aiReview' type='button' :disabled='aiDisabled' @click='requestAiReview'>{{ aiBusy ? '复核中…' : aiFailed ? '重试 AI 复核' : '获取 AI 建议' }}</button>
      <p v-if='aiStatus' class='pixel-status' role='status'>{{ aiStatus }}</p>
      <p v-if='aiSnapshot && !aiSnapshotExpired && !aiReview && aiRetrySeconds'>{{ aiRetrySeconds }} 秒后可手动重试 AI 复核。</p>
      <template v-if='aiReview'>
        <p>建议排序：{{ aiReview.provider === 'openai' ? 'OpenAI' : '阿里云百炼' }}</p>
        <p v-if='!aiReview.recommendations.length'>AI 未选出需要优先处理的建议；这不代表所有检查通过。</p>
        <ol v-else><li v-for='item in aiReview.recommendations' :key='item.id'>
          {{ item.text }}
          <a :href='item.evidence.url' target='_blank' rel='noopener noreferrer'><code>{{ item.evidence.line === null ? '查看提交文件树' : `${item.evidence.path}:${item.evidence.line}` }}</code></a>
          <details v-if='item.relatedEvidence?.length'>
            <summary>同文件同规则，已定位 {{ item.relatedEvidence.length + 1 }} 处</summary>
            <ul><li v-for='(proof, index) in item.relatedEvidence' :key='index'>
              <a :href='proof.url' target='_blank' rel='noopener noreferrer'><code>{{ proof.path }}:{{ proof.line }}</code></a>
            </li></ul>
          </details>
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
