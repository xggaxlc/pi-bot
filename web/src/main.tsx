import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './app/App';
import { applyLocaleToDocument, getActiveLocale } from './lib/i18n';
import { loadMarkdownRuntime } from './lib/markdownRuntime';
import { registerServiceWorker } from './lib/notifications';
import { ensurePageBackgroundLoaded } from './lib/pageBackground';
// 主题包 token 块单独成文件（`index.css` 已到单文件行数棘轮），先于 `index.css` 引入：
// 预设块靠 `:root[data-theme-preset=…]` 的特异性胜出，与顺序无关，但先加载能让首帧就拿到预设变量。
import './styles/theme-packs.css';
import './index.css';
// 整页背景图：`index.css` 同样受行数棘轮约束，单独成文件；每条规则都以 `[data-page-background='on']`
// 为前提，没图时不影响任何既有外观。
import './styles/page-background.css';

applyLocaleToDocument(getActiveLocale());

// 整页背景图存在 IndexedDB 里，异步读出来才铺；首帧先是纯色是预期行为，不为防闪去动服务端。
void ensurePageBackgroundLoaded();

// markdown / 高亮按需加载（`lib/markdownRuntime.ts`）：挂载前就开始下，和聊天记录的请求并行，
// 聊天区通常在记录到达时库也已就绪。失败由 `ChatArea` 的加载闸门展示并重试，这里不抛未处理的 rejection。
loadMarkdownRuntime().catch(() => {});
void registerServiceWorker();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
