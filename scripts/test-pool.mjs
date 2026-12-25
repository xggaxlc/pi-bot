/**
 * Per-file child-process pool with hard per-file and total timeouts.
 *
 * Why one child per test file instead of a single `tsx --test` for all files:
 * - A single hung file only occupies one slot and can be killed precisely without
 *   killing 7 other healthy test processes or leaving orphans behind.
 * - On child 'exit', we kill the whole process group first, then wait for 'close'
 *   (bounded to ~1s) so buffered stdout/stderr trailing output is never dropped on failure.
 *   Grandchildren that escaped the group and still hold stdio pipes can therefore never
 *   keep the run hanging.
 * - '--test-force-exit' is passed by the default command so files that leave open
 *   handles after passing tests still terminate cleanly.
 */
import { spawn } from 'node:child_process';

function killProcessTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
    } catch {
      // ignore taskkill spawn failure, fall back to child.kill below
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // group already gone
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already exited
  }
}

export function defaultBuildCommand(file, context) {
  const tsxLoader = '--import';
  return {
    command: process.execPath,
    args: [
      tsxLoader,
      'tsx',
      '--test',
      '--test-force-exit',
      tsxLoader,
      './test/helpers/tmp-cleanup.ts',
      file,
    ],
    env: {
      PI_BOT_DATA: context.dataDir,
      PI_BOT_TEST: '1',
    },
  };
}

/**
 * @param {{
 *   files: string[],
 *   cwd: string,
 *   dataDir?: string,
 *   concurrency?: number,
 *   fileTimeoutMs?: number,
 *   totalTimeoutMs?: number,
 *   heartbeatMs?: number,
 *   timings?: { defaultMs: number, files: Record<string, number> },
 *   buildCommand?: (file: string, context: { dataDir?: string }) => { command: string, args: string[], env?: Record<string, string> },
 *   env?: Record<string, string | undefined>,
 *   log?: (text: string) => void,
 *   logError?: (text: string) => void,
 *   printPassingOutput?: boolean,
 *   appendSignalHandlers?: boolean,
 * }} options
 * @returns {Promise<{ status: number, results: Array<{file: string, status: number, durationMs: number, timedOut: boolean, signal: string|null}>, globalTimedOut: boolean, interruptedSignal: string|null }>}
 */
export async function runTestPool(options) {
  const files = [...options.files];
  const cwd = options.cwd;
  const dataDir = options.dataDir;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 8));
  const fileTimeoutMs = options.fileTimeoutMs ?? 600_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 900_000;
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const buildCommand = options.buildCommand ?? defaultBuildCommand;
  const log = options.log ?? ((text) => process.stdout.write(`${text}\n`));
  const logError = options.logError ?? ((text) => process.stderr.write(`${text}\n`));
  const printPassingOutput = options.printPassingOutput ?? true;
  const timings = options.timings ?? { defaultMs: 2000, files: {} };

  const weightOf = (f) => {
    const w = timings.files?.[f];
    return Number.isFinite(w) && w > 0 ? w : (timings.defaultMs ?? 2000);
  };
  // Heavy files first so stragglers don't start at the end of the queue.
  const queue = files
    .map((file, idx) => ({ file, idx, weight: weightOf(file) }))
    .sort((a, b) => (b.weight - a.weight) || (a.idx - b.idx))
    .map((x) => x.file);

  /** @type {Map<string, { child: any, startedAt: number, getOutput: () => string }>} */
  const active = new Map();
  const results = [];
  let cursor = 0;
  let globalTimedOut = false;
  let interruptedSignal = null;
  let aborted = false;

  const runningSummary = () => {
    const now = Date.now();
    return [...active.entries()]
      .map(([file, info]) => `${file} (${Math.round((now - info.startedAt) / 1000)}s)`)
      .join(', ');
  };

  const killAllActive = () => {
    for (const info of active.values()) {
      try {
        info.child.stdout?.destroy();
        info.child.stderr?.destroy();
      } catch {
        // ignore
      }
      killProcessTree(info.child);
    }
  };

  const signalHandler = (signal) => {
    interruptedSignal = signal;
    aborted = true;
    logError(`[run-test-tier] Received ${signal}; killing running test processes and exiting failure. Running: ${runningSummary() || 'none'}`);
    killAllActive();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (options.appendSignalHandlers !== false) {
    for (const sig of signals) process.on(sig, signalHandler);
  }

  let heartbeatTimer = null;
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (active.size > 0) {
        log(`[run-test-tier] still running ${active.size}/${files.length - results.length} remaining: ${runningSummary()}`);
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  const globalTimer = totalTimeoutMs > 0
    ? setTimeout(() => {
        globalTimedOut = true;
        aborted = true;
        const msg = `[run-test-tier] GLOBAL TIMEOUT exceeded ${totalTimeoutMs}ms! Currently running files: ${runningSummary() || '(none listed)'}`;
        logError(msg);
        for (const [file, info] of active.entries()) {
          const tail = info.getOutput().slice(-1500);
          if (tail.trim()) logError(`--- last output of ${file} before global timeout ---\n${tail}`);
        }
        killAllActive();
        for (const info of [...active.values()]) {
          setTimeout(() => info.forceFinish?.(), 3000);
        }
      }, totalTimeoutMs)
    : null;

  const runOne = (file) =>
    new Promise((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      let timedOut = false;
      let output = '';
      const getOutput = () => output;

      let commandSpec;
      try {
        commandSpec = buildCommand(file, { dataDir });
      } catch (err) {
        results.push({ file, status: 1, durationMs: 0, timedOut: false, signal: null });
        logError(`[run-test-tier] FAILED to build command for ${file}: ${err.message}`);
        resolve();
        return;
      }

      let child;
      try {
        child = spawn(commandSpec.command, commandSpec.args, {
          cwd,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ...commandSpec.env,
            ...options.env,
          },
        });
      } catch (err) {
        results.push({ file, status: 1, durationMs: Date.now() - startedAt, timedOut: false, signal: null });
        logError(`[run-test-tier] FAILED to spawn test for ${file}: ${err.message}`);
        resolve();
        return;
      }

      const append = (chunk) => {
        output += chunk.toString();
        // Bound memory for extremely verbose files (keep last 8 MB).
        if (output.length > 8 * 1024 * 1024) output = output.slice(-6 * 1024 * 1024);
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const closeDrainMs = 1000;
      let killGraceTimer = null;
      let closeWaitTimer = null;
      let draining = false;
      let closed = false;
      let pendingCode = null;
      let pendingSignal = null;
      let durationMs = 0;

      const cleanupStreams = () => {
        try { child.stdout?.removeAllListeners('data'); child.stdout?.destroy(); } catch {}
        try { child.stderr?.removeAllListeners('data'); child.stderr?.destroy(); } catch {}
      };

      const finalize = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fileTimer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        if (closeWaitTimer) clearTimeout(closeWaitTimer);
        active.delete(file);

        // Always kill leftover group members (e.g. leaked servers/esbuild) and close pipes before settling.
        killProcessTree(child);
        cleanupStreams();

        const code = pendingCode;
        const signal = pendingSignal;
        const status = timedOut || code !== 0 ? (code && code !== 0 ? code : 1) : 0;
        results.push({ file, status, durationMs, timedOut, signal: signal ?? null });
        const seconds = (durationMs / 1000).toFixed(1);
        if (timedOut) {
          logError(`\n=== ${file} TIMEOUT after ${seconds}s (limit ${Math.round(fileTimeoutMs / 1000)}s) — killed its process group ===`);
          logError(`Currently running files at timeout: ${runningSummary() || '(none)'}`);
          if (output.trim()) logError(`--- last output of ${file} ---\n${output.slice(-8000)}`);
        } else if (status !== 0) {
          logError(`\n=== ${file} FAIL (exit=${code}, signal=${signal}) in ${seconds}s ===`);
          if (output.trim()) logError(output.slice(-120_000));
          if (interruptedSignal) logError(`Interrupted by ${interruptedSignal}.`);
        } else {
          log(`\n=== ${file} PASS (${seconds}s) ===`);
          if (printPassingOutput && output.trim()) log(output.trimEnd());
        }
        resolve();
      };

      const finish = (code, signal, drainClose = true) => {
        if (settled) return;
        if (!draining) {
          draining = true;
          clearTimeout(fileTimer);
          if (killGraceTimer) clearTimeout(killGraceTimer);
          pendingCode = code;
          pendingSignal = signal;
          durationMs = Date.now() - startedAt;
          // Kill leftover group members first so inherited pipes can reach EOF and flush trailing output.
          killProcessTree(child);
          if (drainClose && !closed && closeDrainMs > 0) {
            closeWaitTimer = setTimeout(finalize, closeDrainMs);
            return;
          }
        }
        finalize();
      };

      active.set(file, {
        child,
        startedAt,
        getOutput,
        forceFinish: () => {
          if (!settled) {
            if (!draining) timedOut = true;
            finish(null, 'SIGKILL', false);
          }
        },
      });

      const fileTimer = setTimeout(() => {
        if (settled || draining) return;
        timedOut = true;
        killProcessTree(child);
        // Fallback in case 'exit' is somehow delayed beyond SIGKILL of the group.
        killGraceTimer = setTimeout(() => finish(null, 'SIGKILL', false), 3000);
      }, fileTimeoutMs);

      child.once('close', () => {
        closed = true;
        if (draining) finalize();
      });
      child.on('error', (err) => {
        output += `\n[spawn error] ${err.message}\n`;
        finish(1, null, false);
      });
      child.on('exit', (code, signal) => finish(code, signal, true));
    });

  try {
    const workers = Array.from({ length: concurrency }, async () => {
      while (!aborted && cursor < queue.length) {
        const file = queue[cursor++];
        await runOne(file);
      }
    });
    await Promise.all(workers);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (globalTimer) clearTimeout(globalTimer);
    for (const sig of signals) process.removeListener(sig, signalHandler);
    killAllActive();
  }

  const allSucceeded =
    !globalTimedOut &&
    !interruptedSignal &&
    !aborted &&
    results.length === files.length &&
    results.every((r) => r.status === 0);

  return {
    status: allSucceeded ? 0 : 1,
    results: results.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
    globalTimedOut,
    interruptedSignal,
  };
}
