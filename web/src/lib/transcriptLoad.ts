import { t } from './i18n';
import type { LiveStateView, ThreadEntry } from '../types';
import type { CachedTranscriptWindow } from './transcriptCache';
import { transcriptWatermark } from './transcriptSync';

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
export const getTranscriptLoadError = (): string => t('chat.transcript.loadError');

/**
 * 屏幕上已有旧消息时，后台补拉的提示文案（展示在顶栏标题旁）。展示比这个时间更快的同步不闪提示（见 `syncHintVisible`）。
 */
export const TRANSCRIPT_SYNC_HINT = '正在同步新消息…';
export const getTranscriptSyncHint = (): string => t('chat.transcript.syncingHint');

/** 后台补拉失败的短句：顶栏下方全宽细条提示 +「重试」，不把已经画出来的记录换成整屏错误。 */
export const TRANSCRIPT_SYNC_ERROR = '没能同步到最新消息';
export const getTranscriptSyncError = (): string => t('chat.transcript.syncError');

/** 同步提示的展示延迟：只影响「显示不显示」，不影响状态本身（快于 300ms 的同步不该闪一下）。 */
export const TRANSCRIPT_SYNC_HINT_DELAY_MS = 300;

export interface TranscriptState {
  /** 正在拉这个 Bot 的聊天记录（消息区要显示加载态，不能显示空态）。 */
  loading: boolean;
  /** 上一次加载失败的可读文案；非空时消息区显示错误态 + 重试。 */
  error: string | null;
  /** 屏幕上已有旧消息时的后台补拉：不清空、不整屏骨架，只在顶栏标题旁提示。 */
  syncing: boolean;
  /** 后台补拉失败的可读短句（顶栏下方全宽细条里配「重试」）；非空时消息区照旧显示旧消息。 */
  syncError: string | null;
  /**
   * 在飞的补拉数量。用计数而不是「最后一次 start 的 epoch」：A、B 同时在飞时，
   * 先结束的那个把计数减到 1，提示不会被它提前清掉。
   */
  syncInflight: number;
  /** 每次切 Bot / 重试递增；settle 带 generation，切走之后旧请求的 settle 必须被丢掉。 */
  syncGeneration: number;
  /** syncing 从无到有的时刻（ms）。300ms 的展示延迟由 `syncHintVisible` 决定，不用它判断状态。 */
  syncStartedAt: number | null;
}

export const INITIAL_TRANSCRIPT_STATE: TranscriptState = {
  loading: false,
  error: null,
  syncing: false,
  syncError: null,
  syncInflight: 0,
  syncGeneration: 0,
  syncStartedAt: null,
};

export type TranscriptEvent =
  /** 切 Bot（或首次进入某个 Bot）：旧记录已被清空，正在加载新记录。 */
  | { type: 'switch'; generation?: number }
  /** 用户点了「重试」：同样从干净状态开始。 */
  | { type: 'retry'; generation?: number }
  /** 命中内存缓存：旧消息立刻上屏，但这次加载还没结束（所以不是 `success`）。 */
  | { type: 'hydrate'; generation?: number; at?: number }
  /** 屏幕上已有旧消息，后台补拉开始（SSE 重连 / 回到前台 / 连接建立后的 catch-up）。 */
  | { type: 'sync-start'; generation?: number; at?: number }
  /** 一次后台补拉结束：`error` 非空表示这次没同步到，提示条换成失败短句。 */
  | { type: 'sync-settle'; generation?: number; error?: string | null }
  | { type: 'success'; generation?: number }
  | { type: 'failure'; error?: string | null; generation?: number };

function readMessage(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 一次后台补拉开始：只加计数，不动 `loading` / `error`（旧消息还在屏幕上）。 */
function startSync(state: TranscriptState, event: { at?: number }): TranscriptState {
  const inflight = state.syncInflight + 1;
  return {
    ...state,
    syncing: true,
    syncInflight: inflight,
    syncError: null,
    // 已有请求在飞时不重置起点：提示的 300ms 从这一轮同步真正开始的那一刻算，而不是最后一次 start。
    syncStartedAt:
      state.syncInflight > 0 ? state.syncStartedAt : typeof event.at === 'number' ? event.at : null,
  };
}

/**
 * 状态迁移。
 *
 * - `switch` / `retry`：上一个 Bot 的报错、同步提示、在飞计数一起作废，`syncGeneration` 递增；
 * - `hydrate`：旧消息上屏但仍在同步，`loading` 必须落回 false（否则整屏骨架会盖住旧消息）；
 * - `sync-settle`：按计数结算，只有归零才收起提示；
 * - `success` / `failure`：这次加载真正结束（成功只清 `loading` / `error`，同步计数交给 settle）。
 *
 * 带 `generation` 的事件如果已经过期（期间切了 Bot），一律原地不动 —— 旧请求不许写乱新 Bot 的状态。
 */
export function nextTranscriptState(state: TranscriptState, event: TranscriptEvent): TranscriptState {
  const generation = typeof event.generation === 'number' ? event.generation : null;
  const switching = event.type === 'switch' || event.type === 'retry';
  if (!switching && generation !== null && generation !== state.syncGeneration) return state;

  switch (event.type) {
    case 'switch':
    case 'retry':
      return {
        loading: true,
        error: null,
        syncing: false,
        syncError: null,
        syncInflight: 0,
        syncGeneration: generation ?? state.syncGeneration + 1,
        syncStartedAt: null,
      };
    case 'hydrate':
      return { ...startSync(state, event), loading: false, error: null };
    case 'sync-start':
      return startSync(state, event);
    case 'sync-settle': {
      const inflight = Math.max(0, state.syncInflight - 1);
      const syncing = inflight > 0;
      const message = readMessage(event.error);
      return {
        ...state,
        syncing,
        syncInflight: inflight,
        // 成功结算清掉失败短句；失败的短句留在原地，直到下一次同步成功或切 Bot。
        syncError: message || null,
        syncStartedAt: syncing ? state.syncStartedAt : null,
      };
    }
    case 'success':
      return { ...state, loading: false, error: null, syncError: null };
    case 'failure': {
      const message = readMessage(event.error);
      return {
        loading: false,
        error: message || getTranscriptLoadError(),
        syncing: false,
        syncError: null,
        syncInflight: 0,
        syncGeneration: state.syncGeneration,
        syncStartedAt: null,
      };
    }
    default:
      return state;
  }
}

/**
 * 顶栏「正在同步新消息…」该不该出现了。
 *
 * 只负责展示：`syncing` 一为 false 立刻收起（哪怕刚过 299ms）；失败文案不走这个延迟，一有 `syncError`
 * 就直接显示（由组件自己判断）。`startedAt` 缺失时按「已经该显示」处理，避免提示永远不出现。
 */
export function syncHintVisible(
  syncing: boolean,
  startedAt: number | null,
  now: number,
  delayMs: number = TRANSCRIPT_SYNC_HINT_DELAY_MS,
): boolean {
  if (!syncing) return false;
  if (startedAt === null || !Number.isFinite(startedAt)) return true;
  return now - startedAt >= delayMs;
}

/**
 * 切 Bot 那一刻消息区要变成的样子：上一个 Bot 的正文、截断标记、运行指示、会话 id 全部作废。
 *
 * 为什么要有这个函数：这套「先清空」原先是在 `App.tsx` 的 `onStart` 里手写的一串 `setState`。规则埋在
 * 组件里就只能靠手点验证，而且 `onIdle` / `onError` 里也有同样的清空调用，所以「删掉 onStart 那一句」
 * 用文本正则根本抓不到（窗口里还有别的同名调用）。整包字段做成一个纯函数的返回值，调用点只负责 set，
 * 清空逻辑就只有一个定义处，测它等于测那一次切换。
 */
export interface TranscriptSwitchStart {
  /** 新的一次加载开始：loading，且上一个 Bot 的错误不能留在新窗口上。 */
  state: TranscriptState;
  /** 旧 Bot 的消息：一律清空，否则用户看到的是别人家的对话（像串号）。 */
  entries: ThreadEntry[];
  /** 上一个 Bot 的截断标记。 */
  truncated: boolean;
  /** 上一个 Bot 的「往更早翻」游标。 */
  entriesCursor: string | null;
  /** 上一个 Bot 的话题标识。 */
  topicSeq: number | null;
  /** 上一个 Bot 的运行指示（在生成中 / 工具轮次 / 队列）。 */
  live: LiveStateView | null;
  /** 断开上一个 Bot 的 SSE：它的 snapshot/entries 事件不能写进新窗口。 */
  conversationId: string | null;
}

/**
 * 进入加载态要做的事。`state` 入参只是为了把「切换会清掉旧错误」这条说清（迁移本身忽略旧状态），
 * 调用点可以不传 —— 传或不传结果一样。
 */
export function beginTranscriptSwitch(
  state: TranscriptState = INITIAL_TRANSCRIPT_STATE,
  generation?: number,
): TranscriptSwitchStart {
  return {
    state: nextTranscriptState(state, {
      type: 'switch',
      ...(typeof generation === 'number' ? { generation } : {}),
    }),
    entries: [],
    truncated: false,
    entriesCursor: null,
    topicSeq: null,
    live: null,
    conversationId: null,
  };
}

/**
 * 顶栏提示当前该显示什么：`none`（没东西）/ `syncing`（转圈 + 「正在同步新消息…」）/ `failed`（短句 + 重试）。
 *
 * 300ms 只属于 `syncing`：失败文案一出现就显示，不等延迟、也不因为刚开同步不到 300ms 就被藏掉。
 */
export type SyncHintView = { kind: 'none' } | { kind: 'syncing' } | { kind: 'failed' };

export interface SyncHintInput {
  syncing: boolean;
  startedAt: number | null;
  error?: string | null;
  now: number;
  delayMs?: number;
}

export function resolveSyncHint(input: SyncHintInput): SyncHintView {
  if (readMessage(input.error)) return { kind: 'failed' };
  const visible = syncHintVisible(
    input.syncing,
    input.startedAt,
    input.now,
    input.delayMs ?? TRANSCRIPT_SYNC_HINT_DELAY_MS,
  );
  return visible ? { kind: 'syncing' } : { kind: 'none' };
}

/**
 * fast path 作废（会话被清理 / 校验失败 / 404）时的那次重置。
 *
 * 只作废「这次 fast path」：清掉水合出来的窗口、`loading` 回到 true、在飞计数清零，
 * 但 `syncGeneration` 必须保持这一次 load 的值 —— 否则同一次 load 后面回退 list 的 `hydrate` /
 * `onLoaded` / `onSyncSettled` 会被 generation 守卫全部丢掉，`loading` 永远停在 true，
 * 界面卡在整屏「正在加载聊天记录…」直到用户再切一次 Bot。
 */
export function resetStaleTranscriptWindow(generation: number): TranscriptSwitchStart {
  return beginTranscriptSwitch(INITIAL_TRANSCRIPT_STATE, generation);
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

/**
 * 消息区该渲染哪一块：加载态 / 错误态（带文案 + 重试）/ 消息列表。
 *
 * `ChatArea.tsx` 原先在 JSX 里用 `transcriptPane === 'loading' ? … : transcriptPane === 'error' ? …` 三目
 * 决定渲染谁，而测试只能读源码文本 —— 把 loading/error 两个分支改成死代码，正则照样匹配，等于没测。
 * 三目的条件抽成这个函数后，「loading 时渲染什么、error 时渲染什么、有数据时渲染什么」是可直接断言的
 * 返回值；空态不在这里分叉（和原来一样交给 `ChatMessageList`）。
 */
export type TranscriptView = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'chat' };

export interface TranscriptViewInput {
  /** 正在拉这个 Bot 的记录。 */
  loading: boolean;
  /** 上一次失败的可读文案（`undefined` / `null` 都算没有）。 */
  error?: string | null;
  hasEntries: boolean;
  running?: boolean;
}

export function resolveTranscriptView(input: TranscriptViewInput): TranscriptView {
  const pane = resolveTranscriptPane({
    loading: input.loading,
    error: input.error ?? null,
    hasEntries: input.hasEntries,
    running: input.running,
  });
  if (pane === 'loading') return { kind: 'loading' };
  // `pane === 'error'` 说明 `error` 非空；`||` 只是为了给类型一个兜底，不改变结果。
  if (pane === 'error') return { kind: 'error', message: input.error || getTranscriptLoadError() };
  return { kind: 'chat' };
}

export interface TranscriptThreadSummary {
  conversationId: string;
  kind: string;
  archived?: boolean;
}

export interface TranscriptDetail {
  thread?: {
    conversationId?: string;
    botId?: string;
    kind?: string;
    archived?: boolean;
  } | null;
  entries: ThreadEntry[];
  truncated?: boolean;
  delta?: boolean;
  live?: LiveStateView | null;
  entriesCursor?: string | null;
  topicSeq?: number | null;
}

export interface LoadedTranscript {
  conversationId: string;
  entries: ThreadEntry[];
  truncated: boolean;
  delta?: boolean;
  live: LiveStateView | null;
  entriesCursor: string | null;
  topicSeq: number | null;
}

export interface LoadTranscriptDeps {
  botId: string;
  /**
   * 请求序号校验：返回 false 表示这次加载已经过期（期间又切了 Bot 或点了重试）。
   * 每个 `await` 之后都要问一次，过期就安静退出，绝不回填。
   */
  isCurrent: () => boolean;
  /** 已知的活跃 DM 会话 ID（来自 `/api/bootstrap` 或内存缓存），传了可跳过 `listThreads`。 */
  knownConversationId?: string | null;
  /** 同步命中的内存缓存窗口，传了可 0ms 渲染并以 `sinceSeq` 增量拉取。 */
  cachedWindow?: CachedTranscriptWindow | null;
  listThreads: (botId: string) => Promise<TranscriptThreadSummary[] | null | undefined>;
  /** 这个 Bot 还没有 DM 线程时让后端建一个（前端不自己造 id）。 */
  ensureThread: (botId: string) => Promise<{ conversationId: string } | null | undefined>;
  fetchDetail: (
    conversationId: string,
    options?: { sinceSeq?: number },
  ) => Promise<TranscriptDetail | null | undefined>;
  /** 在任何 `await` 之前同步调用：清空旧记录 + 进入 loading。 */
  onStart?: () => void;
  /** 命中本地缓存时先渲染旧窗口，随后网络返回再通过 `onLoaded` 并集对齐。 */
  onHydrateCache?: (cached: CachedTranscriptWindow) => void;
  /**
   * 水合过缓存的那次后台补拉的收口（在 `finally` 里调，中途 return 也跑得到）。
   * `ok: false` 表示这次没同步到：调用方把顶栏提示换成失败短句，已画出的旧记录照旧保留。
   */
  onSyncSettled?: (outcome: { ok: boolean }) => void;
  /** 可选：校验直连 fast path 返回的 detail 是否仍属于目标 Bot 的有效未归档 DM 线程。 */
  validateFastPathDetail?: (detail: TranscriptDetail, botId: string, conversationId: string) => boolean;
  onResolvedConversationId?: (botId: string, conversationId: string) => void;
  onStaleConversationId?: (botId: string, conversationId: string) => void;
  onLoaded: (result: LoadedTranscript) => void;
  /** 这个 Bot 连 DM 线程都还没有：没有内容可显示，但不是错误。 */
  onIdle?: () => void;
  onError: (message: string, cause?: unknown, meta?: { hydratedFromCache?: boolean }) => void;
}

function isNotFoundError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { status?: unknown }).status === 404);
}

/**
 * 聊天记录加载：
 * - 若有 `knownConversationId`（来自 `bootstrap` 或内存缓存），跳过 `listThreads` 直接拉 `fetchDetail`（省 1 轮 RTT）；
 * - 若命中内存 LRU 缓存，先 `onHydrateCache` 秒开，再带 `sinceSeq` 增量同步；
 * - 若直连 404 或校验失效，自愈回退到 `listThreads -> ensureThread -> fetchDetail`。
 */
export async function loadTranscript(deps: LoadTranscriptDeps): Promise<void> {
  const { botId, isCurrent } = deps;
  deps.onStart?.();
  let hydratedCache: CachedTranscriptWindow | null = null;
  // 这次加载是否在旧窗口上做过后台补拉（水合过），以及补拉有没有失败。
  // 只有水合过才需要在 finally 里结算：否则会白减一次在飞计数。
  let syncStarted = false;
  let syncFailed = false;

  const hydrateCache = (cached: CachedTranscriptWindow): void => {
    hydratedCache = cached;
    syncStarted = true;
    deps.onHydrateCache?.(cached);
  };

  try {
    const resolveViaList = async (): Promise<string | null> => {
      const threads = await deps.listThreads(botId);
      if (!isCurrent()) return null;

      // 一个 Bot 只有一个对话：永远是它的 DM 主线程。任务线程（kind: 'task'）是内部执行上下文，
      // 不能拿来当聊天窗口，否则派任务会把用户从主对话挤走。
      const dm = (threads ?? []).find((thread) => thread.kind === 'dm' && !thread.archived);
      let resolved = dm?.conversationId ?? null;

      if (!resolved) {
        const ensured = await deps.ensureThread(botId);
        if (!isCurrent()) return null;
        resolved = ensured?.conversationId ?? null;
      }
      return resolved;
    };

    let conversationId = deps.knownConversationId || null;
    let detail: TranscriptDetail | null | undefined;

    if (conversationId) {
      const knownCid = conversationId;
      if (
        deps.cachedWindow &&
        deps.cachedWindow.botId === botId &&
        deps.cachedWindow.conversationId === knownCid &&
        deps.cachedWindow.entries.length > 0
      ) {
        hydratedCache = deps.cachedWindow;
      }

      if (hydratedCache) {
        hydrateCache(hydratedCache);
      }

      const watermark = hydratedCache ? transcriptWatermark(hydratedCache.entries) : 0;
      try {
        detail = await deps.fetchDetail(
          knownCid,
          watermark > 0 ? { sinceSeq: watermark } : undefined,
        );
        if (!isCurrent()) return;
        const fastPathValid =
          Boolean(detail) &&
          (!deps.validateFastPathDetail || deps.validateFastPathDetail(detail as TranscriptDetail, botId, knownCid));
        if (!fastPathValid) {
          deps.onStaleConversationId?.(botId, knownCid);
          hydratedCache = null;
          conversationId = null;
          detail = undefined;
        }
      } catch (err) {
        if (!isCurrent()) return;
        if (isNotFoundError(err)) {
          deps.onStaleConversationId?.(botId, knownCid);
          hydratedCache = null;
          conversationId = null;
          detail = undefined;
        } else {
          throw err;
        }
      }
    }

    if (!conversationId) {
      conversationId = await resolveViaList();
      if (!isCurrent()) return;

      if (!conversationId) {
        deps.onIdle?.();
        return;
      }

      if (
        !hydratedCache &&
        deps.cachedWindow &&
        deps.cachedWindow.botId === botId &&
        deps.cachedWindow.conversationId === conversationId &&
        deps.cachedWindow.entries.length > 0
      ) {
        hydratedCache = deps.cachedWindow;
        hydrateCache(hydratedCache);
      }

      const watermark = hydratedCache ? transcriptWatermark(hydratedCache.entries) : 0;
      detail = await deps.fetchDetail(
        conversationId,
        watermark > 0 ? { sinceSeq: watermark } : undefined,
      );
      if (!isCurrent()) return;
    }

    // 空响应（解析失败 / 服务端没给出 detail）按失败处理，不再静默当成「没有消息」。
    if (!detail) {
      syncFailed = Boolean(hydratedCache);
      deps.onError(getTranscriptLoadError(), undefined, { hydratedFromCache: Boolean(hydratedCache) });
      return;
    }

    deps.onResolvedConversationId?.(botId, conversationId);
    deps.onLoaded({
      conversationId,
      entries: detail.entries ?? [],
      truncated: Boolean(detail.truncated),
      ...(detail.delta !== undefined ? { delta: Boolean(detail.delta) } : {}),
      live: detail.live ?? null,
      entriesCursor: detail.entriesCursor ?? null,
      topicSeq: detail.topicSeq ?? null,
    });
  } catch (err) {
    if (!isCurrent()) return;
    syncFailed = Boolean(hydratedCache);
    deps.onError(getTranscriptLoadError(), err, { hydratedFromCache: Boolean(hydratedCache) });
  } finally {
    // 结算必须在 finally：过期、中途 return 的路径也要把「同步中」收掉，否则提示会永远挂在屏幕上。
    if (syncStarted) deps.onSyncSettled?.({ ok: !syncFailed });
  }
}
