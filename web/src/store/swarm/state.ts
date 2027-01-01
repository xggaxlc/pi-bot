import { useSyncExternalStore } from 'react';
import type {
  SwarmDetailView,
  SwarmListCounts,
  SwarmMessageView,
  SwarmView,
} from '../../types';

export type SwarmDrawerTab = 'progress' | 'board' | 'members';

export interface SwarmListPagination {
  counts: SwarmListCounts;
  nextCursor: string | null;
  hasMorePagesLoaded: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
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

export const initialSwarmState: SwarmState = {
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

let state: SwarmState = initialSwarmState;
const listeners = new Set<() => void>();

export const convReqSeq = new Map<string, number>();
export const convLoadMoreSeq = new Map<string, number>();
export const detailReqSeq = new Map<string, number>();
export const msgReqSeq = new Map<string, number>();
export const pendingPage1Inserts = new Map<string, { seq: number; ids: Set<string> }>();
export const pageCursorOldest = new Map<string, Pick<SwarmView, 'createdAt' | 'id'>>();

export function recordPendingPage1Insert(convId: string, swarmId: string): void {
  const entry = pendingPage1Inserts.get(convId);
  if (entry) entry.ids.add(swarmId);
}

export function nextSwarmReq(map: Map<string, number>, key: string): number {
  const seq = (map.get(key) ?? 0) + 1;
  map.set(key, seq);
  return seq;
}

export function setSwarmState(updater: (prev: SwarmState) => SwarmState): void {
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
  state = initialSwarmState;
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
    () => selector(initialSwarmState),
  );
}
