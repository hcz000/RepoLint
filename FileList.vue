<script setup>
import { computed, ref } from 'vue';

const url = ref('');
const status = ref('');
const busy = ref(false);
const commit = ref(null);
const files = ref([]);
const pageSize = 100;
const page = ref(0);
const pageCount = computed(() => Math.ceil(files.value.length / pageSize));
const visibleFiles = computed(() => files.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const skippedLimit = ref(pageSize);
const report = ref(null);
const severityLabels = { critical: '严重', high: '高', medium: '中', low: '低', info: '提示' };
const coverageLabels = { checked: '已检查', partial: '部分检查', insufficient: '证据不足' };
const skipLabels = { binary: '二进制', submodule: '子模块', symlink: '符号链接', generated: '生成或第三方产物', time: '超时', count: '文件数超限', 'remote-count': '远程读取文件数超限', budget: '总读取量超限', size: '单文件过大', encoding: '编码不支持', integrity: '内容与提交不一致', unavailable: '读取失败', 'long-line': '超长行（仅跳过这些行）' };
Object.assign(skipLabels, { 'remote-time': '远程读取超时', 'remote-budget': '远程读取量超限' });
const skippedSummary = computed(() => {
  const counts = new Map();
  for (const { reason } of report.value?.coverage.skipped ?? []) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].sort((left, right) => right[1] - left[1]).map(([reason, count]) => `${skipLabels[reason] ?? reason} ${count} 项`).join('；');
});

function evidence(id) {
  return report.value.findings.find(item => item.id === id) ?? report.value.limitations.find(item => item.id === id);
}

async function lookup() {
  if (busy.value) return;
  busy.value = true;
  commit.value = null;
  files.value = [];
  page.value = 0;
  skippedLimit.value = pageSize;
  report.value = null;
  status.value = '正在静态扫描仓库…';
  try {
    const response = await fetch('/api/files', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.value, report: true }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      status.value = result?.error ? `${result.error}（HTTP ${response.status}）` : `本地服务返回 HTTP ${response.status}，没有提供错误说明。`;
      return;
    }
    if (!Array.isArray(result?.files)) {
      status.value = '本地服务返回的文件清单格式无效。';
      return;
    }
    files.value = result.files;
    commit.value = result.commit;
    report.value = result.report ?? null;
    status.value = files.value.length ? `共 ${files.value.length} 项。` : '仓库没有已提交的文件。';
  } catch {
    status.value = '无法连接本地服务，请检查服务是否正在运行。';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main>
    <nav aria-label='页面导航'><a href='/__debug'>扫描调试</a></nav>
    <h1>仓库文件清单</h1>
    <p>静态扫描 GitHub、GitLab.com、Bitbucket 或 Gitee 公开仓库默认分支的最新提交，不运行仓库代码。</p>
    <form id='lookup' @submit.prevent='lookup'>
      <label for='url'>公开仓库 HTTPS 链接</label>
      <div class='controls'>
        <input id='url' v-model='url' type='url' required maxlength='2048' placeholder='https://github.com/owner/repo'>
        <button :disabled='busy'>扫描仓库</button>
      </div>
    </form>
    <p id='status' role='status'>{{ status }}</p>
    <section v-if='report' aria-labelledby='score-title'>
      <h2 id='score-title'>接入就绪度：{{ report.score === null ? '覆盖不足，暂不评分' : `${report.score} / ${report.maxScore}` }}</h2>
      <p>规则版本 {{ report.version }}。{{ report.scoring }}</p>
      <p>完整检查 {{ report.coverage.complete }} / {{ report.coverage.total }} 项，部分检查 {{ report.coverage.partial }} 项。</p>
      <p v-if='skippedSummary'>未完整检查原因：{{ skippedSummary }}。</p>
      <details v-if='report.coverage.skipped.length'>
        <summary>查看未完整检查的文件（{{ report.coverage.skipped.length }}）</summary>
        <ul><li v-for='(item, index) in report.coverage.skipped.slice(0, skippedLimit)' :key='index'><code>{{ item.path }}</code>：{{ skipLabels[item.reason] ?? item.reason }}</li></ul>
        <button v-if='skippedLimit < report.coverage.skipped.length' @click='skippedLimit += pageSize'>再显示 {{ pageSize }} 项</button>
      </details>
      <details v-for='category in report.categories' :key='category.id'>
        <summary>
          {{ category.label }}（{{ category.weight }} 分）：{{ coverageLabels[category.coverage.state] }}
          <template v-if='category.score !== null'>{{ category.score }} / {{ category.weight }} <meter :value='category.score' :max='category.weight' :aria-label='category.label'></meter></template>
        </summary>
        <p>完整检查 {{ category.coverage.complete }} / {{ category.coverage.total }} 项，部分检查 {{ category.coverage.partial }} 项。</p>
        <ul v-if='category.deductions.length'>
          <li v-for='deduction in category.deductions' :key='deduction.code'>
            规则扣 {{ deduction.rulePoints }} 分，实际扣 {{ deduction.points }} 分：{{ deduction.reason }}
            <a v-if='evidence(deduction.findingId)' :href='`#risk-${deduction.findingId}`'>查看证据</a>
          </li>
        </ul>
        <p v-else>在已覆盖范围内未触发扣分规则。</p>
      </details>
    </section>
    <section v-if='report' aria-labelledby='risk-title'>
      <h2 id='risk-title'>主要风险</h2>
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
    <section v-if='commit' id='results' aria-label='文件清单'>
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
  :global(:root) { font: 16px system-ui, sans-serif; color: #17233a; background: #f4f7fb; }
  main { max-width: 52rem; margin: 3rem auto; padding: 0 1rem; }
  nav a { color: #244caa; }
  h1 { margin-bottom: .5rem; }
  p { line-height: 1.6; }
  form, section { padding: 1.25rem; background: white; border: 1px solid #dbe3ef; border-radius: .75rem; }
  label { display: block; font-weight: 600; margin-bottom: .5rem; }
  .controls { display: flex; gap: .5rem; flex-wrap: wrap; }
  input, button { font: inherit; padding: .6rem .8rem; border-radius: .4rem; }
  input { flex: 1; min-width: 0; border: 1px solid #78879e; }
  button { color: white; background: #244caa; border: 0; cursor: pointer; }
  button:disabled { opacity: .65; cursor: wait; }
  ol { margin-bottom: 0; padding-left: 2.5rem; }
  li { padding: .2rem 0; }
  code { white-space: pre-wrap; overflow-wrap: anywhere; }
  section { margin-top: 1rem; }
  h2 { margin-top: 0; font-size: 1.15rem; }
  details + details { margin-top: .5rem; }
  summary { cursor: pointer; }
  meter { width: min(12rem, 100%); margin-left: .4rem; vertical-align: middle; }
  li:target { background: #edf4ff; }
  .severity-critical, .severity-high { color: #a12823; }
  .severity-medium { color: #855500; }
</style>
