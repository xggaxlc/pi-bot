import type { BackgroundJobRecord, BackgroundJobStatus } from '../../contracts/background-jobs.js';
import { redactWithNeedles } from '../../domain/secrets.js';
import { createLogger } from '../../log.js';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { isLocalEnvId } from '../conversation-env.js';
import { errorMessage } from '../errors.js';
import {
  executeLocalBackgroundCommand,
  isRemoteConnectionLost,
  resolveLocalBackgroundShell,
} from './local-exec.js';
import {
  ACP_JOB_STOP_GRACE_MS,
  BG_JOB_MAX_TIMEOUT_SEC,
  BG_JOB_MAX_WAIT_SEC,
  MAX_RUNNING_BG_JOBS_PER_BOT,
  MAX_RUNNING_BG_JOBS_PER_CONVERSATION,
  type ActiveJob,
  type BackgroundJobServiceDeps,
} from './types.js';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';

const log = createLogger('bg-jobs');
const bgCtx: Context = BACKGROUND_CONTEXT;

export const STOP_GRACE_MS = 3500;

export function jobNoun(kind: BackgroundJobRecord['kind'] | undefined): string {
  return kind === 'acp' ? '外部智能体任务' : '后台命令';
}

/**
 * Timeout / `waitSec` / per-conversation & per-bot quota checks shared by shell and delegated-agent jobs.
 */
export function resolveBackgroundJobLimits(
  db: BackgroundJobServiceDeps['db'],
  input: {
    conversationId: string;
    botId: string;
    timeoutSec: number;
    waitSec?: number;
    quotaHint: string;
  },
): { ok: true; timeoutSec: number; waitMs?: number } | { ok: false; code: string; message: string } {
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

  const convRunning = db.countRunningBackgroundJobs({ conversationId: input.conversationId });
  if (convRunning >= MAX_RUNNING_BG_JOBS_PER_CONVERSATION) {
    return {
      ok: false,
      code: 'quota_exceeded',
      message: `当前对话已有 ${convRunning} 个运行中的后台命令/外部智能体任务（合计上限 ${MAX_RUNNING_BG_JOBS_PER_CONVERSATION}），${input.quotaHint}`,
    };
  }
  const botRunning = db.countRunningBackgroundJobs({ botId: input.botId });
  if (botRunning >= MAX_RUNNING_BG_JOBS_PER_BOT) {
    return {
      ok: false,
      code: 'quota_exceeded',
      message: `当前 Bot 已有 ${botRunning} 个运行中的后台命令/外部智能体任务（合计，全局上限 ${MAX_RUNNING_BG_JOBS_PER_BOT}），请稍后再试或先终止部分任务。`,
    };
  }

  return { ok: true, timeoutSec, waitMs };
}

export interface RunCommandJobExecInput {
  id: string;
  record: BackgroundJobRecord;
  activeJob: ActiveJob;
  envId: string;
  command: string;
  resolvedCwd: string;
  execEnv: { exec: typeof NodeExecutionEnv.prototype.exec };
  execEnvVars?: Record<string, string>;
  inheritEnv: boolean;
  timeoutSec: number;
  needles: string[];
  resolveShell?: BackgroundJobServiceDeps['resolveShell'];
  db: BackgroundJobServiceDeps['db'];
  now: () => number;
  isStopping: () => boolean;
  appendOutput: (activeJob: ActiveJob, chunk: string) => void;
  deactivate: (id: string) => void;
  emitChanged: (botId: string, conversationId: string) => void;
  deliverCompletion: (row: BackgroundJobRecord) => Promise<void>;
  resolveDone: (row: BackgroundJobRecord) => void;
}

export async function runCommandJobExecution(input: RunCommandJobExecInput): Promise<void> {
  const {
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
  } = input;
  const execContext = withAbortSignal(activeJob.abort.signal, bgCtx);
  let status: Exclude<BackgroundJobStatus, 'running'> = 'failed';
  let exitCode: number | null = null;
  let errText = '';
  try {
    const onOutput = (chunk: string) => input.appendOutput(activeJob, chunk);

    const resolveShell = input.resolveShell ?? resolveLocalBackgroundShell;
    const shell =
      isLocalEnvId(envId) && execEnv instanceof NodeExecutionEnv ? resolveShell() : null;
    if (shell !== null && shell.path === null) {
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
          signal: activeJob.abort.signal,
          onSpawn: (pid, identity) => {
            activeJob.record.pid = pid;
            activeJob.record.pidIdentity = identity;
            input.db.updateBackgroundJobPid(id, pid, identity);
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
    } else if (input.isStopping()) {
      status = 'interrupted';
      errText = '服务正在停止，后台命令已中断';
    } else if (res.ok === false) {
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
    } else if (input.isStopping()) {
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
    const finishedAt = input.now();
    input.db.finishBackgroundJob(id, {
      status,
      exitCode,
      outputBytes,
      tailPreview,
      error: errText,
      finishedAt,
    });
    activeJob.settled = true;
    input.deactivate(id);
    const settledRow = input.db.getBackgroundJob(id) ?? {
      ...record,
      status,
      exitCode,
      outputBytes,
      tailPreview,
      error: errText,
      finishedAt,
    };
    input.emitChanged(settledRow.botId, settledRow.conversationId);

    const shouldWake =
      !input.isStopping() &&
      !activeJob.syncWaiting &&
      !activeJob.silentStop &&
      settledRow.notifyOnExit &&
      (settledRow.daemon ? status === 'failed' || status === 'timeout' : status !== 'cancelled');
    if (shouldWake) {
      void input.deliverCompletion(settledRow).catch((err) => {
        log.warn(`deliverCompletion failed for ${id}`, err);
      });
    }
    input.resolveDone(settledRow);
  }
}

export function stopGraceMsForKind(kind: BackgroundJobRecord['kind'] | undefined): number {
  return kind === 'acp' ? ACP_JOB_STOP_GRACE_MS : STOP_GRACE_MS;
}
