/**
 * 按 Bot 拉取分身 / 跨 Bot 协作列表的并发去重器。
 *
 * 切 Bot 时检查器分区、聊天卡片补全与 SSE 重连同步都会读取同一分页接口；同一份请求在途期间复用同一个
 * HTTP 请求并汇总全部并发调用方的订阅，只要仍存在未取消的调用方就落地一次 store 同步，避免前一个副作用
 * cleanup 导致后续活跃调用方错过同步或永久跳过重试。
 *
 * 去重键是 **资源前缀 + `botId` + 规范化后的 query**，保证不同查询条件与翻页游标互不污染。
 */
import { api } from './api';
import { onAuthRequired } from './auth';
import {
  appendCollaborationPage,
  appendSubagentPage,
  setCollaborationPageError,
  setSubagentPageError,
  syncCollaborationPage,
  syncSubagentPage,
  syncSubagentRuns,
} from '../store/state';
import { WORK_HISTORY_PAGE_SIZE, type BoardTask, type PagedWorkList, type SubagentRun } from '../types';
import { t } from './i18n';

/** 追加到查询串上的条件。`undefined` / `null` 值等于没传。 */
export type SubagentsQuery = Record<string, string | number | boolean | null | undefined>;

export interface FetchSubagentsOptions {
  apiImpl?: <T>(path: string) => Promise<T>;
  onSync?: (botId: string, runs: SubagentRun[], requestStartedAt: number) => void;
  /** 锁屏 / 卸载 / 切走时阻止落地写回，由每个调用方各自传入。 */
  shouldSkipSync?: () => boolean;
  /** 额外查询条件（如 `{ status: 'active' }`）：**同一个 botId 的不同 query 是不同请求**。 */
  query?: SubagentsQuery;
}

export interface FetchPagedWorkOptions<T> {
  apiImpl?: <R>(path: string) => Promise<R>;
  onSync?: (botId: string, page: PagedWorkList<T>, requestStartedAt: number) => void;
  onError?: (botId: string, message: string) => void;
  shouldSkipSync?: () => boolean;
  cursor?: string | null;
  limit?: number;
  /**
   * 命中在途记录时，只有「该记录发起于最近一次 `markSubagentRealtimeReady()` 之后」才复用。
   *
   * SSE `/api/events` 的初始化窗口（`initializing === true`）会丢弃 `subagent` 帧；窗口里发起的
   * 列表请求读到的快照可能早于那些被丢弃的事件。`connected` 后的补拉带上门槛后必须真读一次
   * 窗口结束后的状态（#649），不能搭上这种旧请求。不带该门槛的普通并发请求仍照常去重。
   */
  requirePostInitSnapshot?: boolean;
}

interface InflightSubscriber<Payload> {
  onSync: (botId: string, payload: Payload, requestStartedAt: number) => void;
  onError?: (botId: string, message: string) => void;
  shouldSkipSync?: () => boolean;
}

interface InflightEntry<Payload> {
  epoch: number;
  /** 发起顺序（单调递增）：用于判断它是否早于最近一次 SSE 初始化结束。 */
  seq: number;
  subscribers: InflightSubscriber<Payload>[];
  promise: Promise<Payload | null>;
}

/**
 * 每个去重键「最近一次真正发起」的序号与在途条数（#726）。
 *
 * 失败回写前用它判断这次请求是否已被同键更新的一发取代：只看 `inflightByKey` 不够 ——
 * 新请求成功后会先把自己从在途表里删掉，旧请求这时才迟到失败，在途表里已经查不到「更新者」。
 * 记录因此不能在新请求结束时删掉，只能等该键的在途请求**全部**结束（`activeCount === 0`）再删。
 */
interface KeyRequestState {
  latestSeq: number;
  activeCount: number;
}

const inflightByKey = new Map<string, InflightEntry<any>>();
const requestStateByKey = new Map<string, KeyRequestState>();
let lockEpoch = 0;
let requestSeq = 0;
/** 最近一次 `connected`（服务端初始化窗口结束）时的 `requestSeq`。 */
let postInitSeq = 0;

/**
 * `query` 的规范化形式：丢掉空值、按键排序、键与值各自 `encodeURIComponent`。
 */
export function normalizeSubagentsQuery(query?: SubagentsQuery): string {
  if (!query) return '';
  const pairs: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return pairs.join('&');
}

function inflightKey(scope: string, botId: string, normalizedQuery: string): string {
  return `${scope}\u0000${botId}\u0000${normalizedQuery}`;
}

export function clearSubagentInflightCache(): void {
  lockEpoch += 1;
  inflightByKey.clear();
  requestStateByKey.clear();
}

/**
 * SSE `connected`（服务端初始化窗口结束）时调用：把此刻之前发起的列表请求标记为
 * 「快照可能早于实时流就绪」。之后带 `requirePostInitSnapshot` 的补拉不再复用它们，
 * 而是发起一次真正读窗口结束后状态的请求（#649）。
 *
 * 用单调序号而不是时间戳：同一毫秒内发起 / 结束也不会把旧请求误判成新请求。
 */
export function markSubagentRealtimeReady(): void {
  postInitSeq = requestSeq;
}

// 锁屏 / 退出登录时清空在途池（由本模块注册，`lib/auth` 不反向 import 这里 —— 依赖方向只留「缓存 → auth」）。
onAuthRequired(clearSubagentInflightCache);

async function fetchDeduplicated<Payload>(params: {
  scope: string;
  botId: string;
  basePath: string;
  query?: SubagentsQuery;
  apiImpl?: <R>(path: string) => Promise<R>;
  onSync: (botId: string, payload: Payload, requestStartedAt: number) => void;
  onError?: (botId: string, message: string) => void;
  shouldSkipSync?: () => boolean;
  requirePostInitSnapshot?: boolean;
  /**
   * 失败回写是否无视「同键已有更新的一发」。翻页（`isMore`）必须开启：每个 cursor 是独立资源，
   * 且界面的 `loadingMore` 只由 `onError` 复位——被取代判断丢掉失败会让按钮永久停在 loading。
   * 首屏保持关闭，避免回归 #726（旧请求迟到失败覆盖新请求已清空的错误）。
   */
  surfaceSupersededErrors?: boolean;
  normalizePayload: (raw: unknown) => Payload;
}): Promise<Payload | null> {
  const {
    scope,
    botId,
    basePath,
    query,
    apiImpl,
    onSync,
    onError,
    shouldSkipSync,
    requirePostInitSnapshot,
    surfaceSupersededErrors,
    normalizePayload,
  } = params;
  if (!botId) return null;
  const subscriber: InflightSubscriber<Payload> = {
    onSync,
    onError,
    shouldSkipSync,
  };

  const normalizedQuery = normalizeSubagentsQuery(query);
  const key = inflightKey(scope, botId, normalizedQuery);

  const existing = inflightByKey.get(key) as InflightEntry<Payload> | undefined;
  // 窗口结束后要求新快照的调用方只能复用「屏障之后发起」的在途请求；更早的那一发
  // 可能读的是初始化窗口里的旧状态，必须另发一次真实请求。普通并发调用不受影响。
  const reusable = existing !== undefined && (!requirePostInitSnapshot || existing.seq > postInitSeq);
  if (existing && reusable) {
    existing.subscribers.push(subscriber);
    const result = await existing.promise;
    return result && !subscriber.shouldSkipSync?.() ? result : null;
  }

  const requester = apiImpl ?? api;
  const startedAt = Date.now();
  const entryEpoch = lockEpoch;
  const entry: InflightEntry<Payload> = {
    epoch: entryEpoch,
    seq: (requestSeq += 1),
    subscribers: [subscriber],
    promise: Promise.resolve(null),
  };
  const requestState = requestStateByKey.get(key) ?? { latestSeq: 0, activeCount: 0 };
  requestState.latestSeq = entry.seq;
  requestState.activeCount += 1;
  requestStateByKey.set(key, requestState);
  const sep = basePath.includes('?') ? '&' : '?';
  const path = `${basePath}${normalizedQuery ? `${sep}${normalizedQuery}` : ''}`;

  entry.promise = (async (): Promise<Payload | null> => {
    try {
      const raw = await requester<Payload>(path);
      if (entryEpoch !== lockEpoch) return null;
      const normalized = normalizePayload(raw);
      const activeSubscribers = entry.subscribers.filter((sub) => !sub.shouldSkipSync?.());
      if (activeSubscribers.length === 0) return null;
      activeSubscribers[0]!.onSync(botId, normalized, startedAt);
      return normalized;
    } catch (err) {
      if (entryEpoch !== lockEpoch) return null;
      // 同键已有更新的一发（无论它已成功、已失败还是仍在途）：这次迟到失败不再代表最新状态，
      // 不许把更新请求已经清掉的错误写回去（#726）。最新一发自己失败时 latestSeq 仍是它的 seq，照常报错。
      // 翻页例外（#731）：cursor 是独立资源，且 `loadingMore` 只由 `onError` 复位；把失败吞掉会让用户
      // 无法重试。宁可让这次失败照常回写（同 cursor 的更新一发若已成功，随后的成功追加会再清掉错误）。
      const superseded = (requestStateByKey.get(key)?.latestSeq ?? entry.seq) > entry.seq;
      if (superseded && !surfaceSupersededErrors) return null;
      const activeSubscribers = entry.subscribers.filter((sub) => !sub.shouldSkipSync?.());
      const message = err instanceof Error && err.message ? err.message : t('lib.subagents.loadFailed');
      for (const sub of activeSubscribers) {
        sub.onError?.(botId, message);
      }
      return null;
    } finally {
      requestState.activeCount -= 1;
      if (requestState.activeCount === 0 && requestStateByKey.get(key) === requestState) {
        requestStateByKey.delete(key);
      }
      if (inflightByKey.get(key) === entry) {
        inflightByKey.delete(key);
      }
    }
  })();

  inflightByKey.set(key, entry);
  const result = await entry.promise;
  return result && !subscriber.shouldSkipSync?.() ? result : null;
}

function normalizePagedPayload<T>(raw: unknown): PagedWorkList<T> {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<PagedWorkList<T>>) : {};
  const active = Array.isArray(obj.active) ? obj.active : [];
  const items = Array.isArray(obj.items) ? obj.items : [];
  const nextCursor = typeof obj.nextCursor === 'string' && obj.nextCursor ? obj.nextCursor : null;
  const countsObj = obj.counts && typeof obj.counts === 'object' ? obj.counts : undefined;
  const activeCount = typeof countsObj?.active === 'number' && Number.isFinite(countsObj.active) ? countsObj.active : active.length;
  const archivedCount =
    typeof countsObj?.archived === 'number' && Number.isFinite(countsObj.archived) ? countsObj.archived : items.length;
  const totalCount =
    typeof countsObj?.total === 'number' && Number.isFinite(countsObj.total)
      ? countsObj.total
      : activeCount + archivedCount;
  return {
    active,
    items,
    nextCursor,
    counts: {
      total: totalCount,
      active: activeCount,
      archived: archivedCount,
    },
  };
}

export async function fetchSubagentsForBot(
  botId: string,
  options: FetchSubagentsOptions = {},
): Promise<SubagentRun[] | null> {
  return fetchDeduplicated<SubagentRun[]>({
    scope: 'subagents',
    botId,
    basePath: `/api/subagents?botId=${encodeURIComponent(botId)}`,
    query: options.query,
    apiImpl: options.apiImpl,
    onSync: options.onSync ?? syncSubagentRuns,
    shouldSkipSync: options.shouldSkipSync,
    normalizePayload: (raw) => (Array.isArray(raw) ? (raw as SubagentRun[]) : []),
  });
}

export async function fetchSubagentsPage(
  botId: string,
  options: FetchPagedWorkOptions<SubagentRun> = {},
): Promise<PagedWorkList<SubagentRun> | null> {
  const isMore = Boolean(options.cursor);
  const limit = options.limit ?? WORK_HISTORY_PAGE_SIZE;
  return fetchDeduplicated<PagedWorkList<SubagentRun>>({
    scope: 'subagents-page',
    botId,
    basePath: `/api/subagents?botId=${encodeURIComponent(botId)}`,
    query: {
      paged: 1,
      limit,
      cursor: options.cursor ?? undefined,
    },
    apiImpl: options.apiImpl,
    onSync: options.onSync ?? (isMore ? (id, page) => appendSubagentPage(id, page) : syncSubagentPage),
    onError: options.onError ?? ((id, message) => setSubagentPageError(id, message, isMore)),
    shouldSkipSync: options.shouldSkipSync,
    requirePostInitSnapshot: options.requirePostInitSnapshot,
    surfaceSupersededErrors: isMore,
    normalizePayload: normalizePagedPayload<SubagentRun>,
  });
}

export async function fetchCollaborationsPage(
  botId: string,
  options: FetchPagedWorkOptions<BoardTask> = {},
): Promise<PagedWorkList<BoardTask> | null> {
  const isMore = Boolean(options.cursor);
  const limit = options.limit ?? WORK_HISTORY_PAGE_SIZE;
  return fetchDeduplicated<PagedWorkList<BoardTask>>({
    scope: 'collaborations-page',
    botId,
    basePath: `/api/tasks?botId=${encodeURIComponent(botId)}`,
    query: {
      crossBot: 1,
      paged: 1,
      limit,
      cursor: options.cursor ?? undefined,
    },
    apiImpl: options.apiImpl,
    onSync: options.onSync ?? (isMore ? (id, page) => appendCollaborationPage(id, page) : syncCollaborationPage),
    onError: options.onError ?? ((id, message) => setCollaborationPageError(id, message, isMore)),
    shouldSkipSync: options.shouldSkipSync,
    requirePostInitSnapshot: options.requirePostInitSnapshot,
    surfaceSupersededErrors: isMore,
    normalizePayload: normalizePagedPayload<BoardTask>,
  });
}
