import { useSyncExternalStore } from 'react';

/**
 * Delay before surfacing the "Reconnecting" indicator in the top bar.
 * Brief network blips or tab-wake reconnects normally settle well inside this window,
 * avoiding a distracting flash while genuine disconnects appear promptly before retry backoff grows.
 */
export const SSE_RECONNECT_HINT_DELAY_MS = 1_000;

export interface SseConnectionState {
  reconnecting: boolean;
  disconnectedAt: number | null;
  visible: boolean;
}

const INITIAL_STATE: SseConnectionState = {
  reconnecting: false,
  disconnectedAt: null,
  visible: false,
};

let state: SseConnectionState = INITIAL_STATE;
let revealTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function clearRevealTimer(): void {
  if (revealTimer !== undefined) {
    clearTimeout(revealTimer);
    revealTimer = undefined;
  }
}

/** Pure visibility predicate shared by runtime logic and unit tests. */
export function shouldShowSseReconnecting(
  snapshot: Pick<SseConnectionState, 'reconnecting' | 'disconnectedAt'>,
  now: number,
  delayMs = SSE_RECONNECT_HINT_DELAY_MS,
): boolean {
  if (!snapshot.reconnecting || snapshot.disconnectedAt === null) return false;
  return now - snapshot.disconnectedAt >= delayMs;
}

/**
 * Record that the existing SSE connection lost continuity or started reconnecting.
 * Calling this repeatedly while already reconnecting preserves the original disconnect timestamp
 * so the delay timer is not pushed out indefinitely across retries.
 */
export function markSseReconnecting(now = Date.now()): void {
  if (state.reconnecting && state.disconnectedAt !== null) return;
  state = { reconnecting: true, disconnectedAt: now, visible: false };
  clearRevealTimer();
  revealTimer = setTimeout(() => {
    revealTimer = undefined;
    if (!state.reconnecting || state.visible) return;
    state = { ...state, visible: true };
    notify();
  }, SSE_RECONNECT_HINT_DELAY_MS);
}

/** Clear the reconnecting state immediately once SSE emits `connected`. */
export function markSseConnected(): void {
  clearRevealTimer();
  if (!state.reconnecting && state.disconnectedAt === null && !state.visible) return;
  state = INITIAL_STATE;
  notify();
}

/** Reset state when auth locks or tests tear down. */
export function resetSseConnectionState(): void {
  clearRevealTimer();
  const changed = state.reconnecting || state.disconnectedAt !== null || state.visible;
  state = INITIAL_STATE;
  if (changed) notify();
}

export function isSseReconnectingVisible(): boolean {
  return state.visible;
}

export function subscribeSseConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSseReconnecting(): boolean {
  return useSyncExternalStore(
    subscribeSseConnection,
    isSseReconnectingVisible,
    isSseReconnectingVisible,
  );
}
