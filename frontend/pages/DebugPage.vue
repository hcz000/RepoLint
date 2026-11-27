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
    <header class='pixel-panel pixel-hero'>
      <div><p class='pixel-kicker'>DEBUG / SCAN CONSOLE</p><h1>扫描调试</h1></div>
      <button id='rescan' type='button' :disabled='busy || !url' @click='scan'>重新扫描</button>
    </header>
    <p id='status' class='pixel-status' role='status'>{{ status }}</p>
    <div class='panels'>
      <section class='pixel-panel' aria-label='测试仓库'>
        <p class='pixel-kicker'>01 / FIXTURES</p>
        <label for='repositories'>测试仓库</label>
        <select id='repositories' v-model='url' :disabled='busy || !repositories.length' @change='scan'>
          <option value='' disabled>请选择测试仓库</option>
          <option v-for='repository in repositories' :key='repository.url' :value='repository.url'>{{ repository.name }}</option>
        </select>
        <form class='repository-form' aria-labelledby='add-repository-title' @submit.prevent='addRepository'>
          <h2 id='add-repository-title'>添加测试仓库</h2>
          <label for='repository-name'>显示名称</label>
          <input id='repository-name' v-model.trim='newName' required maxlength='100'>
          <label for='repository-url'>公开仓库 HTTPS 链接</label>
          <input id='repository-url' v-model.trim='newUrl' type='url' required maxlength='2048' placeholder='https://github.com/owner/repo'>
          <button type='submit'>添加到列表</button>
          <small>仅保存在当前浏览器。</small>
          <p v-if='addStatus' role='status'>{{ addStatus }}</p>
        </form>
      </section>
      <section class='pixel-panel' aria-labelledby='raw-title'>
        <p class='pixel-kicker'>02 / RESPONSE</p>
        <h2 id='raw-title'>原始结构化响应（已脱敏）</h2>
        <pre v-if='raw' id='raw' tabindex='0' v-text='raw'></pre>
        <p v-else class='empty-response'>{{ busy ? '正在等待扫描响应…' : '选择测试仓库后，响应会显示在这里。' }}</p>
      </section>
    </div>
  </main>
</template>

<style scoped>
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; }
  h2 { margin: 0; }
  h2, label { font-size: 1rem; font-weight: 600; }
  .panels { display: grid; grid-template-columns: minmax(12rem, 1fr) minmax(0, 3fr); gap: 1.25rem; align-items: start; }
  select { display: block; width: 100%; margin-top: .6rem; }
  .repository-form { display: grid; gap: .5rem; margin-top: 1.25rem; padding-top: 1rem; border-top: 1px dashed var(--pixel-dim); }
  .repository-form input { width: 100%; min-width: 0; }
  .repository-form p { margin: 0; }
  pre, .empty-response { margin-bottom: 0; padding: .75rem; min-height: 10rem; border: 1px solid var(--pixel-dim); background: #f1f5e8; }
  pre { max-height: 65vh; overflow: auto; white-space: pre-wrap; font-family: var(--pixel-mono); }
  @media (max-width: 42rem) { .panels { grid-template-columns: minmax(0, 1fr); } }
</style>
