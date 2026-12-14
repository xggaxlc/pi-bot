import { useSyncExternalStore } from 'react';
import type { McpElicitationRequest } from '../../../src/contracts/mcp';

let elicitations: McpElicitationRequest[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setMcpElicitations(next: McpElicitationRequest[]): void {
  elicitations = next;
  notify();
}

export function upsertMcpElicitation(item: McpElicitationRequest): void {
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
