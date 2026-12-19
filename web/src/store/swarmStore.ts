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

export interface SwarmState {
  byConversation: Record<string, SwarmView[]>;
  details: Record<string, SwarmDetailView>;
  messagesBySwarm: Record<string, SwarmMessageView[]>;
  activeDrawerSwarmId: string | null;
  activeDrawerTab: 'board' | 'members' | 'changes';
  approvals: ApprovalRequest[];
  kickoffOpen: boolean;
}

const initialState: SwarmState = {
  byConversation: {},
  details: {},
  messagesBySwarm: {},
  activeDrawerSwarmId: null,
  activeDrawerTab: 'board',
  approvals: [],
  kickoffOpen: false,
};

let state: SwarmState = initialState;
const listeners = new Set<() => void>();

function setState(updater: (prev: SwarmState) => SwarmState): void {
  const next = updater(state);
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

export function getSwarmState(): SwarmState {
  return state;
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
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

function upsertMember(members: readonly SwarmMemberView[], next: SwarmMemberView): SwarmMemberView[] {
  const idx = members.findIndex((item) => item.name === next.name);
  if (idx === -1) return [...members, next];
  const copy = [...members];
  copy[idx] = next;
  return copy;
}

function upsertMessage(messages: readonly SwarmMessageView[], next: SwarmMessageView): SwarmMessageView[] {
  if (messages.some((item) => item.seq === next.seq)) return [...messages];
  const merged = [...messages, next];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

export function openSwarmKickoff(): void {
  setState((prev) => ({ ...prev, kickoffOpen: true }));
}

export function closeSwarmKickoff(): void {
  setState((prev) => ({ ...prev, kickoffOpen: false }));
}

export function setSwarmApprovals(approvals: ApprovalRequest[]): void {
  setState((prev) => (prev.approvals === approvals ? prev : { ...prev, approvals }));
}

export function setSwarmDrawerTab(tab: 'board' | 'members' | 'changes'): void {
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

export function openSwarmDrawer(swarmId: string, tab: 'board' | 'members' | 'changes' = 'board'): void {
  setState((prev) => ({ ...prev, activeDrawerSwarmId: swarmId, activeDrawerTab: tab }));
  void fetchSwarmDetail(swarmId);
  void fetchSwarmMessages(swarmId);
}

export function closeSwarmDrawer(): void {
  setState((prev) => ({ ...prev, activeDrawerSwarmId: null }));
}

export async function fetchSwarmsForConversation(conversationId: string): Promise<void> {
  if (!conversationId) return;
  try {
    const res = await listSwarms({ conversationId, limit: 20 });
    setState((prev) => ({
      ...prev,
      byConversation: { ...prev.byConversation, [conversationId]: res.swarms },
    }));
  } catch {
    // non-fatal background refresh
  }
}

export async function fetchSwarmDetail(swarmId: string): Promise<SwarmDetailView | undefined> {
  if (!swarmId) return undefined;
  try {
    const detail = await getSwarm(swarmId);
    setState((prev) => {
      const convList = prev.byConversation[detail.coordinatorConversationId] ?? [];
      return {
        ...prev,
        details: { ...prev.details, [swarmId]: detail },
        byConversation: {
          ...prev.byConversation,
          [detail.coordinatorConversationId]: upsertSwarmInList(convList, detail),
        },
      };
    });
    return detail;
  } catch {
    return undefined;
  }
}

export async function fetchSwarmMessages(swarmId: string, afterSeq = 0): Promise<void> {
  if (!swarmId) return;
  try {
    const res = await listSwarmMessages(swarmId, { afterSeq, limit: 200 });
    setState((prev) => {
      const existing = afterSeq > 0 ? (prev.messagesBySwarm[swarmId] ?? []) : [];
      let merged = existing;
      for (const msg of res.messages) {
        merged = upsertMessage(merged, msg);
      }
      return {
        ...prev,
        messagesBySwarm: { ...prev.messagesBySwarm, [swarmId]: merged },
      };
    });
  } catch {
    // non-fatal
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
    if (existingDetail) {
      const nextMembers = payload.member ? upsertMember(existingDetail.members, payload.member) : existingDetail.members;
      nextDetails = {
        ...prev.details,
        [payload.swarmId]: { ...existingDetail, ...payload.swarm, members: nextMembers },
      };
    }
    let nextMessages = prev.messagesBySwarm;
    if (payload.message && prev.messagesBySwarm[payload.swarmId]) {
      nextMessages = {
        ...prev.messagesBySwarm,
        [payload.swarmId]: upsertMessage(prev.messagesBySwarm[payload.swarmId]!, payload.message),
      };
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
