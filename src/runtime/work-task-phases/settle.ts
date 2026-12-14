import type { Context } from '@earendil-works/chord/context';
import {
  readSessionAnswer,
  readSessionProviderError,
  sessionBusy,
} from '../session-probe.js';
import { failureCopy } from '../turn-limit.js';
import { workKindPolicy } from '../work-kind.js';
import {
  timeoutMsOf,
  toReport,
  type ReportCheckpoint,
  type RunCheckpoint,
  type WorkPhaseEnv,
} from '../work-phase-common.js';
import type {
  WorkRuntime,
  WorkSessionProbe,
  WorkTaskCheckpoint,
  WorkTaskDeps,
  WorkTaskInput,
  WorkTerminalStatus,
} from '../work-task-types.js';
import {
  log,
  WORK_DRAIN_POLL_MS,
  TASK_FAILED_NO_RESULT,
  TASK_TIMEOUT_TEXT,
  SUBAGENT_TIMEOUT_TEXT,
  reportFromRun,
  sessionProbeOf,
  stopSession,
  terminalWriteOf,
  finish,
  deliveryOf,
} from './shared.js';

/**
 * `drain` 入口共用的墙钟超时与会话忙碌检查；返回 `undefined` 表示已转入 `report` 或继续睡眠。
 */
async function drainWaitOrTimeout(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
  timeoutError: string,
): Promise<WorkSessionProbe | undefined> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  if (now() - checkpoint.startedAt >= timeoutMsOf(input.timeoutMin)) {
    deps.releaseApprovals?.(conversationId);
    const handle = await session.conversationById(conversationId);
    if (handle) await stopSession(handle, ctx, input.workId);
    await toReport(runtime, ctx, reportFromRun(checkpoint, { status: 'timeout', result: '', error: timeoutError }));
    return undefined;
  }
  if ((await sessionBusy(session, conversationId)) || deps.hasPendingApprovals?.(conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, checkpoint, ctx);
    return undefined;
  }
  return session;
}

/** 工单的 `drain`：排空后带着命名失败定终态。 */
async function drainAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = await drainWaitOrTimeout(deps, input, checkpoint, runtime, ctx, now, TASK_TIMEOUT_TEXT);
  if (!session) return;

  const result = await readSessionAnswer(session, checkpoint.sessionConversationId, ctx);
  const providerError = await readSessionProviderError(
    session.conversationById,
    checkpoint.sessionConversationId,
    ctx,
  );
  const copy = failureCopy(checkpoint);
  const status: WorkTerminalStatus = copy || providerError ? 'failed' : result.trim() ? 'completed' : 'failed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? copy?.error ?? TASK_FAILED_NO_RESULT : '',
    }),
  );
}

/** 分身的 `drain`：排空后只看文本定终态。 */
async function drainSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  deps.ensureSubagentRunning?.(input.workId, runtime.taskId, checkpoint.sessionConversationId);
  const session = await drainWaitOrTimeout(deps, input, checkpoint, runtime, ctx, now, SUBAGENT_TIMEOUT_TEXT);
  if (!session) return;

  const result = await readSessionAnswer(session, checkpoint.sessionConversationId, ctx);
  const providerError = await readSessionProviderError(
    session.conversationById,
    checkpoint.sessionConversationId,
    ctx,
  );
  const status: WorkTerminalStatus = providerError || !result.trim() ? 'failed' : 'completed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? '分身没有产出文本' : '',
    }),
  );
}

/**
 * `drain` 相位入口：排空同一会话收到的 steer / followUp 插话（定时运行不经过 `drain`）。
 */
export async function drainPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  const policy = workKindPolicy(input.kind);
  if (policy.session === 'executor-task') {
    await drainAssignment(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  if (policy.session === 'self-subagent') {
    await drainSubagent(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  throw new Error(`app.work：${String(input.kind)} 没有 drain 相位（定时任务的执行没有插话要排空）`);
}

/**
 * `report` 相位入口：通过 `deps.apply` CAS 写入终态、按回执策略交付、并完成 harness 任务。
 */
export async function reportPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  cp: ReportCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  const outcome = deps.apply(terminalWriteOf(input.workId, cp, now()));
  const alreadyTarget = outcome.rejection?.status === cp.status;
  if (!outcome.applied && !alreadyTarget) {
    log.warn(
      `work ${input.workId}: 终态 ${cp.status} 没写进去（行的状态是 ${outcome.rejection?.status ?? '未知'}），这次不回执`,
    );
    await finish(runtime, ctx, cp.status);
    return;
  }

  const delivery = deliveryOf(input, cp.workerConversationId, cp);
  if (workKindPolicy(input.kind).receipt === 'owner-dm') await deps.delivery.routine(delivery);
  else await deps.delivery.terminal(delivery);

  await finish(runtime, ctx, cp.status);
}

/**
 * `abort` 处理器：中止执行会话、CAS 写入 `cancelled`、发送 display-only 取消回执，并标记 harness aborted。
 */
export async function abortPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  cp: WorkTaskCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  const at = now();
  const workerCid =
    'workerConversationId' in cp
      ? cp.workerConversationId
      : 'sessionConversationId' in cp
        ? cp.sessionConversationId
        : undefined;

  if (workerCid !== undefined) {
    try {
      await deps.abortWorker(workerCid, ctx);
    } catch (error) {
      log.warn(`work ${input.workId}: 中止执行会话 ${workerCid} 失败`, error);
    }
  }

  let outcome = deps.apply({ workId: input.workId, from: 'running', to: 'cancelled', now: at });
  if (!outcome.applied && outcome.rejection?.status === 'queued') {
    outcome = deps.apply({ workId: input.workId, from: 'queued', to: 'cancelled', now: at });
  }

  const alreadyCancelled = outcome.rejection?.status === 'cancelled';
  if (outcome.applied || alreadyCancelled) {
    try {
      await deps.delivery.cancel(
        deliveryOf(input, workerCid ?? '', {
          workerConversationId: workerCid ?? '',
          status: 'cancelled',
          result: '',
          error: '',
          ...('dmConversationId' in cp && cp.dmConversationId !== undefined
            ? { dmConversationId: cp.dmConversationId }
            : {}),
        }),
      );
    } catch (error) {
      log.warn(`work ${input.workId}: 取消回执没送出去`, error);
    }
  }

  await runtime.commit(
    () => ({
      status: 'terminal' as const,
      outcome: { status: 'aborted' as const, reason: 'cancelled', result: { status: 'cancelled' as const } },
    }),
    ctx,
  );
}
