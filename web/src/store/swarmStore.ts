import { useSyncExternalStore } from 'react';
import { getSwarm, listSwarmMessages, listSwarms } from '../lib/api/swarms';
import type {
  ApprovalRequest,
  SwarmDetailView,
  SwarmEventPayload,
  SwarmMemberView,
  SwarmMessageView,
  SwarmView,
} from '../types';

const PAGE_LIMIT = 200;

export type SwarmDrawerTab = 'progress' | 'board' | 'members' | 'changes';

export interface SwarmState {
  byConversation: Record<string, SwarmView[]>;
  details: Record<string, SwarmDetailView>;
  detailErrors: Record<string, string>;
  messagesBySwarm: Record<string, SwarmMessageView[]>;
  loadedInitialBySwarm: Record<string, boolean>;
  hasOlderBySwarm: Record<string, boolean>;
  loadingOlderBySwarm: Record<string, boolean>;
  messagesErrors: Record<string, string>;
  activeDrawerSwarmId: string | null;
  activeDrawerTab: SwarmDrawerTab;
  approvals: ApprovalRequest[];
}

const initialState: SwarmState = {
  byConversation: {},
  details: {},
  detailErrors: {},
  messagesBySwarm: {},
  loadedInitialBySwarm: {},
  hasOlderBySwarm: {},
  loadingOlderBySwarm: {},
  messagesErrors: {},
  activeDrawerSwarmId: null,
  activeDrawerTab: 'progress',
  approvals: [],
};

let state: SwarmState = initialState;
const listeners = new Set<() => void>();
const convReqSeq = new Map<string, number>();
const detailReqSeq = new Map<string, number>();
const msgReqSeq = new Map<string, number>();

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
  detailReqSeq.clear();
  msgReqSeq.clear();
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

function upsertSwarmInList(list: readonly SwarmView[], next: SwarmView): SwarmView[] {
  const idx = list.findIndex((item) => item.id === next.id);
  if (idx === -1) return [next, ...list];
  if (list[idx]!.updatedAt > next.updatedAt) return [...list];
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

function mergeSwarmList(existing: readonly SwarmView[], incoming: readonly SwarmView[]): SwarmView[] {
  const byId = new Map(existing.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const result = incoming.map((item) => {
    seen.add(item.id);
    const prev = byId.get(item.id);
    if (prev && prev.updatedAt > item.updatedAt) return prev;
    return item;
  });
  for (const item of existing) {
    if (!seen.has(item.id)) result.push(item);
  }
  return result;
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

export function setSwarmApprovals(approvals: ApprovalRequest[]): void {
  setState((prev) => (prev.approvals === approvals ? prev : { ...prev, approvals }));
}

export function setSwarmDrawerTab(tab: SwarmDrawerTab): void {
  setState((prev) => (prev.activeDrawerTab === tab ? prev : { ...prev, activeDrawerTab: tab }));
}

export function countPendingApprovalsForSwarm(
  detail: SwarmDetailView | undefined,
  approvals: readonly ApprovalRequest[],
): number {
  if (!detail || approvals.length === 0) return 0;
  const convIds = new Set(detail.members.map((m) => m.conversationId));
  let count = 0;
  for (const req of approvals) {
    if (req.status === 'pending' && convIds.has(req.conversationId)) count += 1;
  }
  return count;
}

export function openSwarmDrawer(swarmId: string, tab: SwarmDrawerTab = 'progress'): void {
  // SwarmDrawer's effect([swarmId]) performs the single initial fetch to avoid duplicate requests.
  const sameOpen = state.activeDrawerSwarmId === swarmId;
  setState((prev) => ({ ...prev, activeDrawerSwarmId: swarmId, activeDrawerTab: tab }));
  if (sameOpen) {
    void fetchSwarmDetail(swarmId);
    void fetchSwarmMessages(swarmId);
  }
}

export function closeSwarmDrawer(): void {
  setState((prev) => ({ ...prev, activeDrawerSwarmId: null }));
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
  try {
    const res = await listSwarms({ conversationId, limit: 20 });
    if (convReqSeq.get(conversationId) !== seq) return;
    setState((prev) => ({
      ...prev,
      byConversation: {
        ...prev.byConversation,
        [conversationId]: mergeSwarmList(prev.byConversation[conversationId] ?? [], res.swarms),
      },
    }));
  } catch {
    // non-fatal background refresh
  }
}

export async function fetchSwarmDetail(swarmId: string): Promise<SwarmDetailView | undefined> {
  if (!swarmId) return undefined;
  const seq = nextReq(detailReqSeq, swarmId);
  try {
    const detail = await getSwarm(swarmId);
    if (detailReqSeq.get(swarmId) !== seq) return undefined;
    setState((prev) => {
      const existing = prev.details[swarmId];
      const nextDetail = existing && existing.updatedAt > detail.updatedAt ? existing : detail;
      const convList = prev.byConversation[nextDetail.coordinatorConversationId] ?? [];
      const nextErrors = prev.detailErrors[swarmId]
        ? Object.fromEntries(Object.entries(prev.detailErrors).filter(([k]) => k !== swarmId))
        : prev.detailErrors;
      return {
        ...prev,
        details: { ...prev.details, [swarmId]: nextDetail },
        detailErrors: nextErrors,
        byConversation: {
          ...prev.byConversation,
          [nextDetail.coordinatorConversationId]: upsertSwarmInList(convList, nextDetail),
        },
      };
    });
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
  const maxCachedSeq = cached.length > 0 ? cached[cached.length - 1]!.seq : 0;
  const initialTail = afterSeq === undefined && state.loadedInitialBySwarm[swarmId] !== true;
  let cursor = afterSeq !== undefined ? afterSeq : maxCachedSeq;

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
  setState((prev) => {
    const convId = payload.conversationId || payload.swarm.coordinatorConversationId;
    const convList = prev.byConversation[convId] ?? [];
    const nextByConv = {
      ...prev.byConversation,
      [convId]: upsertSwarmInList(convList, payload.swarm),
    };
    const existingDetail = prev.details[payload.swarmId];
    let nextDetails = prev.details;
    if (existingDetail && existingDetail.updatedAt <= payload.swarm.updatedAt) {
      const nextMembers = payload.member ? upsertMember(existingDetail.members, payload.member) : existingDetail.members;
      nextDetails = {
        ...prev.details,
        [payload.swarmId]: { ...existingDetail, ...payload.swarm, members: nextMembers },
      };
    } else if (existingDetail && payload.member) {
      const nextMembers = upsertMember(existingDetail.members, payload.member);
      nextDetails = {
        ...prev.details,
        [payload.swarmId]: { ...existingDetail, members: nextMembers },
      };
    }
    let nextMessages = prev.messagesBySwarm;
    if (payload.message) {
      const existingMsgs = prev.messagesBySwarm[payload.swarmId];
      if (existingMsgs) {
        nextMessages = {
          ...prev.messagesBySwarm,
          [payload.swarmId]: upsertMessage(existingMsgs, payload.message),
        };
      }
    }
    return {
      ...prev,
      byConversation: nextByConv,
      details: nextDetails,
      messagesBySwarm: nextMessages,
    };
  });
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
