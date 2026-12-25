import { createLogger } from '../../../log.js';

export const log = createLogger('acp-manager');

export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** `session/new` on a cold CLI is slower than a probe: 45s, not the probe's 15s. */
export const SESSION_CREATE_TIMEOUT_MS = 45_000;
/** `session/load` replays persisted history (tens of MB on long-lived bots), so it gets 180s. */
export const SESSION_LOAD_TIMEOUT_MS = 180_000;
/** Delay before showing an ephemeral hint while `session/load` is still restoring history. */
export const SESSION_LOAD_SLOW_HINT_MS = 8_000;
export const SESSION_LOAD_SLOW_MESSAGE = '正在恢复会话，记录较大时可能需要一两分钟';

/** Emit a temporary status hint only if `fn` outlives `delayMs`; clear it on settle. */
export async function withSlowStatusHint<T>(
  delayMs: number,
  message: string,
  onStatusHint: ((hint: string | undefined) => void) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!onStatusHint || !Number.isFinite(delayMs) || delayMs < 0) return await fn();
  let shown = false;
  const timer = setTimeout(() => {
    shown = true;
    onStatusHint(message);
  }, delayMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearTimeout(timer);
    if (shown) onStatusHint(undefined);
  }
}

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
