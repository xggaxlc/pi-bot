import {
  ACP_DEFAULT_TIMEOUT_SEC,
  ACP_MAX_TIMEOUT_SEC,
  ACP_MAX_TURN_WALL_CLOCK_SEC,
  ACP_RUN_DEFAULT_WALL_CLOCK_SEC,
} from '../../domain/acp-config.js';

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
  idleTimeoutMs?: number,
  maxWallClockMs?: number,
): TurnTimeoutWatchdog {
  const hasIdle = idleTimeoutMs !== undefined && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
  const hasWall = maxWallClockMs !== undefined && Number.isFinite(maxWallClockMs) && maxWallClockMs > 0;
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
    if (!hasIdle || disposed || timedOutReason || holdCount > 0) return;
    idleTimer = setTimeout(() => {
      trip('idle');
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  if (hasWall) {
    wallTimer = setTimeout(() => {
      trip('wall_clock');
    }, maxWallClockMs);
    wallTimer.unref?.();
  }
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

/**
 * Idle-watchdog window for one prompt turn (ms): manager-level test override > per-turn `idleTimeoutMs`
 * (not clamped by `ACP_MAX_TIMEOUT_SEC`, so a caller's 1–1440 min idle window can outlast the 1h `timeoutSec`
 * cap) > the agent's `timeoutSec` (default 600s).
 */
export function resolvePromptIdleTimeoutMs(
  promptIdleTimeoutMs: number | undefined,
  inputIdleTimeoutMs: number | undefined,
  timeoutSec: number,
): number {
  if (promptIdleTimeoutMs !== undefined) return promptIdleTimeoutMs;
  if (typeof inputIdleTimeoutMs === 'number' && Number.isFinite(inputIdleTimeoutMs) && inputIdleTimeoutMs > 0) {
    return Math.max(1, Math.floor(inputIdleTimeoutMs));
  }
  return timeoutSec * 1000;
}

/**
 * Resolve per-turn idle and wall-clock watchdog bounds:
 * - `disableIdleWatchdog`: disables the manager idle timer and default wall-clock cap (used for coordinator
 *   `cancelOnTimeout:false` wakes so the DM turn runs until completion or explicit abort).
 * - Per-turn `idleTimeoutMs`: removes the default `maxTurnWallClockMs` ceiling so long active streaming is
 *   never truncated at 4h (an explicit `maxWallClockSec` still applies).
 * - Otherwise keeps both the idle timer and the wall-clock cap.
 */
export function resolveTurnWatchdogBounds(input: {
  promptIdleTimeoutMs: number | undefined;
  inputIdleTimeoutMs: number | undefined;
  timeoutSec: number;
  maxWallClockSec: number | undefined;
  disableIdleWatchdog: boolean | undefined;
  maxTurnWallClockMs: number;
}): { effectiveIdleTimeoutMs: number | undefined; maxWallClockMs: number | undefined } {
  const hasExplicitWall =
    input.maxWallClockSec !== undefined &&
    Number.isFinite(input.maxWallClockSec) &&
    input.maxWallClockSec > 0;
  const hasPerTurnIdle =
    typeof input.inputIdleTimeoutMs === 'number' &&
    Number.isFinite(input.inputIdleTimeoutMs) &&
    input.inputIdleTimeoutMs > 0;
  const disableIdle = input.disableIdleWatchdog === true;
  const idleTimeoutMs = disableIdle
    ? undefined
    : resolvePromptIdleTimeoutMs(input.promptIdleTimeoutMs, input.inputIdleTimeoutMs, input.timeoutSec);
  const maxWallClockMs = hasExplicitWall
    ? Math.max(1000, Math.floor(input.maxWallClockSec!) * 1000)
    : hasPerTurnIdle || disableIdle
      ? undefined
      : Math.max(idleTimeoutMs ?? 0, input.maxTurnWallClockMs);
  const effectiveIdleTimeoutMs =
    idleTimeoutMs !== undefined && maxWallClockMs !== undefined
      ? Math.min(idleTimeoutMs, maxWallClockMs)
      : idleTimeoutMs;
  return { effectiveIdleTimeoutMs, maxWallClockMs };
}

/**
 * Hard wall-clock ceiling for `acp_run`:
 * - When caller explicitly provides `maxDuration`, clamp to `1..ACP_MAX_TURN_WALL_CLOCK_SEC` (4h).
 * - Otherwise default to `ACP_RUN_DEFAULT_WALL_CLOCK_SEC` (1h), at least `idleTimeoutSec`,
 *   so an actively streaming external agent is not killed at the idle window (e.g. 600s).
 */
export function resolveAcpRunWallClockSec(
  requestedMaxDurationSec: number | undefined,
  idleTimeoutSec?: number,
): number {
  if (requestedMaxDurationSec !== undefined && Number.isFinite(requestedMaxDurationSec)) {
    return Math.min(ACP_MAX_TURN_WALL_CLOCK_SEC, Math.max(1, Math.floor(requestedMaxDurationSec)));
  }
  const idleFloor = idleTimeoutSec !== undefined && Number.isFinite(idleTimeoutSec) ? Math.floor(idleTimeoutSec) : 0;
  return Math.min(
    ACP_MAX_TURN_WALL_CLOCK_SEC,
    Math.max(ACP_RUN_DEFAULT_WALL_CLOCK_SEC, idleFloor),
  );
}
