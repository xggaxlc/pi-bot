import path from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { PATHS } from '../../config.js';
import { redactWithNeedles } from '../../domain/secrets.js';
import type {
  BackgroundJobLogsResponse,
  BackgroundJobRecord,
  BackgroundJobStatus,
  BackgroundJobView,
} from '../../contracts/background-jobs.js';
import {
  ACP_JOB_STOP_GRACE_MS,
  BG_JOB_RETENTION_MS,
  BG_JOB_DAEMON_DEFAULT_TIMEOUT_SEC,
  BG_JOB_DEFAULT_TIMEOUT_SEC,
  BG_JOB_MAX_TIMEOUT_SEC,
  BG_JOB_MAX_WAIT_SEC,
  LIVE_BROADCAST_THROTTLE_MS,
  MAX_RUNNING_BG_JOBS_PER_BOT,
  MAX_RUNNING_BG_JOBS_PER_CONVERSATION,
  VISIBLE_BG_JOBS_LIMIT,
  newBackgroundJobId,
  toBackgroundJobView,
  type ActiveJob,
  type BackgroundJobServiceDeps,
  type StartAcpJobInput,
  type StartBackgroundJobInput,
  type StartBackgroundJobResult,
} from './types.js';
export {
  ACP_JOB_STOP_GRACE_MS,
  BG_JOB_DAEMON_DEFAULT_TIMEOUT_SEC,
  BG_JOB_DEFAULT_TIMEOUT_SEC,
  BG_JOB_MAX_TIMEOUT_SEC,
  BG_JOB_MAX_WAIT_SEC,
  BG_JOB_RETENTION_MS,
  MAX_RUNNING_BG_JOBS_PER_BOT,
  MAX_RUNNING_BG_JOBS_PER_CONVERSATION,
  toBackgroundJobView,
  type AcpJobRunContext,
  type AcpJobRunResult,
  type BackgroundJobServiceDeps,
  type StartAcpJobInput,
  type StartBackgroundJobInput,
  type StartBackgroundJobResult,
} from './types.js';
import { createLogger } from '../../log.js';
import { isLocalEnvId } from '../conversation-env.js';
import { errorMessage } from '../errors.js';
import { prepareBackgroundJobExecution } from './exec-prep.js';
import { buildJobLabel, deliverBackgroundJobCompletion, statusLabelOf } from './delivery.js';
import { createJobLogWriter, readJobLogSlice, safeUnlinkJobLog } from './log-writer.js';
import {
  executeLocalBackgroundCommand,
  isRemoteConnectionLost,
  killOrphanProcessTree,
  resolveLocalBackgroundShell,
} from './local-exec.js';
import { reconcileStaleBackgroundJobs } from './reconcile.js';
import { startAcpJobImpl, type AcpJobHost } from './start-acp.js';
import { awaitSyncWindow, type SyncWindowHost } from './sync-window.js';

const log = createLogger('bg-jobs');
const bgCtx: Context = BACKGROUND_CONTEXT;

const STOP_GRACE_MS = 3500;

function jobNoun(kind: BackgroundJobRecord['kind'] | undefined): string {
  return kind === 'acp' ? '外部智能体任务' : '后台命令';
}

export class BackgroundJobService {
  private readonly now: () => number;
  private readonly bgJobsDir: string;
  private readonly active = new Map<string, ActiveJob>();
  private readonly deliverInFlight = new Map<string, Promise<void>>();
  private pendingBootNotifications: BackgroundJobRecord[] = [];
  private stopping = false;

  constructor(private readonly deps: BackgroundJobServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.bgJobsDir = deps.bgJobsDir ?? PATHS.bgJobs;
  }

  listJobs(input: {
    conversationId?: string;
    botId?: string;
    status?: BackgroundJobStatus | 'active' | 'all';
    limit?: number;
    offset?: number;
  }): BackgroundJobRecord[] {
    return this.deps.db.listBackgroundJobs(input);
  }

  /** Running jobs + recent finished jobs for a conversation (UI projection & SSE). */
  listVisibleJobsForConversation(conversationId: string): BackgroundJobView[] {
    return this.deps.db
      .listBackgroundJobs({ conversationId, status: 'all', limit: VISIBLE_BG_JOBS_LIMIT })
      .map(toBackgroundJobView);
  }

  private emitChanged(botId: string, conversationId: string): void {
    if (this.stopping || !this.deps.onChanged) return;
    const jobs = this.listVisibleJobsForConversation(conversationId);
    this.deps.onChanged({ botId, conversationId, jobs });
  }

  /**
   * Timeout / `waitSec` / per-conversation & per-bot quota checks shared by shell and delegated-agent jobs.
   *
   * Shell and delegated-agent jobs share one quota, so the copy names both kinds instead of saying only
   * 「后台命令」 — a bare shell word would make an agent-slot refusal read like a bug.
   */
  private resolveStartLimits(input: {
    conversationId: string;
    botId: string;
    timeoutSec: number;
    waitSec?: number;
    quotaHint: string;
  }): { ok: true; timeoutSec: number; waitMs?: number } | { ok: false; code: string; message: string } {
    const { timeoutSec } = input;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > BG_JOB_MAX_TIMEOUT_SEC) {
      return {
        ok: false,
        code: 'invalid_timeout',
        message: `timeout 需要是 1 到 ${BG_JOB_MAX_TIMEOUT_SEC} 之间的正数（秒），收到 ${input.timeoutSec}。`,
      };
    }

    let waitMs: number | undefined;
    if (input.waitSec !== undefined) {
      if (!Number.isFinite(input.waitSec) || input.waitSec <= 0 || input.waitSec > BG_JOB_MAX_WAIT_SEC) {
        return {
          ok: false,
          code: 'invalid_wait_sec',
          message: `waitSec 需要是 1 到 ${BG_JOB_MAX_WAIT_SEC} 之间的正数（秒），收到 ${input.waitSec}。`,
        };
      }
      waitMs = Math.round(input.waitSec * 1000);
    }

    const convRunning = this.deps.db.countRunningBackgroundJobs({ conversationId: input.conversationId });
    if (convRunning >= MAX_RUNNING_BG_JOBS_PER_CONVERSATION) {
      return {
        ok: false,
        code: 'quota_exceeded',
        message: `当前对话已有 ${convRunning} 个运行中的后台命令/外部智能体任务（合计上限 ${MAX_RUNNING_BG_JOBS_PER_CONVERSATION}），${input.quotaHint}`,
      };
    }
    const botRunning = this.deps.db.countRunningBackgroundJobs({ botId: input.botId });
    if (botRunning >= MAX_RUNNING_BG_JOBS_PER_BOT) {
      return {
        ok: false,
        code: 'quota_exceeded',
        message: `当前 Bot 已有 ${botRunning} 个运行中的后台命令/外部智能体任务（合计，全局上限 ${MAX_RUNNING_BG_JOBS_PER_BOT}），请稍后再试或先终止部分任务。`,
      };
    }

    return { ok: true, timeoutSec, waitMs };
  }

  /** Append a log chunk and throttle the progress broadcast (shared by shell and agent jobs). */
  private appendOutput(activeJob: ActiveJob, chunk: string): void {
    activeJob.logWriter.push(chunk);
    const t = this.now();
    const elapsed = t - activeJob.lastBroadcastAt;
    if (elapsed >= LIVE_BROADCAST_THROTTLE_MS) {
      if (activeJob.progressTimer) {
        clearTimeout(activeJob.progressTimer);
        activeJob.progressTimer = undefined;
      }
      this.flushProgress(activeJob);
    } else if (!activeJob.progressTimer) {
      activeJob.progressTimer = setTimeout(() => {
        activeJob.progressTimer = undefined;
        this.flushProgress(activeJob);
      }, Math.max(10, LIVE_BROADCAST_THROTTLE_MS - elapsed));
      activeJob.progressTimer.unref?.();
    }
  }

  private flushProgress(activeJob: ActiveJob): void {
    if (activeJob.settled || this.stopping) return;
    activeJob.lastBroadcastAt = this.now();
    const { outputBytes } = activeJob.logWriter.stats();
    const tailPreview = activeJob.logWriter.tailPreview();
    this.deps.db.updateBackgroundJobProgress(activeJob.record.id, { outputBytes, tailPreview });
    this.emitChanged(activeJob.record.botId, activeJob.record.conversationId);
  }

  async startJob(input: StartBackgroundJobInput): Promise<StartBackgroundJobResult> {
    if (this.stopping) {
      return { ok: false, code: 'stopping', message: '服务正在停止，无法启动新的后台命令。' };
    }
    const command = input.command ?? '';
    if (!command.trim()) {
      return { ok: false, code: 'invalid_command', message: '参数错误：command 不能为空。' };
    }
    if (input.callerSignal?.aborted) {
      return { ok: true, mode: 'aborted' };
    }

    const daemon = Boolean(input.daemon);
    const defaultTimeout = daemon ? BG_JOB_DAEMON_DEFAULT_TIMEOUT_SEC : BG_JOB_DEFAULT_TIMEOUT_SEC;
    const limits = this.resolveStartLimits({
      conversationId: input.conversationId,
      botId: input.botId,
      timeoutSec: input.timeoutSec ?? defaultTimeout,
      waitSec: input.waitSec,
      quotaHint: '请等待完成或先终止不需要的命令。',
    });
    if (limits.ok === false) return limits;
    const { timeoutSec, waitMs } = limits;

    const isRemoteTool = Boolean(input.isRemoteTool);
    const envId = input.envId || 'local';
    if (isRemoteTool && isLocalEnvId(envId)) {
      return { ok: false, code: 'invalid_machine', message: 'remote_bash 不能指定本机环境，请使用 bash。' };
    }

    const now = this.now();
    const prep = prepareBackgroundJobExecution({
      botId: input.botId,
      envId,
      cwd: input.cwd,
      isRemoteTool,
      nowMs: now,
      environmentsPool: this.deps.environmentsPool,
      envFactory: this.deps.envFactory,
    });
    if (!prep.ok) return prep;
    const { execEnv, resolvedCwd, execEnvVars, inheritEnv, needles } = prep;
    const id = newBackgroundJobId();
    const logPath = path.join(this.bgJobsDir, `${id}.log`);
    const redactedCommand = redactWithNeedles(command, needles);
    const label = buildJobLabel(input.label, redactedCommand, needles);
    let logWriter: ReturnType<typeof createJobLogWriter>;
    try {
      logWriter = createJobLogWriter(logPath, needles, { rootDir: this.bgJobsDir });
    } catch (error) {
      return {
        ok: false,
        code: 'log_init_failed',
        message: `无法创建后台命令日志文件：${errorMessage(error)}`,
      };
    }

    const record = this.deps.db.insertBackgroundJob({
      id,
      botId: input.botId,
      conversationId: input.conversationId,
      label,
      command: redactedCommand,
      envId,
      cwd: resolvedCwd,
      daemon,
      notifyOnExit: input.notifyOnExit ?? true,
      timeoutSec,
      logPath,
      createdAt: now,
      startedAt: now,
    });

    const abort = new AbortController();
    let resolveDone!: (row: BackgroundJobRecord) => void;
    const done = new Promise<BackgroundJobRecord>((resolve) => {
      resolveDone = resolve;
    });

    const activeJob: ActiveJob = {
      record,
      abort,
      needles,
      logWriter,
      syncWaiting: waitMs !== undefined,
      cancelRequested: false,
      cancelReason: '',
      silentStop: false,
      settled: false,
      done,
      lastBroadcastAt: now,
    };
    this.active.set(id, activeJob);
    this.emitChanged(record.botId, record.conversationId);

    const execContext = withAbortSignal(abort.signal, bgCtx);
    void (async () => {
      let status: Exclude<BackgroundJobStatus, 'running'> = 'failed';
      let exitCode: number | null = null;
      let errText = '';
      try {
        const onOutput = (chunk: string) => this.appendOutput(activeJob, chunk);

        const resolveShell = this.deps.resolveShell ?? resolveLocalBackgroundShell;
        const shell =
          isLocalEnvId(envId) && execEnv instanceof NodeExecutionEnv ? resolveShell() : null;
        if (shell !== null && shell.path === null) {
          // execEnv.exec still kills the process tree on abort/timeout; what is lost without a
          // tracked spawn is the recorded PID, so a server restart cannot clean up orphans.
          activeJob.logWriter.push(
            `[pi-bot] 未找到可追踪的 bash：${shell.reason ?? '本地环境未提供可用的 bash'}；已改用平台执行环境，本次停止仍可终止进程树，但未记录 PID，服务重启后无法清理孤儿进程\n`,
          );
        }
        const useTrackedLocalSpawn =
          isLocalEnvId(envId) && execEnv instanceof NodeExecutionEnv && shell !== null && shell.path !== null;
        const res = useTrackedLocalSpawn
          ? await executeLocalBackgroundCommand({
              command,
              cwd: resolvedCwd,
              ...(execEnvVars ? { env: execEnvVars } : {}),
              inheritEnv,
              timeoutMs: timeoutSec * 1000,
              signal: abort.signal,
              onSpawn: (pid, identity) => {
                activeJob.record.pid = pid;
                activeJob.record.pidIdentity = identity;
                this.deps.db.updateBackgroundJobPid(id, pid, identity);
              },
              onOutput,
            })
          : await execEnv.exec(
              command,
              {
                cwd: resolvedCwd,
                ...(execEnvVars ? { env: execEnvVars } : {}),
                inheritEnv,
                timeout: timeoutSec,
                onOutput,
              },
              execContext,
            );

        if (activeJob.cancelRequested) {
          status = 'cancelled';
          errText = activeJob.cancelReason || '已手动终止';
        } else if (this.stopping) {
          status = 'interrupted';
          errText = '服务正在停止，后台命令已中断';
        } else if (res.ok === false) {
          // Remote jobs run over SSH/pi-env; if the transport drops or times out, mark `interrupted`
          // instead of pretending the remote process is still managed.
          if (!isLocalEnvId(envId) && (isRemoteConnectionLost(res.error) || isRemoteConnectionLost(res.error.message))) {
            status = 'interrupted';
            errText = redactWithNeedles(`远程连接已断开，后台命令已中断：${res.error.message}`, needles);
          } else if (res.error.code === 'timeout') {
            status = 'timeout';
            errText = `超时 ${timeoutSec}s，已终止进程组`;
          } else if (res.error.code === 'aborted') {
            status = 'cancelled';
            errText = '命令已中止';
          } else {
            status = 'failed';
            errText = redactWithNeedles(res.error.message, needles);
          }
        } else {
          exitCode = res.value.exitCode;
          status = exitCode === 0 ? 'completed' : 'failed';
          if (exitCode !== 0) {
            errText = `退出码 ${exitCode}`;
          }
        }
      } catch (error) {
        if (activeJob.cancelRequested) {
          status = 'cancelled';
          errText = activeJob.cancelReason || '已手动终止';
        } else if (this.stopping) {
          status = 'interrupted';
          errText = '服务正在停止，后台命令已中断';
        } else if (!isLocalEnvId(envId) && isRemoteConnectionLost(error)) {
          status = 'interrupted';
          errText = redactWithNeedles(`远程连接已断开，后台命令已中断：${errorMessage(error)}`, needles);
        } else {
          status = 'failed';
          errText = redactWithNeedles(errorMessage(error), needles);
        }
      } finally {
        if (activeJob.progressTimer) {
          clearTimeout(activeJob.progressTimer);
          activeJob.progressTimer = undefined;
        }
        activeJob.logWriter.close();
        const { outputBytes } = activeJob.logWriter.stats();
        const tailPreview = activeJob.logWriter.tailPreview();
        const finishedAt = this.now();
        this.deps.db.finishBackgroundJob(id, {
          status,
          exitCode,
          outputBytes,
          tailPreview,
          error: errText,
          finishedAt,
        });
        activeJob.settled = true;
        this.active.delete(id);
        const settledRow = this.deps.db.getBackgroundJob(id) ?? {
          ...record,
          status,
          exitCode,
          outputBytes,
          tailPreview,
          error: errText,
          finishedAt,
        };
        this.emitChanged(settledRow.botId, settledRow.conversationId);

        const shouldWake =
          !this.stopping &&
          !activeJob.syncWaiting &&
          !activeJob.silentStop &&
          settledRow.notifyOnExit &&
          (settledRow.daemon ? status === 'failed' || status === 'timeout' : status !== 'cancelled');
        if (shouldWake) {
          void this.deliverCompletion(settledRow).catch((err) => {
            log.warn(`deliverCompletion failed for ${id}`, err);
          });
        }
        resolveDone(settledRow);
      }
    })();

    if (waitMs === undefined) {
      return { ok: true, mode: 'backgrounded', job: record };
    }

    return await this.awaitSyncWindow(activeJob, waitMs, input.callerSignal);
  }

  /**
   * Start one delegated external-agent job (background mode of `acp_run`).
   *
   * Shares quota, log writer, record/emit/stop/delivery with `startJob`; the difference is what runs: there is no
   * command line and no PID, only `run()` under a service-owned `AbortController` (the tool call's own signal is
   * never the job's lifetime). `command` is a display summary the service builds from `promptHead`.
   */
  async startAcpJob(input: StartAcpJobInput): Promise<StartBackgroundJobResult> {
    return await startAcpJobImpl(this.acpJobHost(), input);
  }

  /** The slice of this service `startAcpJobImpl` is allowed to touch (single live-handle owner stays here). */
  private acpJobHost(): AcpJobHost {
    return {
      deps: this.deps,
      bgJobsDir: this.bgJobsDir,
      now: () => this.now(),
      isStopping: () => this.stopping,
      resolveStartLimits: (limits) => this.resolveStartLimits(limits),
      emitChanged: (botId, conversationId) => this.emitChanged(botId, conversationId),
      appendOutput: (activeJob, chunk) => this.appendOutput(activeJob, chunk),
      activate: (activeJob) => {
        this.active.set(activeJob.record.id, activeJob);
      },
      deactivate: (id) => {
        this.active.delete(id);
      },
      awaitSyncWindow: (activeJob, waitMs, callerSignal) =>
        awaitSyncWindow(this.syncWindowHost(), activeJob, waitMs, callerSignal),
      deliverCompletion: (row) => this.deliverCompletion(row),
    };
  }

  private syncWindowHost(): SyncWindowHost {
    return {
      db: this.deps.db,
      bgJobsDir: this.bgJobsDir,
      emitChanged: (botId, conversationId) => this.emitChanged(botId, conversationId),
      stopJob: (stopInput) => this.stopJob(stopInput),
    };
  }

  private async awaitSyncWindow(
    activeJob: ActiveJob,
    waitMs: number,
    callerSignal?: AbortSignal,
  ): Promise<StartBackgroundJobResult> {
    return await awaitSyncWindow(this.syncWindowHost(), activeJob, waitMs, callerSignal);
  }

  async stopJob(input: {
    id: string;
    conversationId?: string;
    botId?: string;
    reason?: string;
    silent?: boolean;
  }): Promise<
    | { ok: true; job: BackgroundJobRecord }
    | { ok: false; code: 'invalid_id' | 'not_found' | 'not_running'; message: string }
  > {
    const id = input.id.trim();
    if (!id) {
      return { ok: false, code: 'invalid_id', message: '请传入要终止的后台命令 jobId。' };
    }
    const existing = this.deps.db.getBackgroundJob(id);
    if (!existing) {
      return { ok: false, code: 'not_found', message: `未找到后台命令 ${id}。` };
    }
    if (input.conversationId && existing.conversationId !== input.conversationId) {
      return { ok: false, code: 'not_found', message: `当前对话未找到${jobNoun(existing.kind)} ${id}。` };
    }
    if (input.botId && existing.botId !== input.botId) {
      return { ok: false, code: 'not_found', message: `未找到${jobNoun(existing.kind)} ${id}。` };
    }
    if (existing.status !== 'running') {
      return {
        ok: false,
        code: 'not_running',
        message: `${jobNoun(existing.kind)} ${id} 当前状态为「${statusLabelOf(existing.status)}」，无需终止。`,
      };
    }

    const reason = (input.reason ?? '').trim() || '已手动终止';
    const activeJob = this.active.get(id);
    if (!activeJob) {
      // Orphan running row without an active handle (e.g., stale row): kill local orphan first, then settle.
      // The stored PID is only signalled when its live identity still matches the one recorded at spawn.
      if (isLocalEnvId(existing.envId) && existing.pid) {
        await killOrphanProcessTree(existing.pid, existing.pidIdentity);
      }
      const finishedAt = this.now();
      this.deps.db.finishBackgroundJob(id, {
        status: 'cancelled',
        exitCode: null,
        outputBytes: existing.outputBytes,
        tailPreview: existing.tailPreview,
        error: reason,
        finishedAt,
      });
      const fresh = this.deps.db.getBackgroundJob(id) ?? { ...existing, status: 'cancelled' as const, error: reason, finishedAt };
      this.emitChanged(fresh.botId, fresh.conversationId);
      return { ok: true, job: fresh };
    }

    activeJob.cancelRequested = true;
    activeJob.cancelReason = reason;
    if (input.silent) activeJob.silentStop = true;
    activeJob.abort.abort();

    // Delegated agents wind down over `session/cancel` (they may finish an in-flight tool call), so they get a
    // longer grace than a shell process group that dies on SIGTERM.
    const graceMs = existing.kind === 'acp' ? ACP_JOB_STOP_GRACE_MS : STOP_GRACE_MS;
    const settled = await Promise.race([
      activeJob.done.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), graceMs);
        timer.unref?.();
      }),
    ]);

    if (!settled) {
      if (activeJob.progressTimer) {
        clearTimeout(activeJob.progressTimer);
        activeJob.progressTimer = undefined;
      }
      activeJob.logWriter.close();
      const { outputBytes } = activeJob.logWriter.stats();
      const tailPreview = activeJob.logWriter.tailPreview();
      const finishedAt = this.now();
      this.deps.db.finishBackgroundJob(id, {
        status: 'cancelled',
        exitCode: null,
        outputBytes,
        tailPreview,
        error: reason,
        finishedAt,
      });
      this.active.delete(id);
      const fresh = this.deps.db.getBackgroundJob(id) ?? {
        ...existing,
        status: 'cancelled' as const,
        outputBytes,
        tailPreview,
        error: reason,
        finishedAt,
      };
      this.emitChanged(fresh.botId, fresh.conversationId);
      return { ok: true, job: fresh };
    }

    const fresh = this.deps.db.getBackgroundJob(id) ?? existing;
    return { ok: true, job: fresh };
  }

  async stopForConversation(conversationId: string, reason = '已停止当前对话全部工作'): Promise<BackgroundJobRecord[]> {
    const running = this.deps.db.listBackgroundJobs({ conversationId, status: 'running', limit: 100 });
    const stopped: BackgroundJobRecord[] = [];
    for (const row of running) {
      const res = await this.stopJob({ id: row.id, conversationId, reason, silent: true });
      if (res.ok) stopped.push(res.job);
    }
    return stopped;
  }

  async stopForBot(botId: string, reason = 'Bot 已停止'): Promise<BackgroundJobRecord[]> {
    const running = this.deps.db.listBackgroundJobs({ botId, status: 'running', limit: 200 });
    const stopped: BackgroundJobRecord[] = [];
    for (const row of running) {
      const res = await this.stopJob({ id: row.id, botId, reason, silent: true });
      if (res.ok) stopped.push(res.job);
    }
    return stopped;
  }

  async deleteForBot(botId: string, createdBefore?: number): Promise<number> {
    if (createdBefore === undefined) {
      await this.stopForBot(botId, 'Bot 已删除');
    } else {
      const running = this.deps.db
        .listBackgroundJobs({ botId, status: 'running', limit: 200 })
        .filter((row) => row.createdAt < createdBefore);
      for (const row of running) {
        await this.stopJob({ id: row.id, botId, reason: 'Bot 已删除', silent: true });
      }
    }
    const deleted = this.deps.db.deleteBackgroundJobsForBot(botId, createdBefore);
    for (const logPath of deleted.logPaths) {
      safeUnlinkJobLog(logPath, this.bgJobsDir);
    }
    return deleted.count;
  }

  readLogs(input: {
    id: string;
    conversationId: string;
    offsetBytes?: number;
    maxBytes?: number;
    tail?: boolean;
    tailLines?: number;
  }): { ok: true; logs: BackgroundJobLogsResponse } | { ok: false; code: 'not_found'; message: string } {
    const id = input.id.trim();
    const job = id ? this.deps.db.getBackgroundJob(id) : undefined;
    if (!job || job.conversationId !== input.conversationId) {
      return { ok: false, code: 'not_found', message: `当前对话未找到${jobNoun(job?.kind)} ${input.id}。` };
    }
    const activeJob = this.active.get(job.id);
    const liveStats = activeJob?.logWriter.stats();
    const liveView = activeJob
      ? {
          ...toBackgroundJobView(job),
          outputBytes: liveStats!.outputBytes,
          tailPreview: activeJob.logWriter.tailPreview(),
        }
      : toBackgroundJobView(job);

    const slice = readJobLogSlice(job.logPath, {
      offsetBytes: input.offsetBytes,
      maxBytes: input.maxBytes,
      tail: input.tail,
      tailLines: input.tailLines,
      rootDir: this.bgJobsDir,
      tailPreviewFallback: liveView.tailPreview,
      reportedOutputBytes: liveView.outputBytes,
      truncatedAtCap: liveStats?.truncated,
    });
    return {
      ok: true,
      logs: {
        job: liveView,
        content: slice.content,
        totalBytes: slice.totalBytes,
        offsetBytes: slice.offsetBytes,
        truncated: slice.truncated,
      },
    };
  }

  /** Prunes finished jobs older than `BG_JOB_RETENTION_MS` and removes their log files. */
  pruneFinished(nowMs = this.now()): number {
    const pruned = this.deps.db.pruneFinishedBackgroundJobs(nowMs - BG_JOB_RETENTION_MS);
    for (const logPath of pruned.logPaths) {
      safeUnlinkJobLog(logPath, this.bgJobsDir);
    }
    return pruned.count;
  }

  /**
   * Phase 1 of boot reconciliation (must run BEFORE `harness.resume()` / starting new turns):
   * kills any surviving local orphan process trees from the prior process and marks pre-boot
   * `running` rows `interrupted` while excluding any job already active in this process.
   */
  async reconcileStaleOnBoot(): Promise<BackgroundJobRecord[]> {
    const now = this.now();
    const interrupted = await reconcileStaleBackgroundJobs({
      db: this.deps.db,
      activeIds: new Set(this.active.keys()),
      now,
    });
    if (interrupted.length > 0) {
      this.pendingBootNotifications.push(...interrupted);
    }
    // Delegated agents: the warm pool lives in-process, so after a restart it is already empty; this eviction is
    // defensive only. The real residue is a reparented ACP CLI child, which v1 does not reap (documented limitation).
    for (const row of interrupted) {
      if (row.kind !== 'acp' || !row.acpAgent || !row.acpSessionId || !this.deps.evictAcpSession) continue;
      try {
        await this.deps.evictAcpSession(row.acpAgent, row.acpSessionId);
      } catch (error) {
        log.warn(`evict acp session ${row.acpAgent}/${row.acpSessionId} after boot reconcile failed`, error);
      }
    }
    this.pruneFinished(now);
    return interrupted;
  }

  /**
   * Phase 2 of boot reconciliation (runs AFTER `harness.resume()` and work/scheduler reconciliation):
   * notifies eligible conversations about non-daemon jobs interrupted by the restart.
   */
  async deliverBootInterruptions(): Promise<void> {
    const pending = this.pendingBootNotifications.splice(0, this.pendingBootNotifications.length);
    for (const row of pending) {
      if (row.notifyOnExit && !row.daemon) {
        try {
          await this.deliverCompletion(row);
        } catch (error) {
          log.warn(`boot wake for interrupted job ${row.id} failed`, error);
        }
      }
    }
  }

  /** Reconciles orphaned `running` rows after a server restart and delivers interruption notices. */
  async reconcileOnBoot(): Promise<number> {
    const interrupted = await this.reconcileStaleOnBoot();
    await this.deliverBootInterruptions();
    return interrupted.length;
  }

  async stopAllOnShutdown(): Promise<void> {
    this.stopping = true;
    const handles = [...this.active.values()];
    const graceMs = handles.some((handle) => handle.record.kind === 'acp')
      ? ACP_JOB_STOP_GRACE_MS
      : STOP_GRACE_MS;
    for (const handle of handles) {
      if (handle.progressTimer) {
        clearTimeout(handle.progressTimer);
        handle.progressTimer = undefined;
      }
      handle.silentStop = true;
      handle.abort.abort();
    }
    if (handles.length > 0) {
      await Promise.race([
        Promise.allSettled(handles.map((h) => h.done)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          timer.unref?.();
        }),
      ]);
    }
    for (const handle of this.active.values()) {
      if (handle.progressTimer) {
        clearTimeout(handle.progressTimer);
        handle.progressTimer = undefined;
      }
      handle.logWriter.close();
      this.deps.db.finishBackgroundJob(handle.record.id, {
        status: 'interrupted',
        exitCode: null,
        outputBytes: handle.logWriter.stats().outputBytes,
        tailPreview: handle.logWriter.tailPreview(),
        error: `${jobNoun(handle.record.kind)}已中断：服务正在停止`,
        finishedAt: this.now(),
      });
    }
    this.active.clear();
  }

  async deliverCompletion(job: BackgroundJobRecord): Promise<void> {
    const existing = this.deliverInFlight.get(job.id);
    if (existing) return await existing;
    const task = deliverBackgroundJobCompletion(
      {
        db: this.deps.db,
        store: this.deps.store,
        conversationById: this.deps.conversationById,
        snapshotThread: this.deps.snapshotThread,
        subscribe: this.deps.subscribe,
        refreshBeforeDispatch: this.deps.refreshBeforeDispatch,
        bgJobsDir: this.bgJobsDir,
        now: this.now,
        isStopping: () => this.stopping,
        deliverAcpBgJobDone: this.deps.deliverAcpBgJobDone,
      },
      job,
    ).finally(() => {
      if (this.deliverInFlight.get(job.id) === task) {
        this.deliverInFlight.delete(job.id);
      }
    });
    this.deliverInFlight.set(job.id, task);
    return await task;
  }
}
