import { createApp } from 'vue';
import FileList from './FileList.vue';
import DebugPage from './DebugPage.vue';

const debug = window.location.pathname === '/__debug';
document.title = debug ? 'RepoLint · 扫描调试' : 'RepoLint · 仓库文件清单';
createApp(debug ? DebugPage : FileList).mount('#app');
