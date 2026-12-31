import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UpgradeLogResponse } from '../../contracts/system.js';
import { readUpgradeReport, writeUpgradeReport } from '../upgrade-guard.js';
import type { UpgradeReport } from '../upgrade-guard.js';

export const UPGRADE_LOG_FILENAME_RE = /^upgrade-[A-Za-z0-9][A-Za-z0-9._-]*\.log$/;
export const UPGRADE_LOG_MAX_BYTES = 64 * 1024;

/**
 * Steps of one upgrade, in the order the report and the CLI print them.
 *
 * `verify` runs in parallel with `pull` / `deps` / `typecheck` / `build` / `sync` and is awaited before `restart`.
 * `rollback` is last on purpose: it only runs after a failed step / verify / probe, and the web dialog uses this
 * order to lay the timeline out.
 */
export const UPGRADE_STEPS = [
  'preflight',
  'backup',
  'verify',
  'pull',
  'deps',
  'typecheck',
  'build',
  'sync',
  'restart',
  'probe',
  'rollback',
] as const;

export type UpgradeStepName = (typeof UPGRADE_STEPS)[number];

export interface StepTiming {
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

/** Validate a strict `upgrade-*.log` basename with no separators or traversal segments. */
export function isValidUpgradeLogName(name: string | undefined | null): name is string {
  if (typeof name !== 'string' || !name) return false;
  if (path.basename(name) !== name) return false;
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return false;
  return UPGRADE_LOG_FILENAME_RE.test(name);
}

/** Format epoch ms in server local time as `YYYY-MM-DD HH:mm:ss.SSS`. */
export function formatLocalLogTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const pad3 = (n: number): string => String(n).padStart(3, '0');
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}`
  );
}

/** Format duration in human-readable units (`23.1s` / `1m 28s`), never raw milliseconds. */
export function formatLogDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const tenths = Math.round(safeMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSec = Math.round(safeMs / 1000);
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}

function makeLogBasename(nowMs: number): string {
  return `upgrade-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.log`;
}

function redactPrefixes(text: string, replacements: Array<[string, string]>): string {
  let out = text;
  const sorted = replacements
    .filter(([prefix]) => prefix.length > 1)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [prefix, label] of sorted) {
    out = out.split(prefix).join(label);
    const normalized = prefix.replace(/\\/g, '/');
    if (normalized !== prefix) {
      out = out.split(normalized).join(label);
    }
  }
  return out;
}

/**
 * Read the tail (at most 64 KiB) of the latest upgrade log referenced by `upgrade-status.json`.
 * Never accepts client-supplied paths; validates basename format, containment and non-symlink file type;
 * strips known server absolute path prefixes before returning text.
 */
export function readUpgradeLogTail(
  repoDir: string,
  dataDir: string,
  options: { maxBytes?: number; report?: UpgradeReport | null } = {},
): UpgradeLogResponse {
  const report = options.report !== undefined ? options.report : readUpgradeReport(dataDir);
  const logFile = report?.logFile;
  if (!logFile) {
    return { ok: true, logFile: null, content: '', truncated: false, bytes: 0 };
  }
  if (!isValidUpgradeLogName(logFile)) {
    return {
      ok: false,
      logFile: null,
      content: '',
      truncated: false,
      bytes: 0,
      error: '升级日志文件名格式不合法',
    };
  }
  const scratchDir = path.resolve(repoDir, 'scratch');
  const resolved = path.resolve(scratchDir, logFile);
  if (!resolved.startsWith(`${scratchDir}${path.sep}`)) {
    return {
      ok: false,
      logFile: null,
      content: '',
      truncated: false,
      bytes: 0,
      error: '升级日志路径越界',
    };
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: true, logFile, content: '', truncated: false, bytes: 0 };
    }
    return {
      ok: false,
      logFile,
      content: '',
      truncated: false,
      bytes: 0,
      error: '读取升级日志失败',
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      logFile: null,
      content: '',
      truncated: false,
      bytes: 0,
      error: '升级日志不是普通文件',
    };
  }

  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? UPGRADE_LOG_MAX_BYTES, UPGRADE_LOG_MAX_BYTES));
  const totalBytes = stat.size;
  const truncated = totalBytes > maxBytes;
  const readSize = truncated ? maxBytes : totalBytes;
  const startOffset = truncated ? totalBytes - maxBytes : 0;

  let raw = '';
  if (readSize > 0) {
    const buf = Buffer.allocUnsafe(readSize);
    const fd = fs.openSync(resolved, 'r');
    try {
      let filled = 0;
      while (filled < readSize) {
        const read = fs.readSync(fd, buf, filled, readSize - filled, startOffset + filled);
        if (read <= 0) break;
        filled += read;
      }
      let sliceStart = 0;
      if (truncated) {
        // Avoid decoding a split leading UTF-8 multibyte sequence into replacement chars.
        while (sliceStart < filled && (buf[sliceStart]! & 0xc0) === 0x80) sliceStart += 1;
      }
      raw = buf.subarray(sliceStart, filled).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  const content = redactPrefixes(raw, [
    [path.resolve(dataDir), '<data>'],
    [path.resolve(repoDir), '<repo>'],
    [path.resolve(os.homedir()), '~'],
  ]);
  return {
    ok: true,
    logFile,
    content,
    truncated,
    bytes: totalBytes,
  };
}

export interface UpgradeTrackerOptions {
  targetDir: string;
  dataDir: string;
  now: () => number;
  writeStatus: boolean;
  writeLog: boolean;
  heartbeatMs: number;
  notify: (step: number, total: number, message: string) => void;
  existingLogFile?: string;
  headerInfo?: string;
}

export interface UpgradeTracker {
  readonly report: UpgradeReport;
  readonly logFileName: string | undefined;
  readonly logFilePath: string | undefined;
  persist(): void;
  logLine(line: string): void;
  logError(step: string, detail: string): void;
  progress(step: UpgradeStepName, message: string, options?: { keepStart?: boolean }): number;
  beginBackgroundStep(step: UpgradeStepName, message: string, startedAt?: number): void;
  finishBackgroundStep(step: UpgradeStepName): void;
  addStep(step: string, ok: boolean, message: string, timing?: Partial<StepTiming> & { keepRunning?: boolean }): void;
  updateLatestStepMessage(step: string, message: string): void;
  withHeartbeat<T>(run: () => Promise<T>): Promise<T>;
  setLogFile(basename: string): void;
  finish(ok: boolean, message: string): UpgradeReport;
}

export function createUpgradeTracker(options: UpgradeTrackerOptions): UpgradeTracker {
  const { targetDir, dataDir, now, writeStatus, writeLog, heartbeatMs, notify } = options;
  const totalSteps = UPGRADE_STEPS.length;
  const startedAt = now();

  // `pid` is what lets the next request tell「上一次升级还在跑」from「上一次升级死了」：两个升级同时改同一棵
  // 树（2026-12-04 两次网页升级隔 17 分钟叠在一起）会把彼此的 node_modules 和 git 状态搅乱。
  const report: UpgradeReport = {
    ok: false,
    message: '',
    finished: false,
    startedAt,
    steps: [],
    pid: process.pid,
  };

  let logFileName: string | undefined;
  let logFilePath: string | undefined;
  const stepStarts = new Map<string, number>();

  const ensureLogFile = (): string | undefined => {
    if (!writeLog) return undefined;
    if (logFilePath) return logFilePath;
    const candidate = isValidUpgradeLogName(options.existingLogFile)
      ? options.existingLogFile
      : makeLogBasename(startedAt);
    const scratchDir = path.join(targetDir, 'scratch');
    try {
      fs.mkdirSync(scratchDir, { recursive: true });
      logFileName = candidate;
      logFilePath = path.join(scratchDir, candidate);
      report.logFile = candidate;
      return logFilePath;
    } catch {
      return undefined;
    }
  };

  const writeRaw = (text: string): void => {
    const file = ensureLogFile();
    if (!file) return;
    try {
      fs.appendFileSync(file, text, 'utf8');
    } catch {
      // Logging must never abort an upgrade.
    }
  };

  const logLine = (line: string): void => {
    const ts = formatLocalLogTimestamp(now());
    const formatted = line
      .split('\n')
      .map((part) => `[${ts}] ${part}`)
      .join('\n');
    writeRaw(`${formatted}\n`);
  };

  const logError = (step: string, detail: string): void => {
    const trimmed = detail.trim();
    logLine(`FAIL step=${step}${trimmed ? `\n${trimmed}` : ''}`);
  };

  if (writeLog) {
    ensureLogFile();
    logLine(`=== upgrade start (pid=${process.pid}${options.headerInfo ? `, ${options.headerInfo}` : ''}) ===`);
  }

  const syncRunningSteps = (step: string, started: number): void => {
    const current = report.runningSteps ?? [];
    const next = current.filter((item) => item.step !== step);
    next.push({ step, startedAt: started });
    report.runningSteps = next;
  };

  const removeRunningStep = (step: string): void => {
    if (!report.runningSteps) return;
    const next = report.runningSteps.filter((item) => item.step !== step);
    if (next.length === 0) delete report.runningSteps;
    else report.runningSteps = next;
  };

  const persist = (): void => {
    if (writeStatus) writeUpgradeReport(dataDir, report);
  };

  const progress = (step: UpgradeStepName, message: string, opts: { keepStart?: boolean } = {}): number => {
    const stepStarted = opts.keepStart && stepStarts.has(step) ? stepStarts.get(step)! : now();
    stepStarts.set(step, stepStarted);
    // Keep parallel background steps active in runningSteps while switching the foreground step.
    const kept = (report.runningSteps ?? []).filter((item) => item.step === 'verify' && step !== 'verify');
    report.runningSteps = [...kept, { step, startedAt: stepStarted }];
    report.current = step;
    notify(UPGRADE_STEPS.indexOf(step) + 1, totalSteps, message);
    persist();
    return stepStarted;
  };

  const beginBackgroundStep = (step: UpgradeStepName, message: string, explicitStart?: number): void => {
    const started = explicitStart ?? now();
    stepStarts.set(step, started);
    syncRunningSteps(step, started);
    logLine(`[${step}] started: ${message}`);
    persist();
  };

  const finishBackgroundStep = (step: UpgradeStepName): void => {
    removeRunningStep(step);
    persist();
  };

  const addStep = (
    step: string,
    ok: boolean,
    message: string,
    timing: Partial<StepTiming> & { keepRunning?: boolean } = {},
  ): void => {
    const finished = timing.finishedAt ?? now();
    const started = timing.startedAt ?? stepStarts.get(step) ?? finished;
    const durationMs = timing.durationMs ?? Math.max(0, finished - started);
    report.steps.push({
      step,
      ok,
      message,
      startedAt: started,
      finishedAt: finished,
      durationMs,
    });
    if (!timing.keepRunning) {
      if (step === 'verify' || report.current === step) {
        removeRunningStep(step);
      }
      stepStarts.delete(step);
    }
    logLine(`[${step}] ${ok ? 'OK' : 'FAIL'} (${formatLogDuration(durationMs)}) ${message}`);
    persist();
  };

  const updateLatestStepMessage = (step: string, message: string): void => {
    for (let i = report.steps.length - 1; i >= 0; i -= 1) {
      if (report.steps[i]!.step === step) {
        report.steps[i]!.message = message;
        logLine(`[${step}] updated: ${message}`);
        persist();
        return;
      }
    }
  };

  // 长命令期间报告一个字都不写，而前端的「按进展判超时」把「报告不动」当卡死：`npm ci` 在 Windows 上可以
  // 跑十几分钟（大库慢盘上的备份复制与等待后台校验同理），后台明明还在干活，弹窗已经判失败。所以这些阶段跑的时候
  // 每 `heartbeatMs` 落一次心跳——只动 `heartbeatAt`，不改 `current` / `steps`，前端的进度指纹会跟着变。
  const withHeartbeat = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!writeStatus || heartbeatMs <= 0) return run();
    const timer = setInterval(() => {
      report.heartbeatAt = now();
      persist();
    }, heartbeatMs);
    timer.unref();
    try {
      return await run();
    } finally {
      clearInterval(timer);
    }
  };

  const setLogFile = (basename: string): void => {
    if (!isValidUpgradeLogName(basename)) return;
    logFileName = basename;
    logFilePath = path.join(targetDir, 'scratch', basename);
    report.logFile = basename;
  };

  const finish = (ok: boolean, message: string): UpgradeReport => {
    const finishedAt = now();
    const totalMs = Math.max(0, finishedAt - report.startedAt);
    report.ok = ok;
    report.message = message;
    report.finished = true;
    report.finishedAt = finishedAt;
    delete report.current;
    delete report.runningSteps;
    if (writeLog) {
      if (!ok) {
        const failedStep = [...report.steps].reverse().find((s) => !s.ok)?.step ?? 'unknown';
        logError(failedStep, message);
      }
      logLine(`=== upgrade ${ok ? 'OK' : 'FAIL'} total=${formatLogDuration(totalMs)} ===`);
      if (report.steps.length > 0) {
        logLine('summary:');
        for (const step of report.steps) {
          const suffix = step.step === 'verify' ? ' (parallel)' : '';
          const dur = typeof step.durationMs === 'number' ? formatLogDuration(step.durationMs) : 'n/a';
          logLine(`  ${step.step}: ${step.ok ? 'OK' : 'FAIL'} ${dur}${suffix}`);
        }
      }
    }
    persist();
    return report;
  };

  return {
    report,
    get logFileName() {
      return logFileName;
    },
    get logFilePath() {
      return logFilePath;
    },
    persist,
    logLine,
    logError,
    progress,
    beginBackgroundStep,
    finishBackgroundStep,
    addStep,
    updateLatestStepMessage,
    withHeartbeat,
    setLogFile,
    finish,
  };
}
