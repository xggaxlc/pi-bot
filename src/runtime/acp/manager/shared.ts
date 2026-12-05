import { createLogger } from '../../../log.js';

export const log = createLogger('acp-manager');

export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** `session/new` / `session/load` on a cold CLI is slower than a probe: 45s, not the probe's 15s. */
export const SESSION_CREATE_TIMEOUT_MS = 45_000;

export const removeCleanupHooks = new Set<(agentId: string) => void>();
export const disableCleanupHooks = new Set<(agentId: string) => void>();
export const closeAllCleanupHooks = new Set<() => void>();

export function registerAcpAuthCleanupHooks(hooks: {
  onRemoveAgent?: (agentId: string) => void;
  onDisableAgent?: (agentId: string) => void;
  onCloseAll?: () => void;
}): () => void {
  if (hooks.onRemoveAgent) removeCleanupHooks.add(hooks.onRemoveAgent);
  if (hooks.onDisableAgent) disableCleanupHooks.add(hooks.onDisableAgent);
  if (hooks.onCloseAll) closeAllCleanupHooks.add(hooks.onCloseAll);
  return () => {
    if (hooks.onRemoveAgent) removeCleanupHooks.delete(hooks.onRemoveAgent);
    if (hooks.onDisableAgent) disableCleanupHooks.delete(hooks.onDisableAgent);
    if (hooks.onCloseAll) closeAllCleanupHooks.delete(hooks.onCloseAll);
  };
}

export function runHooks(hooks: Set<(agentId: string) => void>, agentId: string): void {
  for (const fn of hooks) {
    try {
      fn(agentId);
    } catch {
      // ignore cleanup hook failure
    }
  }
}
