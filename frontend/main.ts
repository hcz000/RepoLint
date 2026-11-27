import { createApp } from 'vue';
import FileList from './pages/FileList.vue';
import DebugPage from './pages/DebugPage.vue';
import './pixel.css';

const debug = window.location.pathname === '/__debug';
document.title = debug ? 'RepoLint · 扫描调试' : 'RepoLint · 仓库文件清单';
createApp(debug ? DebugPage : FileList).mount('#app');
