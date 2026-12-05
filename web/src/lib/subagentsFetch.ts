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
}

interface InflightSubscriber<Payload> {
  onSync: (botId: string, payload: Payload, requestStartedAt: number) => void;
  onError?: (botId: string, message: string) => void;
  shouldSkipSync?: () => boolean;
}

interface InflightEntry<Payload> {
  epoch: number;
  subscribers: InflightSubscriber<Payload>[];
  promise: Promise<Payload | null>;
}

const inflightByKey = new Map<string, InflightEntry<any>>();
let lockEpoch = 0;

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
  normalizePayload: (raw: unknown) => Payload;
}): Promise<Payload | null> {
  const { scope, botId, basePath, query, apiImpl, onSync, onError, shouldSkipSync, normalizePayload } = params;
  if (!botId) return null;
  const subscriber: InflightSubscriber<Payload> = {
    onSync,
    onError,
    shouldSkipSync,
  };

  const normalizedQuery = normalizeSubagentsQuery(query);
  const key = inflightKey(scope, botId, normalizedQuery);

  const existing = inflightByKey.get(key) as InflightEntry<Payload> | undefined;
  if (existing) {
    existing.subscribers.push(subscriber);
    const result = await existing.promise;
    return result && !subscriber.shouldSkipSync?.() ? result : null;
  }

  const requester = apiImpl ?? api;
  const startedAt = Date.now();
  const entryEpoch = lockEpoch;
  const entry: InflightEntry<Payload> = {
    epoch: entryEpoch,
    subscribers: [subscriber],
    promise: Promise.resolve(null),
  };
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
      const activeSubscribers = entry.subscribers.filter((sub) => !sub.shouldSkipSync?.());
      const message = err instanceof Error && err.message ? err.message : '加载失败';
      for (const sub of activeSubscribers) {
        sub.onError?.(botId, message);
      }
      return null;
    } finally {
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
    normalizePayload: normalizePagedPayload<BoardTask>,
  });
}
