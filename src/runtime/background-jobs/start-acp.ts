import path from 'node:path';
import type { BackgroundJobRecord, BackgroundJobStatus } from '../../contracts/background-jobs.js';
import { redactWithNeedles } from '../../domain/secrets.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import { buildJobLabel } from './delivery.js';
import { collectBackgroundJobNeedles } from './exec-prep.js';
import { createJobLogWriter } from './log-writer.js';
import {
  newBackgroundJobId,
  type ActiveJob,
  type BackgroundJobServiceDeps,
  type StartAcpJobInput,
  type StartBackgroundJobResult,
} from './types.js';

const log = createLogger('bg-jobs');

/** `command` column keeps only a display summary: `acp:<agent> <prompt first line, cut at 120 chars>`. */
const ACP_COMMAND_PROMPT_HEAD_MAX = 120;

/** What {@link startAcpJobImpl} needs back from `BackgroundJobService` (which owns the live handle map). */
export interface AcpJobHost {
  readonly deps: BackgroundJobServiceDeps;
  readonly bgJobsDir: string;
  now(): number;
  isStopping(): boolean;
  resolveStartLimits(input: {
    conversationId: string;
    botId: string;
    timeoutSec: number;
    waitSec?: number;
    quotaHint: string;
  }): { ok: true; timeoutSec: number; waitMs?: number } | { ok: false; code: string; message: string };
  emitChanged(botId: string, conversationId: string): void;
  appendOutput(activeJob: ActiveJob, chunk: string): void;
  activate(activeJob: ActiveJob): void;
  deactivate(id: string): void;
  awaitSyncWindow(
    activeJob: ActiveJob,
    waitMs: number,
    callerSignal?: AbortSignal,
  ): Promise<StartBackgroundJobResult>;
  deliverCompletion(row: BackgroundJobRecord): Promise<void>;
}

/**
 * Start one delegated external-agent job (the `background` / `waitSec` mode of `acp_run`).
 *
 * Shares quota, log writer, record/emit/stop/delivery with `BackgroundJobService.startJob`; the difference is what
 * runs: there is no command line and no PID, only `run()` under a service-owned `AbortController` (a tool call's own
 * signal is never the job's lifetime). `command` is a display summary this function builds from `promptHead`, so the
 * full prompt never reaches the DB.
 */
export async function startAcpJobImpl(
  host: AcpJobHost,
  input: StartAcpJobInput,
): Promise<StartBackgroundJobResult> {
  if (host.isStopping()) {
    return { ok: false, code: 'stopping', message: '服务正在停止，无法启动新的外部智能体任务。' };
  }
  if (!input.agentId.trim()) {
    return { ok: false, code: 'invalid_agent', message: '参数错误：agent 不能为空。' };
  }
  if (input.callerSignal?.aborted) {
    return { ok: true, mode: 'aborted' };
  }

  const limits = host.resolveStartLimits({
    conversationId: input.conversationId,
    botId: input.botId,
    timeoutSec: input.timeoutSec,
    waitSec: input.waitSec,
    quotaHint: '请等待完成或先终止不需要的任务。',
  });
  if (limits.ok === false) return limits;
  const { timeoutSec, waitMs } = limits;

  const now = host.now();
  // A delegated agent always runs where the platform runs: `env_id='local'`, no remote execution environment.
  const envId = 'local';
  // ACP jobs only need the redaction needles and the cwd: calling prepareBackgroundJobExecution here would
  // build an unused ExecutionEnv and, with PI_BOT_SHELL_ISOLATION=1, seed .gitconfig/.ssh into any project
  // directory acp_run points at. ACP runs in-process; it never spawns a shell.
  const resolvedCwd = input.cwd || process.cwd();
  const needles = collectBackgroundJobNeedles({ botId: input.botId, nowMs: now });

  const id = newBackgroundJobId();
  const logPath = path.join(host.bgJobsDir, `${id}.log`);
  // 只留首行：`command` 是展示摘要，完整 prompt 不落库。
  const promptHead = (input.promptHead.split(/\r?\n/, 1)[0] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ACP_COMMAND_PROMPT_HEAD_MAX);
  const command = redactWithNeedles(`acp:${input.agentId}${promptHead ? ` ${promptHead}` : ''}`, needles);
  const label = buildJobLabel(input.label, command, needles);
  let logWriter: ReturnType<typeof createJobLogWriter>;
  try {
    logWriter = createJobLogWriter(logPath, needles, { rootDir: host.bgJobsDir });
  } catch (error) {
    return {
      ok: false,
      code: 'log_init_failed',
      message: `无法创建外部智能体任务日志文件：${errorMessage(error)}`,
    };
  }

  const record = host.deps.db.insertBackgroundJob({
    id,
    botId: input.botId,
    conversationId: input.conversationId,
    kind: 'acp',
    acpAgent: input.agentId,
    label,
    command,
    envId,
    cwd: resolvedCwd,
    daemon: false,
    notifyOnExit: input.notifyOnExit,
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
  host.activate(activeJob);
  host.emitChanged(record.botId, record.conversationId);

  void (async () => {
    let status: Exclude<BackgroundJobStatus, 'running'> = 'failed';
    let errText = '';
    let sessionId = '';
    let stopReason = '';
    const onOutput = (chunk: string) => host.appendOutput(activeJob, chunk);
    const onSessionId = (sid: string) => {
      const trimmed = typeof sid === 'string' ? sid.trim() : '';
      if (!trimmed || trimmed === sessionId) return;
      sessionId = trimmed;
      // Persist the moment it is known: a job that dies mid-flight should still say which session it ran in.
      host.deps.db.updateBackgroundJobAcpSession(id, trimmed);
      activeJob.record.acpSessionId = trimmed;
      host.emitChanged(activeJob.record.botId, activeJob.record.conversationId);
    };
    try {
      onOutput(`[acp] agent=${input.agentId} cwd=${resolvedCwd}\n`);
      const res = await input.run({ signal: abort.signal, onOutput, onSessionId });
      if (res.sessionId) onSessionId(res.sessionId);
      stopReason = res.stopReason ?? '';
      if (activeJob.cancelRequested) {
        status = 'cancelled';
        errText = activeJob.cancelReason || '已手动终止';
      } else if (host.isStopping()) {
        status = 'interrupted';
        errText = '服务正在停止，外部智能体任务已中断';
      } else {
        status = res.status;
        errText = redactWithNeedles(res.error ?? '', needles);
      }
    } catch (error) {
      if (activeJob.cancelRequested) {
        status = 'cancelled';
        errText = activeJob.cancelReason || '已手动终止';
      } else if (host.isStopping()) {
        status = 'interrupted';
        errText = '服务正在停止，外部智能体任务已中断';
      } else {
        status = 'failed';
        errText = redactWithNeedles(errorMessage(error), needles);
      }
    } finally {
      if (activeJob.progressTimer) {
        clearTimeout(activeJob.progressTimer);
        activeJob.progressTimer = undefined;
      }
      // Footer goes to the log before the writer closes: it is the one line that says where to continue.
      try {
        activeJob.logWriter.push(
          `[acp] status=${status} sessionId=${sessionId || '-'} stopReason=${stopReason || status}\n`,
        );
      } catch {
        // A full / closed log must never change the job outcome.
      }
      activeJob.logWriter.close();
      const { outputBytes } = activeJob.logWriter.stats();
      const tailPreview = activeJob.logWriter.tailPreview();
      const finishedAt = host.now();
      host.deps.db.finishBackgroundJob(id, {
        status,
        exitCode: null,
        outputBytes,
        tailPreview,
        error: errText,
        finishedAt,
      });
      activeJob.settled = true;
      host.deactivate(id);
      const settledRow = host.deps.db.getBackgroundJob(id) ?? {
        ...record,
        acpSessionId: sessionId || record.acpSessionId,
        status,
        outputBytes,
        tailPreview,
        error: errText,
        finishedAt,
      };
      host.emitChanged(settledRow.botId, settledRow.conversationId);

      // No `daemon` for delegated agents: wake on every settled state except a deliberate cancel.
      const shouldWake =
        !host.isStopping() &&
        !activeJob.syncWaiting &&
        !activeJob.silentStop &&
        settledRow.notifyOnExit &&
        status !== 'cancelled';
      if (shouldWake) {
        void host.deliverCompletion(settledRow).catch((err) => {
          log.warn(`deliverCompletion failed for ${id}`, err);
        });
      }
      resolveDone(settledRow);
    }
  })();

  if (waitMs === undefined) {
    return { ok: true, mode: 'backgrounded', job: record };
  }

  return await host.awaitSyncWindow(activeJob, waitMs, input.callerSignal);
}
