import {
  compareSwarmDesc,
  findOldestSwarm,
  isActiveSwarmStatus,
  isSameSwarmSummary,
  upsertMember,
  upsertMessage,
} from '../swarmStoreHelpers';
import type { SwarmEventPayload, SwarmView } from '../../types';
import { pageCursorOldest, type SwarmListPagination, type SwarmState } from './state';

export function upsertSwarmWithPagination(
  prev: SwarmState,
  convId: string,
  next: SwarmView,
): {
  byConversation: Record<string, SwarmView[]>;
  paginationByConversation: Record<string, SwarmListPagination>;
  insertedId?: string;
} {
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

export function mergeSwarmList(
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

export function reduceSwarmEvent(
  prev: SwarmState,
  payload: SwarmEventPayload,
): { nextState: SwarmState; insertedConvId: string | null; insertedId: string | null } {
  const convId = payload.conversationId || payload.swarm.coordinatorConversationId;
  const { insertedId: nextInsertedId, ...nextConvState } = upsertSwarmWithPagination(prev, convId, payload.swarm);
  const existingDetail = prev.details[payload.swarmId];
  let nextDetails = prev.details;
  if (existingDetail && existingDetail.updatedAt <= payload.swarm.updatedAt) {
    const nextMembers = payload.member ? upsertMember(existingDetail.members, payload.member) : existingDetail.members;
    const sameSummary = payload.kind === 'member' && isSameSwarmSummary(existingDetail, payload.swarm);
    if (!sameSummary || nextMembers !== existingDetail.members) {
      const merged = sameSummary
        ? { ...existingDetail, members: nextMembers }
        : { ...existingDetail, ...payload.swarm, members: nextMembers };
      if (!sameSummary) {
        if (payload.swarm.openDecisionCount === undefined) {
          delete merged.openDecisionCount;
        }
        if (payload.swarm.coordinatorLastActivityAt === undefined) {
          delete merged.coordinatorLastActivityAt;
        }
        if (payload.swarm.coordinatorHasActiveTool === undefined) {
          delete merged.coordinatorHasActiveTool;
        }
      }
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
    nextState: {
      ...prev,
      ...nextConvState,
      details: nextDetails,
      messagesBySwarm: nextMessages,
    },
    insertedConvId: nextInsertedId ? convId : null,
    insertedId: nextInsertedId ?? null,
  };
}
