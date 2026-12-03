import type { PagedWorkList, WorkListCounts } from '../types';

export interface PagedWorkItemLike {
  id: string;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkPaginationMeta {
  counts: WorkListCounts;
  nextCursor: string | null;
  hasMorePagesLoaded: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError: string | null;
}

export function isActiveWorkStatus(status: string): boolean {
  return status === 'running' || status === 'queued';
}

export function compareWorkRowsDesc<T extends { createdAt: number; id: string }>(a: T, b: T): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function shallowEqual(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => left[key] === right[key]);
}

function countsEqual(a: WorkListCounts, b: WorkListCounts): boolean {
  return a.total === b.total && a.active === b.active && a.archived === b.archived;
}

export function metaEqual(a: WorkPaginationMeta | undefined, b: WorkPaginationMeta): boolean {
  if (!a) return false;
  return (
    countsEqual(a.counts, b.counts) &&
    a.nextCursor === b.nextCursor &&
    a.hasMorePagesLoaded === b.hasMorePagesLoaded &&
    a.loadingMore === b.loadingMore &&
    a.error === b.error &&
    a.loadMoreError === b.loadMoreError
  );
}

function rowsEqual<T extends object>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false;
  return b.every((item, index) => shallowEqual(item, a[index]!));
}

function isExistingFresher<T extends PagedWorkItemLike>(existing: T, incoming: T): boolean {
  if (existing.updatedAt > incoming.updatedAt) return true;
  if (
    existing.updatedAt === incoming.updatedAt &&
    !isActiveWorkStatus(existing.status) &&
    isActiveWorkStatus(incoming.status)
  ) {
    return true;
  }
  return false;
}

function pickFresher<T extends PagedWorkItemLike>(
  existing: T | undefined,
  incoming: T,
): { row: T; activeDelta: number; archivedDelta: number } {
  if (!existing) {
    return { row: incoming, activeDelta: 0, archivedDelta: 0 };
  }
  if (isExistingFresher(existing, incoming)) {
    const existingActive = isActiveWorkStatus(existing.status);
    const incomingActive = isActiveWorkStatus(incoming.status);
    if (existingActive !== incomingActive) {
      return {
        row: existing,
        activeDelta: existingActive ? 1 : -1,
        archivedDelta: existingActive ? -1 : 1,
      };
    }
    return { row: existing, activeDelta: 0, archivedDelta: 0 };
  }
  return {
    row: shallowEqual(existing, incoming) ? existing : incoming,
    activeDelta: 0,
    archivedDelta: 0,
  };
}

/**
 * 合并分页列表第 1 页响应（active + 前 50 条归档 + 真实统计）：
 * - 保留请求在途期间通过 SSE 到达的更新状态与新行；
 * - 若用户之前已经加载过第 2 页及以后，保留比第 1 页末尾更早的已加载归档行与末尾游标。
 */
export function mergeWorkPage1<T extends PagedWorkItemLike>(
  existing: T[] | undefined,
  existingMeta: WorkPaginationMeta | undefined,
  page: PagedWorkList<T>,
  requestStartedAt = 0,
): { rows: T[]; meta: WorkPaginationMeta } {
  const existingById = new Map<string, T>();
  for (const row of existing ?? []) existingById.set(row.id, row);

  const mergedMap = new Map<string, T>();
  let activeDelta = 0;
  let archivedDelta = 0;
  let totalDelta = 0;

  for (const serverRow of [...page.active, ...page.items]) {
    const picked = pickFresher(existingById.get(serverRow.id), serverRow);
    // 同 id 若在 active 和 items 间被重复列出时只计一次 delta
    if (!mergedMap.has(serverRow.id)) {
      activeDelta += picked.activeDelta;
      archivedDelta += picked.archivedDelta;
    }
    mergedMap.set(serverRow.id, picked.row);
  }

  const page1Floor = page.items.length > 0 ? page.items[page.items.length - 1] : undefined;
  const keepExtraPages = existingMeta?.hasMorePagesLoaded === true;

  for (const row of existing ?? []) {
    if (mergedMap.has(row.id)) continue;
    if (row.updatedAt >= requestStartedAt) {
      mergedMap.set(row.id, row);
      totalDelta += 1;
      if (isActiveWorkStatus(row.status)) {
        activeDelta += 1;
      } else {
        archivedDelta += 1;
      }
      continue;
    }
    if (keepExtraPages && page1Floor && compareWorkRowsDesc(row, page1Floor) > 0) {
      mergedMap.set(row.id, row);
    }
  }

  const sorted = [...mergedMap.values()].sort(compareWorkRowsDesc);
  const rows = rowsEqual(existing, sorted) ? existing! : sorted;

  const active = Math.max(0, page.counts.active + activeDelta);
  const archived = Math.max(0, page.counts.archived + archivedDelta);
  const total = Math.max(active + archived, page.counts.total + totalDelta);
  const nextCursor = keepExtraPages ? existingMeta.nextCursor : page.nextCursor;
  const nextMeta: WorkPaginationMeta = {
    counts: { total, active, archived },
    nextCursor,
    hasMorePagesLoaded: keepExtraPages,
    loadingMore: existingMeta?.loadingMore ?? false,
    error: null,
    loadMoreError: existingMeta?.loadMoreError ?? null,
  };
  return {
    rows,
    meta: metaEqual(existingMeta, nextMeta) ? existingMeta! : nextMeta,
  };
}

/** 追加「加载更多」拿到的更早一页归档行。 */
export function appendWorkPage<T extends PagedWorkItemLike>(
  existing: T[] | undefined,
  existingMeta: WorkPaginationMeta | undefined,
  page: PagedWorkList<T>,
): { rows: T[]; meta: WorkPaginationMeta } {
  const existingById = new Map<string, T>();
  for (const row of existing ?? []) existingById.set(row.id, row);

  const mergedMap = new Map<string, T>(existingById);
  let activeDelta = 0;
  let archivedDelta = 0;

  for (const serverRow of page.items) {
    const picked = pickFresher(existingById.get(serverRow.id), serverRow);
    activeDelta += picked.activeDelta;
    archivedDelta += picked.archivedDelta;
    mergedMap.set(serverRow.id, picked.row);
  }

  const sorted = [...mergedMap.values()].sort(compareWorkRowsDesc);
  const rows = rowsEqual(existing, sorted) ? existing! : sorted;

  const active = Math.max(0, page.counts.active + activeDelta);
  const archived = Math.max(0, page.counts.archived + archivedDelta);
  const total = Math.max(active + archived, page.counts.total);
  const nextMeta: WorkPaginationMeta = {
    counts: { total, active, archived },
    nextCursor: page.nextCursor,
    hasMorePagesLoaded: true,
    loadingMore: false,
    error: existingMeta?.error ?? null,
    loadMoreError: null,
  };
  return {
    rows,
    meta: metaEqual(existingMeta, nextMeta) ? existingMeta! : nextMeta,
  };
}

/**
 * 收到单条 SSE 事件时同步更新列表与真实统计计数：
 * - 已知条目：原位更新，若在活跃/归档之间切换则转移计数；
 * - 未知条目：仅当属于活跃态或时间落在已加载窗口内（或已翻到底）才插入并增计数，避免把尚未翻到的老页记录误当成新增总量。
 */
export function upsertPagedWorkRow<T extends PagedWorkItemLike>(
  existing: T[] | undefined,
  existingMeta: WorkPaginationMeta | undefined,
  next: T,
): { rows: T[]; meta: WorkPaginationMeta | undefined } {
  const current = existing ?? [];
  const index = current.findIndex((row) => row.id === next.id);
  if (index !== -1) {
    const prev = current[index]!;
    if (isExistingFresher(prev, next) || shallowEqual(prev, next)) {
      return { rows: current, meta: existingMeta };
    }
    const copy = current.slice();
    copy[index] = next;
    if (!existingMeta) {
      return { rows: copy, meta: undefined };
    }
    const wasActive = isActiveWorkStatus(prev.status);
    const nowActive = isActiveWorkStatus(next.status);
    if (wasActive === nowActive) {
      return { rows: copy, meta: existingMeta };
    }
    const active = Math.max(0, existingMeta.counts.active + (nowActive ? 1 : -1));
    const archived = Math.max(0, existingMeta.counts.archived + (nowActive ? -1 : 1));
    const nextMeta: WorkPaginationMeta = {
      ...existingMeta,
      counts: {
        total: Math.max(active + archived, existingMeta.counts.total),
        active,
        archived,
      },
    };
    return { rows: copy, meta: nextMeta };
  }

  const nowActive = isActiveWorkStatus(next.status);
  if (existingMeta && !nowActive && existingMeta.nextCursor !== null) {
    let oldestArchived: T | undefined;
    for (const row of current) {
      if (isActiveWorkStatus(row.status)) continue;
      if (!oldestArchived || compareWorkRowsDesc(row, oldestArchived) > 0) {
        oldestArchived = row;
      }
    }
    if (oldestArchived && compareWorkRowsDesc(next, oldestArchived) > 0) {
      return { rows: current, meta: existingMeta };
    }
  }

  const inserted = [next, ...current].sort(compareWorkRowsDesc);
  if (!existingMeta) {
    return { rows: inserted, meta: undefined };
  }
  const active = existingMeta.counts.active + (nowActive ? 1 : 0);
  const archived = existingMeta.counts.archived + (nowActive ? 0 : 1);
  const nextMeta: WorkPaginationMeta = {
    ...existingMeta,
    counts: {
      total: existingMeta.counts.total + 1,
      active,
      archived,
    },
  };
  return { rows: inserted, meta: nextMeta };
}
