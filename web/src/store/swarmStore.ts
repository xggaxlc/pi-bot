import { useSyncExternalStore } from 'react';
import { getSwarm, listSwarmMessages, listSwarms } from '../lib/api/swarms';
import {
  WORK_HISTORY_PAGE_SIZE,
  type SwarmDetailView,
  type SwarmEventPayload,
  type SwarmListCounts,
  type SwarmMemberView,
  type SwarmMessageView,
  type SwarmStatus,
  type SwarmView,
} from '../types';

const PAGE_LIMIT = 200;

export type SwarmDrawerTab = 'progress' | 'board' | 'members';

export interface SwarmListPagination {
  counts: SwarmListCounts;
  nextCursor: string | null;
  hasMorePagesLoaded: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
}

export function isActiveSwarmStatus(status: SwarmStatus): boolean {
  return status === 'active' || status === 'paused' || status === 'closing';
}

export interface SwarmState {
  byConversation: Record<string, SwarmView[]>;
  paginationByConversation: Record<string, SwarmListPagination>;
  details: Record<string, SwarmDetailView>;
  detailErrors: Record<string, string>;
  messagesBySwarm: Record<string, SwarmMessageView[]>;
  loadedInitialBySwarm: Record<string, boolean>;
  hasOlderBySwarm: Record<string, boolean>;
  loadingOlderBySwarm: Record<string, boolean>;
  messagesErrors: Record<string, string>;
  activeDrawerSwarmId: string | null;
  activeDrawerTab: SwarmDrawerTab;
  coordinatorTranscriptSwarmId: string | null;
  pendingBoardLocate: { swarmId: string; seq: number } | null;
}

const initialState: SwarmState = {
  byConversation: {},
  paginationByConversation: {},
  details: {},
  detailErrors: {},
  messagesBySwarm: {},
  loadedInitialBySwarm: {},
  hasOlderBySwarm: {},
  loadingOlderBySwarm: {},
  messagesErrors: {},
  activeDrawerSwarmId: null,
  activeDrawerTab: 'progress',
  coordinatorTranscriptSwarmId: null,
  pendingBoardLocate: null,
};

let state: SwarmState = initialState;
const listeners = new Set<() => void>();
const convReqSeq = new Map<string, number>();
const convLoadMoreSeq = new Map<string, number>();
const detailReqSeq = new Map<string, number>();
const msgReqSeq = new Map<string, number>();
const pendingPage1Inserts = new Map<string, { seq: number; ids: Set<string> }>();
const pageCursorOldest = new Map<string, Pick<SwarmView, 'createdAt' | 'id'>>();

function recordPendingPage1Insert(convId: string, swarmId: string): void {
  const entry = pendingPage1Inserts.get(convId);
  if (entry) entry.ids.add(swarmId);
}

function nextReq(map: Map<string, number>, key: string): number {
  const seq = (map.get(key) ?? 0) + 1;
  map.set(key, seq);
  return seq;
}

function setState(updater: (prev: SwarmState) => SwarmState): void {
  const next = updater(state);
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

export function getSwarmState(): SwarmState {
  return state;
}

/** Test-only reset helper. */
export function resetSwarmStoreForTest(): void {
  state = initialState;
  convReqSeq.clear();
  convLoadMoreSeq.clear();
  detailReqSeq.clear();
  msgReqSeq.clear();
  pendingPage1Inserts.clear();
  pageCursorOldest.clear();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSwarmSelector<T>(selector: (s: SwarmState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(initialState),
  );
}

function countLoadedSwarms(list: readonly SwarmView[]): SwarmListCounts {
  let active = 0;
  for (const item of list) {
    if (isActiveSwarmStatus(item.status)) active += 1;
  }
  return { total: list.length, active, archived: list.length - active };
}

function compareSwarmDesc(a: Pick<SwarmView, 'createdAt' | 'id'>, b: Pick<SwarmView, 'createdAt' | 'id'>): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function findOldestSwarm(rows: readonly SwarmView[], archivedOnly = false): Pick<SwarmView, 'createdAt' | 'id'> | undefined {
  let oldest: SwarmView | undefined;
  for (const row of rows) {
    if (archivedOnly && isActiveSwarmStatus(row.status)) continue;
    if (!oldest || compareSwarmDesc(row, oldest) > 0) oldest = row;
  }
  return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : undefined;
}

const SUMMARY_EQ_KEYS = [
  'updatedAt', 'status', 'pauseReason', 'title', 'goal', 'workDir', 'boardSeq', 'autoWakeCount', 'botMessageCount',
  'coordinatorStatus', 'coordinatorLastError', 'coordinatorWakeCount', 'coordinatorLastDeliveredSeq',
  'coordinatorWorkConversationId', 'deadlineAt', 'closedAt',
] as const;

function isSameSwarmSummary(a: SwarmView, b: SwarmView): boolean {
  if (a.overview?.updatedAt !== b.overview?.updatedAt) return false;
  for (const k of SUMMARY_EQ_KEYS) if (a[k] !== b[k]) return false;
  const ac = a.memberCounts, bc = b.memberCounts;
  return ac.total === bc.total && ac.working === bc.working && ac.waiting === bc.waiting && ac.stopped === bc.stopped && ac.killed === bc.killed;
}

function upsertSwarmWithPagination(
  prev: SwarmState,
  convId: string,
  next: SwarmView,
): { byConversation: Record<string, SwarmView[]>; paginationByConversation: Record<string, SwarmListPagination>; insertedId?: string } {
  const list = prev.byConversation[convId] ?? [];
  const meta = prev.paginationByConversation[convId];
  const idx = list.findIndex((item) => item.id === next.id);
  if (idx !== -1) {
    const existing = list[idx]!;
    if (existing.updatedAt > next.updatedAt || isSameSwarmSummary(existing, next)) {
      return { byConversation: prev.byConversation, paginationByConversation: prev.paginationByConversation };
    }
    const copy = [...list];
    copy[idx] = next;
    let nextPagination = prev.paginationByConversation;
    if (meta && isActiveSwarmStatus(existing.status) !== isActiveSwarmStatus(next.status)) {
      const nowActive = isActiveSwarmStatus(next.status);
      const active = Math.max(0, meta.counts.active + (nowActive ? 1 : -1));
      const archived = Math.max(0, meta.counts.archived + (nowActive ? -1 : 1));
      nextPagination = {
        ...prev.paginationByConversation,
        [convId]: {
          ...meta,
          counts: { total: Math.max(active + archived, meta.counts.total), active, archived },
        },
      };
    }
    return {
      byConversation: { ...prev.byConversation, [convId]: copy },
      paginationByConversation: nextPagination,
    };
  }

  const nowActive = isActiveSwarmStatus(next.status);
  const boundary =
    meta && meta.nextCursor !== null ? (pageCursorOldest.get(convId) ?? findOldestSwarm(list, true)) : undefined;
  const isBeyondCursor = Boolean(boundary && compareSwarmDesc(next, boundary) > 0);
  if (isBeyondCursor && !nowActive) {
    return { byConversation: prev.byConversation, paginationByConversation: prev.paginationByConversation };
  }

  const nextByConv = { ...prev.byConversation, [convId]: [next, ...list] };
  // 早于游标边界的旧 active 行需插入列表以供 UI 与后续归档状态转移使用，但已被服务端 counts 计入。
  if (!meta || isBeyondCursor) {
    return {
      byConversation: nextByConv,
      paginationByConversation: prev.paginationByConversation,
      ...(meta ? {} : { insertedId: next.id }),
    };
  }
  const active = meta.counts.active + (nowActive ? 1 : 0);
  const archived = meta.counts.archived + (nowActive ? 0 : 1);
  return {
    byConversation: nextByConv,
    paginationByConversation: {
      ...prev.paginationByConversation,
      [convId]: {
        ...meta,
        counts: { total: meta.counts.total + 1, active, archived },
      },
    },
    insertedId: next.id,
  };
}

function mergeSwarmList(
  existing: readonly SwarmView[],
  incoming: readonly SwarmView[],
  append = false,
): {
  merged: SwarmView[];
  activeDelta: number;
  archivedDelta: number;
  incomingActiveDelta: number;
  incomingArchivedDelta: number;
} {
  const byId = new Map(existing.map((item) => [item.id, item]));
  const incomingById = new Map(incoming.map((item) => [item.id, item]));
  let activeDelta = 0;
  let archivedDelta = 0;
  let incomingActiveDelta = 0;
  let incomingArchivedDelta = 0;

  const pickRow = (prev: SwarmView | undefined, item: SwarmView): SwarmView => {
    if (!prev) return item;
    const prevActive = isActiveSwarmStatus(prev.status);
    const itemActive = isActiveSwarmStatus(item.status);
    if (prev.updatedAt > item.updatedAt) {
      if (prevActive !== itemActive) {
        activeDelta += prevActive ? 1 : -1;
        archivedDelta += prevActive ? -1 : 1;
      }
      return prev;
    }
    if (prevActive !== itemActive) {
      incomingActiveDelta += itemActive ? 1 : -1;
      incomingArchivedDelta += itemActive ? -1 : 1;
    }
    return item;
  };

  if (append) {
    const seen = new Set<string>();
    const result = existing.map((prev) => {
      seen.add(prev.id);
      const item = incomingById.get(prev.id);
      return item ? pickRow(prev, item) : prev;
    });
    for (const item of incoming) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        result.push(item);
      }
    }
    return { merged: result, activeDelta, archivedDelta, incomingActiveDelta, incomingArchivedDelta };
  }

  const seen = new Set<string>();
  const result = incoming.map((item) => {
    seen.add(item.id);
    return pickRow(byId.get(item.id), item);
  });
  for (const item of existing) {
    if (!seen.has(item.id)) result.push(item);
  }
  return { merged: result, activeDelta, archivedDelta, incomingActiveDelta, incomingArchivedDelta };
}

function upsertMember(members: readonly SwarmMemberView[], next: SwarmMemberView): SwarmMemberView[] {
  const idx = members.findIndex((item) => item.name === next.name);
  if (idx === -1) return [...members, next];
  if (members[idx]!.updatedAt > next.updatedAt) return members as SwarmMemberView[];
  const copy = [...members];
  copy[idx] = next;
  return copy;
}

function upsertMessage(messages: readonly SwarmMessageView[], next: SwarmMessageView): SwarmMessageView[] {
  if (messages.some((item) => item.seq === next.seq)) return messages as SwarmMessageView[];
  const merged = [...messages, next];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

function mergeMessages(existing: readonly SwarmMessageView[], incoming: readonly SwarmMessageView[]): SwarmMessageView[] {
  if (incoming.length === 0) return existing as SwarmMessageView[];
  const seen = new Set(existing.map((item) => item.seq));
  let added = false;
  const merged = [...existing];
  for (const msg of incoming) {
    if (!seen.has(msg.seq)) {
      seen.add(msg.seq);
      merged.push(msg);
      added = true;
    }
  }
  if (!added) return existing as SwarmMessageView[];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

/**
 * Highest seq that is contiguous from the earliest cached message. SSE frames or a self-post can
 * advance the cached maximum past a missed seq; using that maximum as the incremental cursor would
 * skip the hole forever, so catch-up must resume after the contiguous frontier instead.
 */
function incrementalCursor(messages: readonly SwarmMessageView[]): number {
  if (messages.length === 0) return 0;
  let expected = messages[0]!.seq;
  let cursor = expected - 1;
  for (const msg of messages) {
    if (msg.seq < expected) continue;
    if (msg.seq !== expected) break;
    cursor = msg.seq;
    expected += 1;
  }
  return cursor;
}

export function upsertSwarmMessage(swarmId: string, message: SwarmMessageView): void {
  if (!swarmId || !message) return;
  setState((prev) => {
    const existing = prev.messagesBySwarm[swarmId] ?? [];
    const next = upsertMessage(existing, message);
    if (next === existing) return prev;
    return {
      ...prev,
      messagesBySwarm: { ...prev.messagesBySwarm, [swarmId]: next },
    };
  });
}

export function setSwarmDrawerTab(tab: SwarmDrawerTab): void {
  setState((prev) => (prev.activeDrawerTab === tab ? prev : { ...prev, activeDrawerTab: tab }));
}

export function openSwarmDrawer(swarmId: string, tab: SwarmDrawerTab = 'progress'): void {
  // SwarmDrawer's effect([swarmId]) performs the single initial fetch to avoid duplicate requests.
  const sameOpen = state.activeDrawerSwarmId === swarmId;
  setState((prev) => ({
    ...prev,
    activeDrawerSwarmId: swarmId,
    activeDrawerTab: tab,
    ...(prev.pendingBoardLocate && prev.pendingBoardLocate.swarmId !== swarmId
      ? { pendingBoardLocate: null }
      : {}),
  }));
  if (sameOpen) {
    void fetchSwarmDetail(swarmId);
    void fetchSwarmMessages(swarmId);
  }
}

export function closeSwarmDrawer(): void {
  setState((prev) => ({
    ...prev,
    activeDrawerSwarmId: null,
    coordinatorTranscriptSwarmId: null,
    pendingBoardLocate: null,
  }));
}

export function openCoordinatorTranscript(swarmId: string): void {
  if (!swarmId) return;
  setState((prev) => ({ ...prev, coordinatorTranscriptSwarmId: swarmId }));
  void fetchSwarmDetail(swarmId);
}

export function closeCoordinatorTranscript(): void {
  setState((prev) =>
    prev.coordinatorTranscriptSwarmId === null ? prev : { ...prev, coordinatorTranscriptSwarmId: null },
  );
}

export function openSwarmBoardAtSeq(swarmId: string, seq: number): void {
  if (!swarmId) return;
  const sameOpen = state.activeDrawerSwarmId === swarmId;
  setState((prev) => ({
    ...prev,
    coordinatorTranscriptSwarmId: null,
    activeDrawerSwarmId: swarmId,
    activeDrawerTab: 'board',
    pendingBoardLocate: Number.isFinite(seq) && seq > 0 ? { swarmId, seq } : null,
  }));
  if (sameOpen) {
    void fetchSwarmDetail(swarmId);
    void fetchSwarmMessages(swarmId);
  }
}

export function clearPendingBoardLocate(): void {
  setState((prev) => (prev.pendingBoardLocate === null ? prev : { ...prev, pendingBoardLocate: null }));
}

export function refreshActiveSwarmDrawer(): void {
  const swarmId = state.activeDrawerSwarmId;
  if (!swarmId) return;
  void fetchSwarmDetail(swarmId);
  void fetchSwarmMessages(swarmId);
}

export async function fetchSwarmsForConversation(conversationId: string): Promise<void> {
  if (!conversationId) return;
  const seq = nextReq(convReqSeq, conversationId);
  // 仅登记本轮首页请求在途期间由 SSE / 详情插入的新行，避免把并行 loadMore 载入的旧分页行误当新增。
  pendingPage1Inserts.set(conversationId, { seq, ids: new Set() });
  try {
    const res = await listSwarms({ conversationId, limit: WORK_HISTORY_PAGE_SIZE });
    if (convReqSeq.get(conversationId) !== seq) return;
    const pending = pendingPage1Inserts.get(conversationId);
    const insertedIds = pending?.seq === seq ? pending.ids : undefined;
    setState((prev) => {
      const existing = prev.byConversation[conversationId] ?? [];
      const existingMeta = prev.paginationByConversation[conversationId];
      const { merged, activeDelta: overlapActiveDelta, archivedDelta: overlapArchivedDelta } = mergeSwarmList(
        existing,
        res.swarms,
        false,
      );
      const incomingIds = new Set(res.swarms.map((item) => item.id));
      const page1Oldest = res.nextCursor ? findOldestSwarm(res.swarms) : undefined;
      let activeDelta = overlapActiveDelta;
      let archivedDelta = overlapArchivedDelta;
      let totalDelta = 0;
      if (insertedIds && insertedIds.size > 0) {
        const existingById = new Map(existing.map((item) => [item.id, item]));
        for (const id of insertedIds) {
          if (incomingIds.has(id)) continue;
          const row = existingById.get(id);
          if (!row) continue;
          // 服务端按 (createdAt DESC, id DESC) 分页且 counts 覆盖全量：
          // 首页仍有下一页时，早于首页末尾游标的在途插入行（如首屏未到时点开旧聊天卡片拉取的详情）
          // 只是落在后续页的既有记录，已被 res.counts 计入，不能当作新增再 +1。
          if (page1Oldest && compareSwarmDesc(row, page1Oldest) > 0) continue;
          totalDelta += 1;
          if (isActiveSwarmStatus(row.status)) activeDelta += 1;
          else archivedDelta += 1;
        }
      }
      const keepExtraPages = existingMeta?.hasMorePagesLoaded === true || existingMeta?.loadingMore === true;
      if (!keepExtraPages) {
        if (page1Oldest) pageCursorOldest.set(conversationId, page1Oldest);
        else pageCursorOldest.delete(conversationId);
      }
      // 尚未加载后续页时，早于首页末尾游标的已归档行丢弃（details[id] 仍保留）；
      // 旧 active/paused/closing 行保留以便 UI 可见及后续 SSE 归档转移，游标边界由 pageCursorOldest 独立维护。
      const nextMerged =
        !keepExtraPages && page1Oldest
          ? merged.filter(
              (item) =>
                incomingIds.has(item.id) ||
                isActiveSwarmStatus(item.status) ||
                compareSwarmDesc(item, page1Oldest) <= 0,
            )
          : merged;
      const counts = res.counts
        ? (() => {
            const active = Math.max(0, res.counts.active + activeDelta);
            const archived = Math.max(0, res.counts.archived + archivedDelta);
            return { total: Math.max(active + archived, res.counts.total + totalDelta), active, archived };
          })()
        : countLoadedSwarms(nextMerged);
      const nextCursor = keepExtraPages ? existingMeta!.nextCursor : (res.nextCursor ?? null);
      return {
        ...prev,
        byConversation: {
          ...prev.byConversation,
          [conversationId]: nextMerged,
        },
        paginationByConversation: {
          ...prev.paginationByConversation,
          [conversationId]: {
            counts,
            nextCursor,
            hasMorePagesLoaded: existingMeta?.hasMorePagesLoaded === true,
            loadingMore: existingMeta?.loadingMore === true,
            loadMoreError: existingMeta?.loadMoreError ?? null,
          },
        },
      };
    });
  } catch {
    // non-fatal background refresh
  } finally {
    if (pendingPage1Inserts.get(conversationId)?.seq === seq) {
      pendingPage1Inserts.delete(conversationId);
    }
  }
}

export async function loadMoreSwarmsForConversation(conversationId: string): Promise<void> {
  if (!conversationId) return;
  const meta = state.paginationByConversation[conversationId];
  if (!meta || !meta.nextCursor || meta.loadingMore) return;
  const cursor = meta.nextCursor;
  const seq = nextReq(convLoadMoreSeq, conversationId);
  setState((prev) => {
    const current = prev.paginationByConversation[conversationId];
    if (!current) return prev;
    return {
      ...prev,
      paginationByConversation: {
        ...prev.paginationByConversation,
        [conversationId]: {
          ...current,
          loadingMore: true,
          loadMoreError: null,
        },
      },
    };
  });
  try {
    const res = await listSwarms({ conversationId, cursor, limit: WORK_HISTORY_PAGE_SIZE });
    if (convLoadMoreSeq.get(conversationId) !== seq) return;
    setState((prev) => {
      const existing = prev.byConversation[conversationId] ?? [];
      const existingMeta = prev.paginationByConversation[conversationId];
      const { merged, incomingActiveDelta, incomingArchivedDelta } = mergeSwarmList(
        existing,
        res.swarms,
        true,
      );
      if (res.nextCursor) {
        const oldest = findOldestSwarm(res.swarms);
        if (oldest) pageCursorOldest.set(conversationId, oldest);
      } else {
        pageCursorOldest.delete(conversationId);
      }
      // loadMore 仅追加游标之后的旧归档页，其 res.counts 与本地在途 SSE / 并发首页刷新可能错位（既可能更旧，
      // 也可能已计入不在本页里的新增行）。保留 existingMeta.counts 并仅应用重叠行被更新时的状态转移，
      // 可确保无论是否并发首页刷新或 SSE 到达，都不会重复计数或让计数倒退。
      const counts = existingMeta
        ? (() => {
            const active = Math.max(0, existingMeta.counts.active + incomingActiveDelta);
            const archived = Math.max(0, existingMeta.counts.archived + incomingArchivedDelta);
            return { total: Math.max(active + archived, existingMeta.counts.total), active, archived };
          })()
        : (res.counts ?? countLoadedSwarms(merged));
      return {
        ...prev,
        byConversation: {
          ...prev.byConversation,
          [conversationId]: merged,
        },
        paginationByConversation: {
          ...prev.paginationByConversation,
          [conversationId]: {
            counts,
            nextCursor: res.nextCursor ?? null,
            hasMorePagesLoaded: true,
            loadingMore: false,
            loadMoreError: null,
          },
        },
      };
    });
  } catch (err) {
    if (convLoadMoreSeq.get(conversationId) !== seq) return;
    const msg = err instanceof Error ? err.message : String(err);
    setState((prev) => {
      const current = prev.paginationByConversation[conversationId];
      if (!current) return prev;
      return {
        ...prev,
        paginationByConversation: {
          ...prev.paginationByConversation,
          [conversationId]: {
            ...current,
            loadingMore: false,
            loadMoreError: msg,
          },
        },
      };
    });
  }
}

export async function fetchSwarmDetail(swarmId: string): Promise<SwarmDetailView | undefined> {
  if (!swarmId) return undefined;
  const seq = nextReq(detailReqSeq, swarmId);
  try {
    const detail = await getSwarm(swarmId);
    if (detailReqSeq.get(swarmId) !== seq) return undefined;
    let insertedConvId: string | null = null;
    let insertedId: string | null = null;
    setState((prev) => {
      const existing = prev.details[swarmId];
      const nextDetail = existing && existing.updatedAt > detail.updatedAt ? existing : detail;
      const convId = nextDetail.coordinatorConversationId;
      const { insertedId: nextInsertedId, ...nextConvState } = upsertSwarmWithPagination(prev, convId, nextDetail);
      if (nextInsertedId) {
        insertedConvId = convId;
        insertedId = nextInsertedId;
      }
      const nextErrors = prev.detailErrors[swarmId]
        ? Object.fromEntries(Object.entries(prev.detailErrors).filter(([k]) => k !== swarmId))
        : prev.detailErrors;
      return {
        ...prev,
        details: { ...prev.details, [swarmId]: nextDetail },
        detailErrors: nextErrors,
        ...nextConvState,
      };
    });
    if (insertedConvId && insertedId) recordPendingPage1Insert(insertedConvId, insertedId);
    return detail;
  } catch (err) {
    if (detailReqSeq.get(swarmId) !== seq) return undefined;
    const msg = err instanceof Error ? err.message : String(err);
    setState((prev) => ({
      ...prev,
      detailErrors: { ...prev.detailErrors, [swarmId]: msg },
    }));
    return undefined;
  }
}

export async function fetchSwarmMessages(swarmId: string, afterSeq?: number): Promise<void> {
  if (!swarmId) return;
  const seq = nextReq(msgReqSeq, swarmId);
  const cached = state.messagesBySwarm[swarmId] ?? [];
  const initialTail = afterSeq === undefined && state.loadedInitialBySwarm[swarmId] !== true;
  let cursor = afterSeq !== undefined ? afterSeq : incrementalCursor(cached);

  try {
    if (initialTail) {
      const res = await listSwarmMessages(swarmId, { tail: true, limit: PAGE_LIMIT });
      if (msgReqSeq.get(swarmId) !== seq) return;
      const hasOlder = res.messages.length >= PAGE_LIMIT && (res.messages[0]?.seq ?? 0) > 1;
      setState((prev) => {
        const nextErrors = prev.messagesErrors[swarmId]
          ? Object.fromEntries(Object.entries(prev.messagesErrors).filter(([k]) => k !== swarmId))
          : prev.messagesErrors;
        return {
          ...prev,
          messagesBySwarm: {
            ...prev.messagesBySwarm,
            [swarmId]: mergeMessages(prev.messagesBySwarm[swarmId] ?? [], res.messages),
          },
          loadedInitialBySwarm: {
            ...prev.loadedInitialBySwarm,
            [swarmId]: true,
          },
          hasOlderBySwarm: {
            ...prev.hasOlderBySwarm,
            [swarmId]: prev.hasOlderBySwarm[swarmId] === false ? false : hasOlder,
          },
          messagesErrors: nextErrors,
        };
      });
      return;
    }

    // Incremental catch-up loop (bounded to avoid runaway paging on corrupt responses).
    let collected: SwarmMessageView[] = [];
    for (let page = 0; page < 10; page += 1) {
      const res = await listSwarmMessages(swarmId, { afterSeq: cursor, limit: PAGE_LIMIT });
      if (msgReqSeq.get(swarmId) !== seq) return;
      if (res.messages.length === 0) break;
      collected = collected.length > 0 ? mergeMessages(collected, res.messages) : res.messages;
      const lastSeq = res.messages[res.messages.length - 1]!.seq;
      if (res.messages.length < PAGE_LIMIT || lastSeq <= cursor) break;
      cursor = lastSeq;
    }

    setState((prev) => {
      const nextErrors = prev.messagesErrors[swarmId]
        ? Object.fromEntries(Object.entries(prev.messagesErrors).filter(([k]) => k !== swarmId))
        : prev.messagesErrors;
      return {
        ...prev,
        messagesBySwarm: {
          ...prev.messagesBySwarm,
          [swarmId]: mergeMessages(prev.messagesBySwarm[swarmId] ?? [], collected),
        },
        messagesErrors: nextErrors,
      };
    });
  } catch (err) {
    if (msgReqSeq.get(swarmId) !== seq) return;
    const msg = err instanceof Error ? err.message : String(err);
    setState((prev) => ({
      ...prev,
      messagesErrors: { ...prev.messagesErrors, [swarmId]: msg },
    }));
  }
}

export async function loadOlderSwarmMessages(swarmId: string): Promise<void> {
  if (!swarmId || state.loadingOlderBySwarm[swarmId]) return;
  const cached = state.messagesBySwarm[swarmId] ?? [];
  const minSeq = cached[0]?.seq;
  if (!minSeq || minSeq <= 1) {
    setState((prev) => ({
      ...prev,
      hasOlderBySwarm: { ...prev.hasOlderBySwarm, [swarmId]: false },
    }));
    return;
  }
  setState((prev) => ({
    ...prev,
    loadingOlderBySwarm: { ...prev.loadingOlderBySwarm, [swarmId]: true },
  }));
  try {
    const res = await listSwarmMessages(swarmId, { beforeSeq: minSeq, limit: PAGE_LIMIT });
    const hasOlder = res.messages.length >= PAGE_LIMIT && (res.messages[0]?.seq ?? 0) > 1;
    setState((prev) => ({
      ...prev,
      messagesBySwarm: {
        ...prev.messagesBySwarm,
        [swarmId]: mergeMessages(prev.messagesBySwarm[swarmId] ?? [], res.messages),
      },
      hasOlderBySwarm: { ...prev.hasOlderBySwarm, [swarmId]: hasOlder },
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState((prev) => ({
      ...prev,
      messagesErrors: { ...prev.messagesErrors, [swarmId]: msg },
    }));
  } finally {
    setState((prev) => ({
      ...prev,
      loadingOlderBySwarm: { ...prev.loadingOlderBySwarm, [swarmId]: false },
    }));
  }
}

export function applySwarmEvent(payload: SwarmEventPayload): void {
  if (!payload || !payload.swarm || !payload.swarmId) return;
  let insertedConvId: string | null = null;
  let insertedId: string | null = null;
  setState((prev) => {
    const convId = payload.conversationId || payload.swarm.coordinatorConversationId;
    const { insertedId: nextInsertedId, ...nextConvState } = upsertSwarmWithPagination(prev, convId, payload.swarm);
    if (nextInsertedId) {
      insertedConvId = convId;
      insertedId = nextInsertedId;
    }
    const existingDetail = prev.details[payload.swarmId];
    let nextDetails = prev.details;
    if (existingDetail && existingDetail.updatedAt <= payload.swarm.updatedAt) {
      const nextMembers = payload.member ? upsertMember(existingDetail.members, payload.member) : existingDetail.members;
      const sameSummary = payload.kind === 'member' && isSameSwarmSummary(existingDetail, payload.swarm);
      if (!sameSummary || nextMembers !== existingDetail.members) {
        const merged = sameSummary ? { ...existingDetail, members: nextMembers } : { ...existingDetail, ...payload.swarm, members: nextMembers };
        nextDetails = { ...prev.details, [payload.swarmId]: merged };
      }
    } else if (existingDetail && payload.member) {
      const nextMembers = upsertMember(existingDetail.members, payload.member);
      nextDetails = {
        ...prev.details,
        [payload.swarmId]: { ...existingDetail, members: nextMembers },
      };
    }
    let nextMessages = prev.messagesBySwarm;
    if (payload.message) {
      // 首屏 tail 尚未返回时也要写入（从空数组开始）；随后 tail merge 会按 seq 去重合并。
      const existingMsgs = prev.messagesBySwarm[payload.swarmId] ?? [];
      nextMessages = {
        ...prev.messagesBySwarm,
        [payload.swarmId]: upsertMessage(existingMsgs, payload.message),
      };
    }
    return {
      ...prev,
      ...nextConvState,
      details: nextDetails,
      messagesBySwarm: nextMessages,
    };
  });
  if (insertedConvId && insertedId) recordPendingPage1Insert(insertedConvId, insertedId);
}

export function findSwarmSummary(swarmId: string, conversationId?: string | null): SwarmView | undefined {
  const detail = state.details[swarmId];
  if (detail) return detail;
  if (conversationId) {
    return state.byConversation[conversationId]?.find((item) => item.id === swarmId);
  }
  for (const list of Object.values(state.byConversation)) {
    const hit = list.find((item) => item.id === swarmId);
    if (hit) return hit;
  }
  return undefined;
}
