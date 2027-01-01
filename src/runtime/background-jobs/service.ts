import path from 'node:path';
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
  LIVE_BROADCAST_THROTTLE_MS,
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
import {
  STOP_GRACE_MS,
  jobNoun,
  resolveBackgroundJobLimits,
  runCommandJobExecution,
} from './command-runner.js';
import { readBackgroundJobLogs, stopBackgroundJob, type JobControlsHost } from './controls.js';
import { buildJobLabel, deliverBackgroundJobCompletion } from './delivery.js';
import { prepareBackgroundJobExecution } from './exec-prep.js';
import { createJobLogWriter, safeUnlinkJobLog } from './log-writer.js';
import { reconcileStaleBackgroundJobs } from './reconcile.js';
import { startAcpJobImpl, type AcpJobHost } from './start-acp.js';
import { awaitSyncWindow, type SyncWindowHost } from './sync-window.js';

const log = createLogger('bg-jobs');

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

  private resolveStartLimits(input: {
    conversationId: string;
    botId: string;
    timeoutSec: number;
    waitSec?: number;
    quotaHint: string;
  }) {
    return resolveBackgroundJobLimits(this.deps.db, input);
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

    void runCommandJobExecution({
      id,
      record,
      activeJob,
      envId,
      command,
      resolvedCwd,
      execEnv,
      execEnvVars,
      inheritEnv,
      timeoutSec,
      needles,
      resolveShell: this.deps.resolveShell,
      db: this.deps.db,
      now: () => this.now(),
      isStopping: () => this.stopping,
      appendOutput: (job, chunk) => this.appendOutput(job, chunk),
      deactivate: (jobId) => {
        this.active.delete(jobId);
      },
      emitChanged: (botId, conversationId) => this.emitChanged(botId, conversationId),
      deliverCompletion: (row) => this.deliverCompletion(row),
      resolveDone,
    });

    if (waitMs === undefined) {
      return { ok: true, mode: 'backgrounded', job: record };
    }
    return await this.awaitSyncWindow(activeJob, waitMs, input.callerSignal);
  }

  /** Start one delegated external-agent job (background mode of `acp_run`). */
  async startAcpJob(input: StartAcpJobInput): Promise<StartBackgroundJobResult> {
    return await startAcpJobImpl(this.acpJobHost(), input);
  }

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

  private controlsHost(): JobControlsHost {
    return {
      db: this.deps.db,
      bgJobsDir: this.bgJobsDir,
      now: () => this.now(),
      getActive: (id) => this.active.get(id),
      deactivate: (id) => {
        this.active.delete(id);
      },
      emitChanged: (botId, conversationId) => this.emitChanged(botId, conversationId),
    };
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
    return await stopBackgroundJob(this.controlsHost(), input);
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
    const running = this.deps.db
      .listBackgroundJobs({ botId, status: 'running', limit: 200 })
      .filter((row) => createdBefore === undefined || row.createdAt < createdBefore);
    for (const row of running) {
      await this.stopJob({ id: row.id, botId, reason: 'Bot 已删除', silent: true });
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
    return readBackgroundJobLogs(this.controlsHost(), input);
  }

  /** Prunes finished jobs older than `BG_JOB_RETENTION_MS` and removes their log files. */
  pruneFinished(nowMs = this.now()): number {
    const pruned = this.deps.db.pruneFinishedBackgroundJobs(nowMs - BG_JOB_RETENTION_MS);
    for (const logPath of pruned.logPaths) {
      safeUnlinkJobLog(logPath, this.bgJobsDir);
    }
    return pruned.count;
  }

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
