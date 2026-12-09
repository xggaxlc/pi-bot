import { t } from './i18n';
/**
 * markdown / 代码高亮的按需加载（首屏瘦身）。
 *
 * `react-markdown` + `remark-gfm` + `react-syntax-highlighter` 合计约 80 KiB gzip，原来在入口的静态 import
 * 闭包里（`vendor-markdown` / `vendor-highlight`），打开页面就得下载并解析。现在它们只在
 * `features/chat/markdownRuntimeImpl.ts` 里被 import，那个模块只经这里**动态 import**。
 *
 * ## 纪律：只拆库，不换渲染方式
 *
 * 严禁「先把正文当纯文本画出来，库到了再换成 markdown」：两次的高度不一样，替换那一下内容会猛跳，
 * 聊天区的滚动跟随（`ChatArea` 只在 entries / 流式内容变化时贴底）不会因为高度变化重新贴底，用户就被留在半路。
 * 所以：
 *
 * 1. **启动即预取**：`main.tsx` 在挂载应用前就调 `loadMarkdownRuntime()`，与聊天记录的请求并行下载；
 * 2. **聊天区整体等**：`ChatArea` 把「库还没到」当成加载态的一部分 —— 继续显示已有的加载骨架
 *    （`TranscriptLoadingState`），库与记录都到了才**一次性**挂载列表，此后高度只由内容决定；
 * 3. **组件层不降级**：`MessageRenderer` 拿不到库时按 `React.lazy` 的语义挂起（throw promise），交给外层
 *    `<Suspense>` 的占位，绝不渲染纯文本版本。
 *
 * 模块级单例：一个页面只加载一次；加载失败时下次调用会重新发起（例如升级后旧 hash 的 chunk 404）。
 */
import { useEffect, useState } from 'react';
import type React from 'react';

/** 渲染一条 markdown 消息需要的全部重库（由 `markdownRuntimeImpl.ts` 提供实例）。 */
export interface MarkdownRuntime {
  ReactMarkdown: React.ComponentType<any>;
  remarkPlugins: any[];
  SyntaxHighlighter: React.ComponentType<any>;
  codeStyle: Record<string, React.CSSProperties>;
  resolveCodeLanguage: (requested: string | null | undefined) => string | null;
}

/** 库加载失败时聊天区错误态的说明（多半是刚升级过、旧页面引用的 chunk 已经不在了）。 */
export const MARKDOWN_RUNTIME_LOAD_ERROR = '消息显示组件没能加载出来（可能刚升级过），请重试；仍不行就刷新页面。';
export const getMarkdownRuntimeLoadError = (): string => t('chat.transcript.markdownError');

export type MarkdownRuntimeState =
  | { status: 'loading' }
  | { status: 'ready'; runtime: MarkdownRuntime }
  | { status: 'error'; error: unknown };

let loaded: MarkdownRuntime | null = null;
let pending: Promise<MarkdownRuntime> | null = null;
let lastError: unknown = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

/** 开始（或复用）加载；已加载时返回同一个已完成的 promise。 */
export function loadMarkdownRuntime(): Promise<MarkdownRuntime> {
  if (loaded) return Promise.resolve(loaded);
  if (!pending) {
    lastError = null;
    pending = import('../features/chat/markdownRuntimeImpl').then(
      (mod) => {
        loaded = mod.markdownRuntime;
        notify();
        return loaded;
      },
      (error: unknown) => {
        pending = null;
        lastError = error;
        notify();
        throw error;
      },
    );
  }
  return pending;
}

/** 当前状态（同步）：给 `ChatArea` 的加载闸门与测试用。 */
export function getMarkdownRuntimeState(): MarkdownRuntimeState {
  if (loaded) return { status: 'ready', runtime: loaded };
  if (lastError !== null && !pending) return { status: 'error', error: lastError };
  return { status: 'loading' };
}

/**
 * 渲染期取库，`React.lazy` 同款语义：已加载直接返回；加载中 throw promise（交给最近的 `<Suspense>`）；
 * 加载失败 throw 错误。**没有**「先返回 null 让调用方画纯文本」这条路。
 */
export function readMarkdownRuntime(): MarkdownRuntime {
  if (loaded) return loaded;
  if (lastError !== null && !pending) {
    const error = lastError;
    // 下一次渲染重新发起，而不是永远卡在这次失败上。
    lastError = null;
    throw error;
  }
  throw loadMarkdownRuntime();
}

/** 订阅加载状态（挂载时顺手发起加载）。`retry()` 在失败后重新加载。 */
export function useMarkdownRuntimeState(): MarkdownRuntimeState & { retry: () => void } {
  const [state, setState] = useState<MarkdownRuntimeState>(getMarkdownRuntimeState);
  useEffect(() => {
    const listener = () => setState(getMarkdownRuntimeState());
    listeners.add(listener);
    // 挂载与订阅之间可能已经加载完了。
    listener();
    if (!loaded && !pending && lastError === null) loadMarkdownRuntime().catch(() => {});
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return {
    ...state,
    retry: () => {
      loadMarkdownRuntime().catch(() => {});
      setState(getMarkdownRuntimeState());
    },
  };
}
