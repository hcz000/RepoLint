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
  <main class='debug-shell'>
    <nav class='debug-nav' aria-label='页面导航'>
      <a class='debug-brand' href='/'><span aria-hidden='true'>RL</span>RepoLint</a>
      <a href='/'>仓库扫描</a><a href='/__debug' aria-current='page'>扫描调试</a>
    </nav>
    <header class='debug-header'>
      <div>
        <p class='eyebrow'>开发工具 / 调试控制台</p>
        <h1>扫描调试</h1>
        <p class='muted'>选择一个公开仓库，检查扫描接口的脱敏响应。</p>
      </div>
      <button id='rescan' class='secondary-button' type='button' :disabled='busy || !url' @click='scan'>{{ busy ? '扫描中…' : '重新扫描' }}</button>
    </header>
    <div class='panels'>
      <section class='debug-card repository-card' aria-labelledby='repositories-title'>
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
          <button class='primary-button' type='submit'>添加到列表</button>
          <small class='muted'>新增项仅保存在当前浏览器。</small>
          <p v-if='addStatus' role='status'>{{ addStatus }}</p>
        </form>
      </section>
      <section class='debug-card response-card' aria-labelledby='raw-title' :aria-busy='busy'>
        <div class='response-heading'>
          <div>
            <p class='eyebrow response-endpoint'>POST /api/files</p>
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
  .debug-shell { --ink: #182b24; --muted: #52665b; --line: #dce7df; --accent: #235e47; box-sizing: border-box; min-height: 100vh; padding: 0 max(1rem, calc((100% - 72rem) / 2)) 3rem; background: #f2f6f3; color: var(--ink); }
  .debug-shell :focus-visible { outline: 3px solid #287a59; outline-offset: 3px; }
  .debug-nav, .debug-header, .card-heading, .response-heading, .response-toolbar { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
  .debug-nav { justify-content: flex-start; flex-wrap: wrap; padding: 1rem 0; border-bottom: 1px solid var(--line); }
  .debug-nav a { display: inline-flex; align-items: center; gap: .6rem; padding: .35rem .65rem; border-radius: .55rem; color: var(--ink); text-decoration: none; font-size: .9rem; }
  .debug-nav .debug-brand { margin-right: auto; padding-left: 0; font-size: 1rem; font-weight: 800; }
  .debug-brand span { padding: .35rem .5rem; border-radius: .5rem; background: var(--accent); color: #fff; font: 700 .8rem var(--pixel-mono); }
  .debug-nav a[aria-current], .debug-nav a:hover { background: #dfeee5; }
  .debug-header { flex-wrap: wrap; align-items: flex-end; padding: 2.25rem 0 1.5rem; }
  h1, h2, h3, p { margin: 0; }
  h1 { margin-block: .2rem .4rem; font-size: clamp(1.8rem, 5vw, 2.65rem); line-height: 1.2; letter-spacing: -.025em; }
  h2 { font-size: 1.15rem; }
  h3 { font-size: 1rem; }
  .eyebrow { color: var(--accent); font-size: .8rem; font-weight: 750; }
  .muted { color: var(--muted); }
  .panels { display: grid; grid-template-columns: minmax(16rem, 20rem) minmax(0, 1fr); gap: 1rem; align-items: start; }
  .debug-card { min-width: 0; border: 1px solid var(--line); border-radius: 1rem; background: #fff; box-shadow: 0 6px 18px #182b240a; }
  .repository-card, .response-heading { padding: 1.2rem; }
  .repository-card label { display: block; color: var(--muted); font-size: .85rem; font-weight: 650; }
  .card-heading { margin-bottom: .8rem; }
  .tag { flex: none; border-radius: 1rem; padding: .2rem .65rem; background: #e7f2eb; color: #285640; font-size: .78rem; font-weight: 700; }
  button, select, .repository-form input { box-sizing: border-box; border: 1px solid var(--line); border-radius: .6rem; padding: .6rem .8rem; color: var(--ink); background: #fff; font: inherit; }
  button { min-height: 2.6rem; font-weight: 700; cursor: pointer; }
  button:disabled { color: var(--muted); background: #e8eee9; cursor: not-allowed; }
  .secondary-button:hover:not(:disabled) { background: #e7f2eb; }
  .primary-button { border-color: var(--accent); background: var(--accent); color: #fff; }
  .primary-button:hover { background: #184736; }
  select, .repository-form input { width: 100%; min-width: 0; }
  select { margin-top: .35rem; }
  .repository-form { display: grid; gap: .5rem; margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid var(--line); }
  .repository-form h3 { margin-bottom: .15rem; }
  .repository-form button { margin-top: .2rem; }
  .repository-form p { overflow-wrap: anywhere; color: var(--accent); font-size: .85rem; }
  .response-endpoint { font-family: var(--pixel-mono); }
  .response-toolbar { flex-wrap: wrap; min-height: 1.5rem; padding: .65rem 1.2rem; border-block: 1px solid var(--line); background: #f7faf8; color: var(--muted); font-size: .85rem; }
  .response-toolbar p { overflow-wrap: anywhere; }
  .format-toggle { display: inline-flex; align-items: center; gap: .3rem; }
  .format-toggle input { accent-color: var(--accent); }
  pre, .empty-response { box-sizing: border-box; min-height: 17rem; margin: 0; padding: 1.2rem; border-radius: 0 0 .95rem .95rem; background: #15251f; color: #ddf4e7; }
  pre { max-height: 65vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: .82rem/1.65 var(--pixel-mono); }
  .empty-response { display: grid; align-content: center; justify-items: center; gap: .4rem; text-align: center; }
  .empty-mark { margin-bottom: .35rem; border: 1px solid #4a685b; border-radius: .65rem; padding: .65rem .9rem; color: #b1e1c7; font: 700 1.1rem var(--pixel-mono); }
  .empty-response p { color: #b3cabd; font-size: .88rem; }
  @media (max-width: 48rem) { .panels { grid-template-columns: minmax(0, 1fr); } .debug-header { padding-top: 1.5rem; } }
</style>
