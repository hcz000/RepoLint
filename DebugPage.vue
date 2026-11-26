<script setup>
import { onMounted, ref } from 'vue';

const repositories = ref([]);
const url = ref('');
const status = ref('正在加载测试仓库…');
const raw = ref('');
const busy = ref(false);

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
      let result;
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
    const result = await response.json();
    if (!response.ok) {
      status.value = result.error;
      return;
    }
    repositories.value = result;
    status.value = result.length
      ? '请选择要扫描的测试仓库。'
      : '没有配置测试仓库。请添加 debug-repositories.json 后刷新页面。';
  } catch {
    status.value = '未能加载本地测试仓库列表。';
  }
}

onMounted(loadRepositories);
</script>

<template>
  <main>
    <nav aria-label='页面导航'><a href='/'>返回文件清单</a></nav>
    <header>
      <h1>扫描调试</h1>
      <button id='rescan' type='button' :disabled='busy || !url' @click='scan'>重新扫描</button>
    </header>
    <p id='status' role='status'>{{ status }}</p>
    <div class='panels'>
      <section aria-label='测试仓库'>
        <label for='repositories'>测试仓库</label>
        <select id='repositories' v-model='url' :disabled='busy || !repositories.length' @change='scan'>
          <option value='' disabled>请选择测试仓库</option>
          <option v-for='(repository, index) in repositories' :key='index' :value='repository.url'>{{ repository.name }}</option>
        </select>
      </section>
      <section aria-labelledby='raw-title'>
        <h2 id='raw-title'>原始结构化响应（已脱敏）</h2>
        <pre id='raw' tabindex='0' v-text='raw'></pre>
      </section>
    </div>
  </main>
</template>

<style scoped>
  main { max-width: 72rem; margin: 2rem auto; padding: 0 1rem; }
  nav { margin-bottom: .75rem; }
  nav a { color: #244caa; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; }
  h1, h2 { margin: 0; }
  h2, label { font-size: 1rem; font-weight: 600; }
  button, select { font: inherit; padding: .6rem .8rem; border-radius: .4rem; }
  button { color: white; background: #244caa; border: 0; cursor: pointer; }
  button:disabled { opacity: .65; cursor: default; }
  .panels { display: grid; grid-template-columns: minmax(12rem, 1fr) minmax(0, 3fr); gap: 1rem; }
  section { padding: 1rem; background: white; border: 1px solid #dbe3ef; border-radius: .75rem; }
  select { display: block; width: 100%; margin-top: .6rem; }
  pre { margin-bottom: 0; padding: .75rem; min-height: 10rem; max-height: 65vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: #eef2f8; }
  @media (max-width: 42rem) { .panels { grid-template-columns: minmax(0, 1fr); } }
</style>
