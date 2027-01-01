import { updateServerClockOffset } from '../features/swarm/swarmIdleClock';
import { pickFresherSwarmView, upsertMessage } from './swarmStoreHelpers';
import type { SwarmEventPayload, SwarmMessageView, SwarmView } from '../types';
import {
  getSwarmState,
  recordPendingPage1Insert,
  resetSwarmStoreForTest,
  setSwarmState,
  useSwarmSelector,
  type SwarmDrawerTab,
  type SwarmListPagination,
  type SwarmState,
} from './swarm/state';
import { reduceSwarmEvent } from './swarm/reducers';
import {
  fetchSwarmDetail,
  fetchSwarmMessages,
  fetchSwarmsForConversation,
  loadMoreSwarmsForConversation,
  loadOlderSwarmMessages,
} from './swarm/hydration';

export { isActiveSwarmStatus } from './swarmStoreHelpers';
export {
  getSwarmState,
  resetSwarmStoreForTest,
  useSwarmSelector,
  type SwarmDrawerTab,
  type SwarmListPagination,
  type SwarmState,
};
export {
  fetchSwarmDetail,
  fetchSwarmMessages,
  fetchSwarmsForConversation,
  loadMoreSwarmsForConversation,
  loadOlderSwarmMessages,
};

export function upsertSwarmMessage(swarmId: string, message: SwarmMessageView): void {
  if (!swarmId || !message) return;
  setSwarmState((prev) => {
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
  setSwarmState((prev) => (prev.activeDrawerTab === tab ? prev : { ...prev, activeDrawerTab: tab }));
}

export function openSwarmDrawer(swarmId: string, tab: SwarmDrawerTab = 'progress'): void {
  // SwarmDrawer's effect([swarmId]) performs the single initial fetch to avoid duplicate requests.
  const sameOpen = getSwarmState().activeDrawerSwarmId === swarmId;
  setSwarmState((prev) => ({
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
  setSwarmState((prev) => ({
    ...prev,
    activeDrawerSwarmId: null,
    coordinatorTranscriptSwarmId: null,
    pendingBoardLocate: null,
  }));
}

export function openCoordinatorTranscript(swarmId: string): void {
  if (!swarmId) return;
  setSwarmState((prev) => ({ ...prev, coordinatorTranscriptSwarmId: swarmId }));
  void fetchSwarmDetail(swarmId);
}

export function closeCoordinatorTranscript(): void {
  setSwarmState((prev) =>
    prev.coordinatorTranscriptSwarmId === null ? prev : { ...prev, coordinatorTranscriptSwarmId: null },
  );
}

export function openSwarmBoardAtSeq(swarmId: string, seq: number): void {
  if (!swarmId) return;
  const sameOpen = getSwarmState().activeDrawerSwarmId === swarmId;
  setSwarmState((prev) => ({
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
  setSwarmState((prev) => (prev.pendingBoardLocate === null ? prev : { ...prev, pendingBoardLocate: null }));
}

export function refreshActiveSwarmDrawer(): void {
  const swarmId = getSwarmState().activeDrawerSwarmId;
  if (!swarmId) return;
  void fetchSwarmDetail(swarmId);
  void fetchSwarmMessages(swarmId);
}

export function applySwarmEvent(payload: SwarmEventPayload): void {
  if (!payload || !payload.swarm || !payload.swarmId) return;
  updateServerClockOffset(payload.serverNow);
  let insertedConvId: string | null = null;
  let insertedId: string | null = null;
  setSwarmState((prev) => {
    const reduced = reduceSwarmEvent(prev, payload);
    insertedConvId = reduced.insertedConvId;
    insertedId = reduced.insertedId;
    return reduced.nextState;
  });
  if (insertedConvId && insertedId) recordPendingPage1Insert(insertedConvId, insertedId);
}

export function findSwarmSummary(swarmId: string, conversationId?: string | null): SwarmView | undefined {
  const state = getSwarmState();
  const detail = state.details[swarmId];
  let summary: SwarmView | undefined;
  if (conversationId) {
    summary = state.byConversation[conversationId]?.find((item) => item.id === swarmId);
  } else {
    for (const list of Object.values(state.byConversation)) {
      const hit = list.find((item) => item.id === swarmId);
      if (hit) {
        summary = hit;
        break;
      }
    }
  }
  return pickFresherSwarmView(detail, summary);
}
