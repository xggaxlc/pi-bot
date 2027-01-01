import { getSwarm, listSwarmMessages, listSwarms } from '../../lib/api/swarms';
import { updateServerClockOffset } from '../../features/swarm/swarmIdleClock';
import {
  compareSwarmDesc,
  countLoadedSwarms,
  findOldestSwarm,
  incrementalCursor,
  isActiveSwarmStatus,
  isSameMemberCounts,
  mergeMessages,
} from '../swarmStoreHelpers';
import {
  WORK_HISTORY_PAGE_SIZE,
  type SwarmDetailView,
  type SwarmMessageView,
} from '../../types';
import {
  convLoadMoreSeq,
  convReqSeq,
  detailReqSeq,
  getSwarmState,
  msgReqSeq,
  nextSwarmReq,
  pageCursorOldest,
  pendingPage1Inserts,
  recordPendingPage1Insert,
  setSwarmState,
} from './state';
import { mergeSwarmList, upsertSwarmWithPagination } from './reducers';

const PAGE_LIMIT = 200;

export async function fetchSwarmsForConversation(conversationId: string): Promise<void> {
  if (!conversationId) return;
  const seq = nextSwarmReq(convReqSeq, conversationId);
  // 仅登记本轮首页请求在途期间由 SSE / 详情插入的新行，避免把并行 loadMore 载入的旧分页行误当新增。
  pendingPage1Inserts.set(conversationId, { seq, ids: new Set() });
  try {
    const res = await listSwarms({ conversationId, limit: WORK_HISTORY_PAGE_SIZE });
    if (convReqSeq.get(conversationId) !== seq) return;
    const pending = pendingPage1Inserts.get(conversationId);
    const insertedIds = pending?.seq === seq ? pending.ids : undefined;
    let staleDetailIds: string[] = [];
    setSwarmState((prev) => {
      staleDetailIds = [];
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
          // 首页仍有下一页时，早于首页末尾游标的在途插入行只是落在后续页的既有记录，已被 res.counts 计入。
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
      const incomingById = new Map(res.swarms.map((item) => [item.id, item]));
      let nextDetails = prev.details;
      const staleIds = new Set<string>();
      for (const incoming of res.swarms) {
        const existingDetail = prev.details[incoming.id];
        if (!existingDetail) continue;
        const incomingNewer = incoming.updatedAt > existingDetail.updatedAt;
        const statusChangedAtSameTs =
          incoming.updatedAt === existingDetail.updatedAt && existingDetail.status !== incoming.status;
        const memberCountsChangedAtSameTs =
          incoming.updatedAt === existingDetail.updatedAt &&
          !isSameMemberCounts(existingDetail.memberCounts, incoming.memberCounts);
        const becameTerminal =
          isActiveSwarmStatus(existingDetail.status) && !isActiveSwarmStatus(incoming.status);
        if (!incomingNewer && !statusChangedAtSameTs && !memberCountsChangedAtSameTs && !becameTerminal) continue;
        const mergedDetail: SwarmDetailView = { ...existingDetail, ...incoming };
        if (incoming.openDecisionCount === undefined) delete mergedDetail.openDecisionCount;
        if (incoming.totalRejectCount === undefined) delete mergedDetail.totalRejectCount;
        if (!isActiveSwarmStatus(incoming.status) || incoming.coordinatorStatus !== 'working') {
          delete mergedDetail.coordinatorLastActivityAt;
          delete mergedDetail.coordinatorHasActiveTool;
        }
        if (nextDetails === prev.details) nextDetails = { ...prev.details };
        nextDetails[incoming.id] = mergedDetail;
        if (incoming.id !== prev.activeDrawerSwarmId) staleIds.add(incoming.id);
      }
      for (const existingDetail of Object.values(prev.details)) {
        if (
          existingDetail.coordinatorConversationId === conversationId &&
          isActiveSwarmStatus(existingDetail.status) &&
          !incomingById.has(existingDetail.id) &&
          existingDetail.id !== prev.activeDrawerSwarmId
        ) {
          staleIds.add(existingDetail.id);
        }
      }
      staleDetailIds = [...staleIds];
      const nextCursor = keepExtraPages ? existingMeta!.nextCursor : (res.nextCursor ?? null);
      return {
        ...prev,
        details: nextDetails,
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
    for (const id of staleDetailIds) {
      void fetchSwarmDetail(id);
    }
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
  const meta = getSwarmState().paginationByConversation[conversationId];
  if (!meta || !meta.nextCursor || meta.loadingMore) return;
  const cursor = meta.nextCursor;
  const seq = nextSwarmReq(convLoadMoreSeq, conversationId);
  setSwarmState((prev) => {
    const current = prev.paginationByConversation[conversationId];
    if (!current) return prev;
    return {
      ...prev,
      paginationByConversation: {
        ...prev.paginationByConversation,
        [conversationId]: { ...current, loadingMore: true, loadMoreError: null },
      },
    };
  });
  try {
    const res = await listSwarms({ conversationId, cursor, limit: WORK_HISTORY_PAGE_SIZE });
    if (convLoadMoreSeq.get(conversationId) !== seq) return;
    setSwarmState((prev) => {
      const existing = prev.byConversation[conversationId] ?? [];
      const existingMeta = prev.paginationByConversation[conversationId];
      const { merged, incomingActiveDelta, incomingArchivedDelta } = mergeSwarmList(existing, res.swarms, true);
      if (res.nextCursor) {
        const oldest = findOldestSwarm(res.swarms);
        if (oldest) pageCursorOldest.set(conversationId, oldest);
      } else {
        pageCursorOldest.delete(conversationId);
      }
      // 保留 existingMeta.counts 并仅应用重叠行被更新时的状态转移，避免并发刷新重复计数。
      const counts = existingMeta
        ? (() => {
            const active = Math.max(0, existingMeta.counts.active + incomingActiveDelta);
            const archived = Math.max(0, existingMeta.counts.archived + incomingArchivedDelta);
            return { total: Math.max(active + archived, existingMeta.counts.total), active, archived };
          })()
        : (res.counts ?? countLoadedSwarms(merged));
      return {
        ...prev,
        byConversation: { ...prev.byConversation, [conversationId]: merged },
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
    setSwarmState((prev) => {
      const current = prev.paginationByConversation[conversationId];
      if (!current) return prev;
      return {
        ...prev,
        paginationByConversation: {
          ...prev.paginationByConversation,
          [conversationId]: { ...current, loadingMore: false, loadMoreError: msg },
        },
      };
    });
  }
}

export async function fetchSwarmDetail(swarmId: string): Promise<SwarmDetailView | undefined> {
  if (!swarmId) return undefined;
  const seq = nextSwarmReq(detailReqSeq, swarmId);
  try {
    const detail = await getSwarm(swarmId);
    if (detailReqSeq.get(swarmId) !== seq) return undefined;
    updateServerClockOffset(detail.serverNow);
    let insertedConvId: string | null = null;
    let insertedId: string | null = null;
    setSwarmState((prev) => {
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
    setSwarmState((prev) => ({
      ...prev,
      detailErrors: { ...prev.detailErrors, [swarmId]: msg },
    }));
    return undefined;
  }
}

export async function fetchSwarmMessages(swarmId: string, afterSeq?: number): Promise<void> {
  if (!swarmId) return;
  const state = getSwarmState();
  const seq = nextSwarmReq(msgReqSeq, swarmId);
  const cached = state.messagesBySwarm[swarmId] ?? [];
  const initialTail = afterSeq === undefined && state.loadedInitialBySwarm[swarmId] !== true;
  let cursor = afterSeq !== undefined ? afterSeq : incrementalCursor(cached);

  try {
    if (initialTail) {
      const res = await listSwarmMessages(swarmId, { tail: true, limit: PAGE_LIMIT });
      if (msgReqSeq.get(swarmId) !== seq) return;
      const hasOlder = res.messages.length >= PAGE_LIMIT && (res.messages[0]?.seq ?? 0) > 1;
      setSwarmState((prev) => {
        const nextErrors = prev.messagesErrors[swarmId]
          ? Object.fromEntries(Object.entries(prev.messagesErrors).filter(([k]) => k !== swarmId))
          : prev.messagesErrors;
        return {
          ...prev,
          messagesBySwarm: {
            ...prev.messagesBySwarm,
            [swarmId]: mergeMessages(prev.messagesBySwarm[swarmId] ?? [], res.messages),
          },
          loadedInitialBySwarm: { ...prev.loadedInitialBySwarm, [swarmId]: true },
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

    setSwarmState((prev) => {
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
    setSwarmState((prev) => ({
      ...prev,
      messagesErrors: { ...prev.messagesErrors, [swarmId]: msg },
    }));
  }
}

export async function loadOlderSwarmMessages(swarmId: string): Promise<void> {
  const state = getSwarmState();
  if (!swarmId || state.loadingOlderBySwarm[swarmId]) return;
  const cached = state.messagesBySwarm[swarmId] ?? [];
  const minSeq = cached[0]?.seq;
  if (!minSeq || minSeq <= 1) {
    setSwarmState((prev) => ({
      ...prev,
      hasOlderBySwarm: { ...prev.hasOlderBySwarm, [swarmId]: false },
    }));
    return;
  }
  setSwarmState((prev) => ({
    ...prev,
    loadingOlderBySwarm: { ...prev.loadingOlderBySwarm, [swarmId]: true },
  }));
  try {
    const res = await listSwarmMessages(swarmId, { beforeSeq: minSeq, limit: PAGE_LIMIT });
    const hasOlder = res.messages.length >= PAGE_LIMIT && (res.messages[0]?.seq ?? 0) > 1;
    setSwarmState((prev) => ({
      ...prev,
      messagesBySwarm: {
        ...prev.messagesBySwarm,
        [swarmId]: mergeMessages(prev.messagesBySwarm[swarmId] ?? [], res.messages),
      },
      hasOlderBySwarm: { ...prev.hasOlderBySwarm, [swarmId]: hasOlder },
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setSwarmState((prev) => ({
      ...prev,
      messagesErrors: { ...prev.messagesErrors, [swarmId]: msg },
    }));
  } finally {
    setSwarmState((prev) => ({
      ...prev,
      loadingOlderBySwarm: { ...prev.loadingOlderBySwarm, [swarmId]: false },
    }));
  }
}
