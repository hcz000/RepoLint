<script setup lang='ts'>
import { computed, onMounted, ref } from 'vue';
import type { ApiError, DebugRepository } from '../api/scan-response';

const storageKey = 'repolint.debugRepositories';
const configuredRepositories = ref<DebugRepository[]>([]);
const savedRepositories = ref<DebugRepository[]>([]);
const repositories = computed(() => [...configuredRepositories.value, ...savedRepositories.value.filter(saved =>
  !configuredRepositories.value.some(configured => repositoryKey(configured.url) === repositoryKey(saved.url)))]);
const newName = ref('');
const newUrl = ref('');
const addStatus = ref('');
const url = ref('');
const status = ref('正在加载测试仓库…');
const raw = ref('');
const busy = ref(false);
const formatted = ref(true);
const displayedResponse = computed(() => {
  if (!formatted.value || !raw.value) return raw.value;
  try { return JSON.stringify(JSON.parse(raw.value), null, 2); }
  catch { return raw.value; }
});

function repositoryKey(input: string) {
  const match = /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org|gitee\.com)\/([\w.-]+(?:\/[\w.-]+)+)\/?$/i.exec(input);
  if (!match || input.length > 2048) return null;
  const host = match[1].toLowerCase();
  const parts = match[2].replace(/\.git$/i, '').split('/');
  if (host !== 'gitlab.com' && parts.length !== 2) return null;
  if (parts.some((part, index) => part === '.' || part === '..' ||
    !(host === 'github.com' && index === 1 ? /^[\w.-]+$/ : /^\w[\w.-]*$/).test(part))) return null;
  const path = parts.join('/');
  return `https://${host}/${host === 'github.com' ? path.toLowerCase() : path}`;
}

function addRepository() {
  const name = newName.value.trim();
  const address = newUrl.value.trim();
  const key = repositoryKey(address);
  if (!name || !key) {
    addStatus.value = '请输入名称和受支持平台的 HTTPS 仓库首页链接。';
    return;
  }
  if (repositories.value.some(repository => repositoryKey(repository.url) === key)) {
    addStatus.value = '这个仓库已在列表中。';
    return;
  }
  const next = [...savedRepositories.value, { name, url: address }];
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    addStatus.value = '无法保存，请检查浏览器是否允许此站点存储数据。';
    return;
  }
  savedRepositories.value = next;
  newName.value = '';
  newUrl.value = '';
  addStatus.value = `已添加「${name}」，可在下拉框中选择。`;
}

async function scan() {
  if (!url.value || busy.value) return;
  busy.value = true;
  raw.value = '';
  status.value = '正在扫描…';
  try {
    const response = await fetch('/api/files', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.value, report: true }),
    });
    raw.value = await response.text();
    if (response.ok) status.value = `扫描完成 · HTTP ${response.status}`;
    else {
      let result: ApiError | null;
      try { result = JSON.parse(raw.value); } catch { result = null; }
      status.value = `${result?.error ?? '扫描未完成'} · HTTP ${response.status}`;
    }
  } catch {
    status.value = '未能读取本地扫描接口的响应。';
  } finally {
    busy.value = false;
  }
}

async function loadRepositories() {
  try {
    const response = await fetch('/__debug/repositories');
    const result: DebugRepository[] | ApiError | null = await response.json();
    if (!response.ok) {
      status.value = result && !Array.isArray(result) && result.error ? result.error : '测试仓库列表读取失败。';
      return;
    }
    if (!Array.isArray(result)) {
      status.value = '本地服务返回的测试仓库列表格式无效。';
      return;
    }
    configuredRepositories.value = result;
    status.value = repositories.value.length
      ? '请选择要扫描的测试仓库。'
      : '测试仓库列表为空，可在下方添加。';
  } catch {
    status.value = '未能加载本地测试仓库列表。';
  }
}

onMounted(() => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(saved)) savedRepositories.value = saved.filter(entry =>
      typeof entry?.name === 'string' && entry.name.trim() && typeof entry?.url === 'string' && repositoryKey(entry.url));
  } catch {
    addStatus.value = '未能读取浏览器中保存的测试仓库。';
  }
  void loadRepositories();
});
</script>

<template>
  <main class='pixel-shell'>
    <nav class='pixel-nav' aria-label='页面导航'>
      <span class='pixel-brand'>REPOLINT</span>
      <a href='/'>仓库扫描</a><a href='/__debug' aria-current='page'>扫描调试</a>
    </nav>
    <header class='pixel-panel pixel-hero debug-header'>
      <div>
        <p class='pixel-kicker'>开发工具 / 调试控制台</p>
        <h1>扫描调试</h1>
        <p class='hero-copy'>选择一个公开仓库，检查扫描接口的脱敏响应。</p>
      </div>
      <button id='rescan' type='button' :disabled='busy || !url' @click='scan'>{{ busy ? '扫描中…' : '重新扫描' }}</button>
    </header>
    <div class='panels'>
      <section class='pixel-panel repository-card' aria-labelledby='repositories-title'>
        <div class='card-heading'>
          <h2 id='repositories-title'>测试仓库</h2>
          <span class='tag'>{{ repositories.length }} 个</span>
        </div>
        <label for='repositories'>选择后自动扫描</label>
        <select id='repositories' v-model='url' :disabled='busy || !repositories.length' @change='scan'>
          <option value='' disabled>请选择测试仓库</option>
          <option v-for='repository in repositories' :key='repository.url' :value='repository.url'>{{ repository.name }}</option>
        </select>
        <form class='repository-form' aria-labelledby='add-repository-title' @submit.prevent='addRepository'>
          <h3 id='add-repository-title'>添加测试仓库</h3>
          <label for='repository-name'>显示名称</label>
          <input id='repository-name' v-model.trim='newName' required maxlength='100' placeholder='例如：启动流程测试'>
          <label for='repository-url'>公开仓库 HTTPS 链接</label>
          <input id='repository-url' v-model.trim='newUrl' type='url' required maxlength='2048' placeholder='https://github.com/owner/repo'>
          <button type='submit'>添加到列表</button>
          <small class='muted'>新增项仅保存在当前浏览器。</small>
          <p v-if='addStatus' role='status'>{{ addStatus }}</p>
        </form>
      </section>
      <section class='pixel-panel response-card' aria-labelledby='raw-title' :aria-busy='busy'>
        <div class='response-heading'>
          <div>
            <p class='pixel-kicker'>POST /api/files</p>
            <h2 id='raw-title'>扫描响应</h2>
          </div>
          <span class='tag'>已脱敏</span>
        </div>
        <div class='response-toolbar'>
          <p id='status' role='status'>{{ status }}</p>
          <label v-if='raw' class='format-toggle'><input v-model='formatted' type='checkbox'> 格式化 JSON</label>
        </div>
        <pre v-if='raw' id='raw' tabindex='0' v-text='displayedResponse'></pre>
        <div v-else class='empty-response'>
          <span class='empty-mark' aria-hidden='true'>{ }</span>
          <strong>{{ busy ? '正在等待扫描响应' : '还没有扫描响应' }}</strong>
          <p>{{ busy ? '返回结果后会显示在这里。' : '从测试仓库列表选择一个仓库开始。' }}</p>
        </div>
      </section>
    </div>
  </main>
</template>

<style scoped>
  .debug-header, .card-heading, .response-heading, .response-toolbar { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
  .debug-header, .response-toolbar { flex-wrap: wrap; }
  .hero-copy { margin: .55rem 0 0; }
  h2, h3, p { margin: 0; }
  .pixel-kicker { margin-bottom: .5rem; }
  h2 { font-size: 1.15rem; }
  h3 { font-size: 1rem; }
  .muted { color: var(--pixel-dim); }
  .panels { display: grid; grid-template-columns: minmax(16rem, 20rem) minmax(0, 1fr); gap: 1.25rem; align-items: start; }
  .repository-card label { display: block; font-size: .88rem; font-weight: 650; }
  .card-heading { margin-bottom: .8rem; }
  .tag { flex: none; border: 1px solid var(--pixel-dim); padding: .15rem .45rem; background: #f1f5e8; font: .78rem/1.5 var(--pixel-mono); }
  select, .repository-form input { width: 100%; min-width: 0; }
  select { margin-top: .35rem; }
  .repository-form { display: grid; gap: .5rem; margin-top: 1.25rem; padding-top: 1rem; border-top: 1px dashed #b7c3b1; }
  .repository-form p { color: var(--pixel-dim); font-size: .85rem; }
  .response-toolbar { margin-top: .85rem; padding: .55rem .7rem; border: 1px dashed var(--pixel-dim); background: #f1f5e8; color: var(--pixel-dim); font-size: .85rem; }
  .format-toggle { display: inline-flex; align-items: center; gap: .3rem; }
  .format-toggle input { accent-color: #396d42; }
  pre, .empty-response { box-sizing: border-box; margin: .75rem 0 0; padding: 1rem; background: var(--pixel-paper); color: var(--pixel-ink); }
  pre { max-height: 65vh; overflow: auto; border: 1px solid var(--pixel-dim); white-space: pre-wrap; overflow-wrap: anywhere; font: .82rem/1.65 var(--pixel-mono); }
  .empty-response { min-height: 12rem; display: grid; align-content: center; justify-items: center; gap: .35rem; border: 1px dashed #b7c3b1; text-align: center; }
  .empty-mark { padding: .35rem .65rem; border: 1px solid var(--pixel-dim); background: #f1f5e8; font: 700 1rem var(--pixel-mono); }
  .empty-response p { color: var(--pixel-dim); font-size: .88rem; }
  @media (max-width: 48rem) { .panels { grid-template-columns: minmax(0, 1fr); } }
</style>
