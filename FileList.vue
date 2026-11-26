<script setup>
import { ref } from 'vue';

const url = ref('');
const status = ref('');
const busy = ref(false);
const commit = ref(null);
const files = ref([]);

async function lookup() {
  if (busy.value) return;
  busy.value = true;
  commit.value = null;
  files.value = [];
  status.value = '正在读取仓库文件树…';
  try {
    const response = await fetch('/api/files', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.value }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      status.value = result?.error ?? `本地服务返回 HTTP ${response.status}，没有提供错误说明。`;
      return;
    }
    if (!Array.isArray(result?.files)) {
      status.value = '本地服务返回的文件清单格式无效。';
      return;
    }
    files.value = result.files;
    commit.value = result.commit;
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
    <p>列出公开 GitHub、GitLab.com 或 Bitbucket 仓库默认分支中已提交的文件。只读取 Git 文件树，不运行仓库代码。</p>
    <form id='lookup' @submit.prevent='lookup'>
      <label for='url'>公开仓库 HTTPS 链接</label>
      <div class='controls'>
        <input id='url' v-model='url' type='url' required maxlength='2048' placeholder='https://github.com/owner/repo'>
        <button :disabled='busy'>列出文件</button>
      </div>
    </form>
    <p id='status' role='status'>{{ status }}</p>
    <section v-if='commit' id='results' aria-label='文件清单'>
      <p>提交：<code id='commit'>{{ commit }}</code></p>
      <ol id='files'>
        <li v-for='file in files' :key='file.path'><code>{{ file.path }}</code><template v-if='file.submodule'>（子模块，未展开）</template></li>
      </ol>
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
</style>
