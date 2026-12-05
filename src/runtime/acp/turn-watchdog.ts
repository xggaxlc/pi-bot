import { ACP_DEFAULT_TIMEOUT_SEC, ACP_MAX_TIMEOUT_SEC } from '../../domain/acp-config.js';

export interface AcpTurnActivityControl {
  /** Reset the inactivity countdown after observable agent/protocol progress. */
  touch(): void;
  /** Pause the inactivity countdown while pi-bot itself holds a call (e.g. MCP tool/approval wait). */
  beginHold(): void;
  /** Release one external hold and re-arm the inactivity countdown once no holds remain. */
  endHold(): void;
}

export type TurnTimeoutReason = 'idle' | 'wall_clock';

export interface TurnTimeoutWatchdog extends AcpTurnActivityControl {
  signal: AbortSignal;
  reason(): TurnTimeoutReason | undefined;
  dispose(): void;
}

export function createTimeoutControl(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export async function runWithTimeout<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = createTimeoutControl(ms);
  try {
    return await fn(timeout.signal);
  } finally {
    timeout.clear();
  }
}

export function formatTimeoutDuration(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

/**
 * Coordinates two distinct turn timeouts:
 * - An activity-renewed idle timer (paused only while pi-bot itself holds the call via `beginHold`/`endHold`)
 * - An unpausable wall-clock cap so an endless output loop still terminates cleanly.
 */
export function createTurnTimeoutWatchdog(
  idleTimeoutMs: number,
  maxWallClockMs: number,
): TurnTimeoutWatchdog {
  const controller = new AbortController();
  let timedOutReason: TurnTimeoutReason | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let holdCount = 0;
  let disposed = false;

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const trip = (reason: TurnTimeoutReason) => {
    if (disposed || timedOutReason) return;
    timedOutReason = reason;
    clearIdle();
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = undefined;
    }
    controller.abort();
  };

  const armIdle = () => {
    clearIdle();
    if (disposed || timedOutReason || holdCount > 0) return;
    idleTimer = setTimeout(() => {
      trip('idle');
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  wallTimer = setTimeout(() => {
    trip('wall_clock');
  }, maxWallClockMs);
  wallTimer.unref?.();
  armIdle();

  return {
    signal: controller.signal,
    reason: () => timedOutReason,
    touch() {
      if (disposed || timedOutReason || holdCount > 0) return;
      armIdle();
    },
    beginHold() {
      if (disposed || timedOutReason) return;
      holdCount += 1;
      clearIdle();
    },
    endHold() {
      if (holdCount <= 0) return;
      holdCount -= 1;
      if (holdCount === 0) armIdle();
    },
    dispose() {
      disposed = true;
      clearIdle();
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
    },
  };
}

/**
 * The effective prompt timeout: the caller's value (possibly model-supplied via `acp_run.timeout`) clamped to
 * `1..ACP_MAX_TIMEOUT_SEC`; the agent's configured timeout is only the default.
 */
export function resolvePromptTimeoutSec(
  requestedSec: number | undefined,
  configuredSec: number | undefined,
): number {
  const requested =
    requestedSec !== undefined && Number.isFinite(requestedSec) ? Math.floor(requestedSec) : undefined;
  return Math.min(
    ACP_MAX_TIMEOUT_SEC,
    Math.max(1, requested ?? configuredSec ?? ACP_DEFAULT_TIMEOUT_SEC),
  );
}
