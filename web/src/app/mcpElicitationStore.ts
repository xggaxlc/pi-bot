import { useSyncExternalStore } from 'react';
import type { McpElicitationRequest } from '../../../src/contracts/mcp';

let elicitations: McpElicitationRequest[] = [];
const resolvedIds = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setMcpElicitations(next: McpElicitationRequest[]): void {
  elicitations = Array.isArray(next) ? next : [];
  notify();
}

export function mergeMcpElicitationSnapshot(
  snapshot: McpElicitationRequest[],
  snapshotStartedAt: number,
): void {
  const safeSnapshot = Array.isArray(snapshot) ? snapshot : [];
  const now = Date.now();
  const byId = new Map<string, McpElicitationRequest>();

  for (const item of safeSnapshot) {
    if (!item || typeof item.id !== 'string') continue;
    if (resolvedIds.has(item.id)) continue;
    if (typeof item.expiresAt === 'number' && item.expiresAt <= now) continue;
    byId.set(item.id, item);
  }

  for (const existing of elicitations) {
    if (resolvedIds.has(existing.id)) continue;
    if (typeof existing.expiresAt === 'number' && existing.expiresAt <= now) continue;
    if (byId.has(existing.id)) continue;
    // Only keep requests received after the snapshot fetch started (concurrent SSE arrivals).
    // Anything older that is absent from the snapshot was already resolved elsewhere.
    if (existing.createdAt >= snapshotStartedAt) {
      byId.set(existing.id, existing);
    }
  }

  elicitations = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
  notify();
}

export function upsertMcpElicitation(item: McpElicitationRequest): void {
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
