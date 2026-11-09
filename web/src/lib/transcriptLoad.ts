import type { LiveStateView, ThreadEntry } from '../types';

/**
 * 切换 Bot 时「拉聊天记录」这件事的状态机 + 流程。
 *
 * 为什么单独拆出来：`App.tsx` 里原先的 `initConversation` 是串行两跳（`/api/threads?botId=` → 必要时
 * `/api/bots/:id/thread` → `/api/threads/:cid`），并且只写成功路径 —— 等待期还挂着上一个 Bot 的记录、
 * 没有 loading、失败被 `.catch(() => null)` 吞掉。规则一旦埋在组件里就只能靠手点来验证，所以把
 * 「先清空、再加载、失败要有错误态、过期响应要丢弃」抽成纯函数 / 可注入依赖的函数，node:test 直接测。
 */

/** 拉不到聊天记录时给用户看的话：不暴露 HTTP 细节，但要说清下一步（检查网络 + 重试）。 */
export const TRANSCRIPT_LOAD_ERROR = '聊天记录加载失败，请检查网络后重试';

export interface TranscriptState {
  /** 正在拉这个 Bot 的聊天记录（消息区要显示加载态，不能显示空态）。 */
  loading: boolean;
  /** 上一次加载失败的可读文案；非空时消息区显示错误态 + 重试。 */
  error: string | null;
}

export const INITIAL_TRANSCRIPT_STATE: TranscriptState = { loading: false, error: null };

export type TranscriptEvent =
  /** 切 Bot（或首次进入某个 Bot）：旧记录已被清空，正在加载新记录。 */
  | { type: 'switch' }
  /** 用户点了「重试」：同样从干净状态开始。 */
  | { type: 'retry' }
  | { type: 'success' }
  | { type: 'failure'; error?: string | null };

/**
 * 状态迁移。`switch` / `retry` 都回到 `{ loading: true, error: null }`：
 * 上一个 Bot 的报错绝不能留在新 Bot 的消息区上。
 */
export function nextTranscriptState(state: TranscriptState, event: TranscriptEvent): TranscriptState {
  switch (event.type) {
    case 'switch':
    case 'retry':
      return { loading: true, error: null };
    case 'success':
      return { loading: false, error: null };
    case 'failure': {
      const message = typeof event.error === 'string' ? event.error.trim() : '';
      return { loading: false, error: message || TRANSCRIPT_LOAD_ERROR };
    }
    default:
      return state;
  }
}

/** 消息区当前该渲染哪一种形态（加载中 ≠ 空，失败 ≠ 空）。 */
export type TranscriptPane = 'loading' | 'error' | 'empty' | 'chat';

export interface TranscriptPaneInput {
  loading: boolean;
  error: string | null;
  hasEntries: boolean;
  /** 后端正在生成回复时没有历史条目也不算空态（现有 `ChatMessageList` 的口径）。 */
  running?: boolean;
}

export function resolveTranscriptPane(input: TranscriptPaneInput): TranscriptPane {
  if (input.loading) return 'loading';
  if (input.error) return 'error';
  if (!input.hasEntries && !input.running) return 'empty';
  return 'chat';
}

export interface TranscriptThreadSummary {
  conversationId: string;
  kind: string;
  archived?: boolean;
}

export interface TranscriptDetail {
  entries: ThreadEntry[];
  truncated?: boolean;
  live?: LiveStateView | null;
}

export interface LoadedTranscript {
  conversationId: string;
  entries: ThreadEntry[];
  truncated: boolean;
  live: LiveStateView | null;
}

export interface LoadTranscriptDeps {
  botId: string;
  /**
   * 请求序号校验：返回 false 表示这次加载已经过期（期间又切了 Bot 或点了重试）。
   * 每个 `await` 之后都要问一次，过期就安静退出，绝不回填。
   */
  isCurrent: () => boolean;
  listThreads: (botId: string) => Promise<TranscriptThreadSummary[] | null | undefined>;
  /** 这个 Bot 还没有 DM 线程时让后端建一个（前端不自己造 id）。 */
  ensureThread: (botId: string) => Promise<{ conversationId: string } | null | undefined>;
  fetchDetail: (conversationId: string) => Promise<TranscriptDetail | null | undefined>;
  /** 在任何 `await` 之前同步调用：清空旧记录 + 进入 loading。 */
  onStart?: () => void;
  onLoaded: (result: LoadedTranscript) => void;
  /** 这个 Bot 连 DM 线程都还没有：没有内容可显示，但不是错误。 */
  onIdle?: () => void;
  onError: (message: string, cause?: unknown) => void;
}

/**
 * 串行两跳拉一次聊天记录。`onStart` 先执行（切换瞬间就清空），任何一跳失败都走 `onError`，
 * 过期请求在回填前被丢弃。
 */
export async function loadTranscript(deps: LoadTranscriptDeps): Promise<void> {
  const { botId, isCurrent } = deps;
  deps.onStart?.();

  try {
    const threads = await deps.listThreads(botId);
    if (!isCurrent()) return;

    // 一个 Bot 只有一个对话：永远是它的 DM 主线程。任务线程（kind: 'task'）是内部执行上下文，
    // 不能拿来当聊天窗口，否则派任务会把用户从主对话挤走。
    const dm = (threads ?? []).find((thread) => thread.kind === 'dm' && !thread.archived);
    let conversationId = dm?.conversationId ?? null;

    if (!conversationId) {
      const ensured = await deps.ensureThread(botId);
      if (!isCurrent()) return;
      conversationId = ensured?.conversationId ?? null;
    }

    if (!conversationId) {
      deps.onIdle?.();
      return;
    }

    const detail = await deps.fetchDetail(conversationId);
    if (!isCurrent()) return;
    // 空响应（解析失败 / 服务端没给出 detail）按失败处理，不再静默当成「没有消息」。
    if (!detail) {
      deps.onError(TRANSCRIPT_LOAD_ERROR);
      return;
    }

    deps.onLoaded({
      conversationId,
      entries: detail.entries ?? [],
      truncated: Boolean(detail.truncated),
      live: detail.live ?? null,
    });
  } catch (err) {
    if (!isCurrent()) return;
    deps.onError(TRANSCRIPT_LOAD_ERROR, err);
  }
}
