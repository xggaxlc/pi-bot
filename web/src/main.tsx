import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './app/App';
import { applyLocaleToDocument, getActiveLocale } from './lib/i18n';
import { loadMarkdownRuntime } from './lib/markdownRuntime';
import { registerServiceWorker } from './lib/notifications';
import './index.css';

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
