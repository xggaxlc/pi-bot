import { createLogger } from '../log.js';
import type { Logger } from '../log.js';

/**
 * Crash visibility (G-6, D152).
 *
 * Two very different failures, two different answers:
 *
 *   - **`unhandledRejection`** — a promise nobody caught. Logged with its full stack, and the process **keeps
 *     running**. Since Node 15 the default is fatal, so registering this handler is what keeps a single lost
 *     promise from dropping every other bot's session. Nothing here is retried or swallowed: the log line is the
 *     report.
 *   - **`uncaughtException`** — an exception escaped every handler. Logged, the platform is stopped best-effort,
 *     and the process exits **1**. Not 0: `Restart=on-failure` (and every other supervisor) restarts only a
 *     non-zero exit, and the heap plus the sqlite connections cannot be assumed sound after that.
 *
 * Tests drive the returned object with an injected `exit`, and one subprocess test proves Node really exits 1 —
 * `process.exit()` is the one thing a unit test cannot observe in-process.
 */
export interface CrashHooksDeps {
  /** Best effort, and never allowed to change the exit code. */
  stop: () => Promise<void> | void;
  /** Test seam; defaults to `process.exit`. */
  exit?: (code: number) => void;
  logger?: Logger;
  /** Ceiling on `stop()` during a crash; after this the exit code is delivered anyway. */
  stopTimeoutMs?: number;
  /** Test seam for the ceiling timer; the real one is `setTimeout(...).unref()`. */
  scheduleExit?: (fn: () => void, ms: number) => void;
}

export interface CrashHandlers {
  onUnhandledRejection(reason: unknown): void;
  onUncaughtException(error: unknown): void;
  /** Whether the fatal path has started. Read-only view for tests and logs. */
  isCrashing(): boolean;
}

/**
 * Log an `Error` the way an operator needs it: name + stack, never the whole reason.
 *
 * A rejected promise can carry a request config with an API key in it, so `JSON.stringify(reason)` is out. The
 * trigger source (session / task id) is whatever the error itself says — nothing here invents one.
 */
export function describeCrashKind(kind: string, error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeLine =
      cause instanceof Error ? `\n${kind} cause: ${cause.name}: ${cause.message}\n${cause.stack ?? '(no stack)'}` : '';
    return `${kind}: ${error.name}: ${error.message}\n${error.stack ?? '(no stack)'}${causeLine}`;
  }
  if (typeof error === 'string') return `${kind}: ${error}`;
  let rendered: string;
  try {
    rendered = String(error);
  } catch {
    rendered = '<unprintable>';
  }
  return `${kind}: non-Error reason of type ${typeof error}: ${rendered}`;
}

export function createCrashHandlers(deps: CrashHooksDeps): CrashHandlers {
  const log = deps.logger ?? createLogger('server');
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const stopTimeoutMs = deps.stopTimeoutMs ?? 10_000;
  const scheduleExit =
    deps.scheduleExit ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref?.();
    });
  /** Guards against a second failure while we are already stopping: exiting twice must not recurse. */
  let crashing = false;

  return {
    isCrashing: () => crashing,
    onUnhandledRejection(reason: unknown): void {
      log.error(describeCrashKind('unhandledRejection', reason));
    },
    onUncaughtException(error: unknown): void {
      log.error(describeCrashKind('uncaughtException', error));
      if (crashing) return;
      crashing = true;
      // A ceiling first: if `stop()` hangs, the process still exits instead of wedging with a broken heap.
      scheduleExit(() => exit(1), stopTimeoutMs);
      void (async () => {
        try {
          await deps.stop();
        } catch (stopError) {
          log.error('shutdown after uncaughtException failed; exiting anyway', stopError);
        }
        exit(1);
      })();
    },
  };
}

/** Register both handlers on `process`. Called once, from `server.ts`. */
export function installCrashHandlers(deps: CrashHooksDeps): CrashHandlers {
  const handlers = createCrashHandlers(deps);
  process.on('unhandledRejection', (reason) => handlers.onUnhandledRejection(reason));
  process.on('uncaughtException', (error) => handlers.onUncaughtException(error));
  return handlers;
}

export interface GracefulShutdownDeps {
  stop: () => Promise<void> | void;
  exit?: (code: number) => void;
  logger?: Logger;
  timeoutMs?: number;
  scheduleExit?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> | void;
  cancelExit?: (handle: ReturnType<typeof setTimeout> | void) => void;
}

export interface GracefulShutdown {
  trigger(signal: string): Promise<void>;
  isShuttingDown(): boolean;
}

/**
 * Guarded SIGINT/SIGTERM shutdown controller: ignores duplicate signals, caps total drain time with a
 * force-exit timer (exit 1), catches errors from `stop()` (exit 1), and exits 0 only on clean shutdown.
 */
export function createGracefulShutdown(deps: GracefulShutdownDeps): GracefulShutdown {
  const log = deps.logger ?? createLogger('server');
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const scheduleExit =
    deps.scheduleExit ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  const cancelExit =
    deps.cancelExit ??
    ((handle: ReturnType<typeof setTimeout> | void) => {
      if (handle !== undefined) clearTimeout(handle);
    });
  let shuttingDown = false;
  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  return {
    isShuttingDown: () => shuttingDown,
    async trigger(signal: string): Promise<void> {
      if (shuttingDown) {
        log.info(`received ${signal} while shutting down; ignoring duplicate signal`);
        return;
      }
      shuttingDown = true;
      log.info(`received ${signal}, shutting down`);
      const timer = scheduleExit(() => {
        log.error(`graceful shutdown timed out after ${timeoutMs}ms; forcing exit`);
        exitOnce(1);
      }, timeoutMs);
      try {
        await deps.stop();
        cancelExit(timer);
        exitOnce(0);
      } catch (error) {
        cancelExit(timer);
        log.error('graceful shutdown failed; forcing exit', error);
        exitOnce(1);
      }
    },
  };
}
