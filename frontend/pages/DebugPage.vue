<script setup lang='ts'>
import { onMounted, ref } from 'vue';
import type { ApiError, DebugRepository } from '../api/scan-response';

const repositories = ref<DebugRepository[]>([]);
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
          <option v-for='(repository, index) in repositories' :key='index' :value='repository.url'>{{ repository.name }}</option>
        </select>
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
  pre, .empty-response { margin-bottom: 0; padding: .75rem; min-height: 10rem; border: 1px solid var(--pixel-dim); background: #f1f5e8; }
  pre { max-height: 65vh; overflow: auto; white-space: pre-wrap; font-family: var(--pixel-mono); }
  @media (max-width: 42rem) { .panels { grid-template-columns: minmax(0, 1fr); } }
</style>
