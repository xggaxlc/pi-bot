import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './app/App';
import { applyLocaleToDocument, getActiveLocale } from './lib/i18n';
import { applyThemeToDocument, getStoredTheme } from './lib/theme';
import { startBootSplash } from './app/bootSplash';
import { loadMarkdownRuntime } from './lib/markdownRuntime';
import { registerServiceWorker } from './lib/notifications';
import './styles/swarm-flow.css';
import './index.css';
import './styles/chat-motion.css';
import './styles/bot-avatar.css';

applyLocaleToDocument(getActiveLocale());
// 尽早接管 <html> 上的内联主题变量与主题包 <style>，清理由首屏脚本注入的临时 boot <style>。
applyThemeToDocument(getStoredTheme());
startBootSplash();

// markdown / 高亮按需加载（`lib/markdownRuntime.ts`）：挂载前就开始下，和聊天记录的请求并行，
// 聊天区通常在记录到达时库也已就绪。失败由 `ChatArea` 的加载闸门展示并重试，这里不抛未处理的 rejection。
loadMarkdownRuntime().catch(() => {});
void registerServiceWorker();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
