import { useSyncExternalStore } from 'react';
import type { McpElicitationRequest } from '../../../src/contracts/mcp';

let elicitations: McpElicitationRequest[] = [];
const resolvedIds = new Set<string>();
const listeners = new Set<() => void>();
let snapshotSeq = 0;
const snapshotArrivals = new Map<number, Set<string>>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setMcpElicitations(next: McpElicitationRequest[]): void {
  elicitations = Array.isArray(next) ? next : [];
  notify();
}

/**
 * Mark the start of a snapshot fetch. Any request upserted while this snapshot is in flight is
 * remembered by id, so the merge can keep concurrent SSE arrivals without comparing the browser
 * and server clocks. Overlapping fetches each get their own arrival set.
 */
export function beginMcpElicitationSnapshot(): number {
  const id = ++snapshotSeq;
  snapshotArrivals.set(id, new Set());
  return id;
}

/** Drop an in-flight snapshot marker when its response is discarded (stale / aborted refresh). */
export function discardMcpElicitationSnapshot(snapshotId: number): void {
  snapshotArrivals.delete(snapshotId);
}

function snapshotServerNow(snapshot: readonly McpElicitationRequest[]): number | undefined {
  let serverNow: number | undefined;
  for (const item of snapshot) {
    if (item && typeof item.serverNow === 'number' && Number.isFinite(item.serverNow)) {
      serverNow = serverNow === undefined ? item.serverNow : Math.max(serverNow, item.serverNow);
    }
  }
  return serverNow;
}

export function mergeMcpElicitationSnapshot(
  snapshot: McpElicitationRequest[],
  snapshotId: number,
): void {
  const safeSnapshot = Array.isArray(snapshot) ? snapshot : [];
  const arrivedDuringSnapshot = snapshotArrivals.get(snapshotId);
  snapshotArrivals.delete(snapshotId);
  // Expiry comparisons must use the server clock carried by the snapshot; browser clocks can be
  // minutes off and would hide requests the server is still waiting on. Without a server clock
  // (legacy response) trust snapshot membership and SSE resolution instead of guessing with Date.now().
  const serverNow = snapshotServerNow(safeSnapshot);
  const byId = new Map<string, McpElicitationRequest>();

  for (const item of safeSnapshot) {
    if (!item || typeof item.id !== 'string') continue;
    if (resolvedIds.has(item.id)) continue;
    if (serverNow !== undefined && typeof item.expiresAt === 'number' && item.expiresAt <= serverNow) continue;
    byId.set(item.id, item);
  }

  for (const existing of elicitations) {
    if (resolvedIds.has(existing.id)) continue;
    if (serverNow !== undefined && typeof existing.expiresAt === 'number' && existing.expiresAt <= serverNow) continue;
    if (byId.has(existing.id)) continue;
    // Keep requests that arrived over SSE while this snapshot was in flight. Anything absent
    // from the snapshot with no arrival during the fetch was already resolved elsewhere.
    if (arrivedDuringSnapshot?.has(existing.id)) {
      byId.set(existing.id, existing);
    }
  }

  elicitations = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
  notify();
}

export function upsertMcpElicitation(item: McpElicitationRequest): void {
  for (const arrivals of snapshotArrivals.values()) {
    arrivals.add(item.id);
  }
  resolvedIds.delete(item.id);
  const idx = elicitations.findIndex((existing) => existing.id === item.id);
  if (idx >= 0) {
    const copy = elicitations.slice();
    copy[idx] = item;
    elicitations = copy;
  } else {
    elicitations = [...elicitations, item];
  }
  notify();
}

export function removeMcpElicitation(id: string): void {
  resolvedIds.add(id);
  if (resolvedIds.size > 500) {
    const first = resolvedIds.values().next().value;
    if (first !== undefined) resolvedIds.delete(first);
  }
  const next = elicitations.filter((item) => item.id !== id);
  if (next.length !== elicitations.length) {
    elicitations = next;
    notify();
  }
}

export function useMcpElicitations(): McpElicitationRequest[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => elicitations,
    () => elicitations,
  );
}
