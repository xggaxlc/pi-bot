import type child_process from 'node:child_process';
import type { HealthCheckResult, LockStatus } from '../status.js';

export interface DaemonConfig {
  dataDir: string;
  serviceNameMac?: string;
  serviceNameLinux?: string;
  /** Port the service listens on: the win32 health probe and the spawned child's `PI_BOT_PORT`. */
  port?: number;
  /** win32 only: how long `startDaemon` waits for `/health` before it calls the start a failure. */
  healthTimeoutMs?: number;
  /** win32 only: `/health` poll interval. */
  healthIntervalMs?: number;
  /** win32 only: repository root the service runs from; defaults to `findRepoRoot()`. */
  repoRoot?: string;
}

/** Result of one external command, as the platform branches see it. */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** How the current process was started, so a win32 restart can reproduce it instead of guessing `npm start`. */
export interface SelfProcessInfo {
  execPath: string;
  argv: readonly string[];
  execArgv: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/**
 * Every side effect the daemon helpers need, in one injectable object.
 *
 * Production uses `defaultDaemonRuntime()`; tests replace single entries so "did it spawn detached, did it escalate
 * to a force kill" can be asserted without starting a real service.
 */
export interface DaemonRuntime {
  platform: NodeJS.Platform;
  /**
   * This process's parent pid. A `taskkill /T` on the parent would take this process down with it, and the caller
   * of a win32 restart is usually the detached upgrade runner — whose parent *is* the service being replaced.
   */
  ppid: number | undefined;
  self: SelfProcessInfo;
  exec: (cmd: string, args: string[]) => ExecResult;
  spawn: (cmd: string, args: string[], options: child_process.SpawnOptions) => child_process.ChildProcess;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  /** Runtime lock reader; injected so tests can simulate 「新实例已写好锁」 without spawning anything. */
  readLock: (dataDir: string) => LockStatus;
  waitLock: (dataDir: string, timeoutMs: number) => Promise<boolean>;
  probeHealth: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openLogFd: (file: string) => number;
  closeFd: (fd: number) => void;
}
