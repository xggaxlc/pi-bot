import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './app/App';
import { applyLocaleToDocument, getActiveLocale } from './lib/i18n';
import { loadMarkdownRuntime } from './lib/markdownRuntime';
import { registerServiceWorker } from './lib/notifications';
// 主题包 token 块单独成文件（`index.css` 已到单文件行数棘轮），先于 `index.css` 引入：
// 预设块靠 `:root[data-theme-preset=…]` 的特异性胜出，与顺序无关，但先加载能让首帧就拿到预设变量。
import './styles/theme-packs.css';
import './styles/swarm-flow.css';
import './index.css';
import './styles/chat-motion.css';

applyLocaleToDocument(getActiveLocale());

// markdown / 高亮按需加载（`lib/markdownRuntime.ts`）：挂载前就开始下，和聊天记录的请求并行，
// 聊天区通常在记录到达时库也已就绪。失败由 `ChatArea` 的加载闸门展示并重试，这里不抛未处理的 rejection。
loadMarkdownRuntime().catch(() => {});
void registerServiceWorker();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
