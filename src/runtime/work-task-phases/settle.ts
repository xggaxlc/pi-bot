import type { Context } from '@earendil-works/chord/context';
import {
  readSessionAnswer,
  readSessionProviderError,
  readSessionTailState,
  sessionBusy,
} from '../session-probe.js';
import { PROVIDER_ERROR_REASON, failureCopy } from '../turn-limit.js';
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
  WorkSettleCarry,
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
  commitEmptyFinalContinue,
  reportEmptyFinalFailed,
  reportFromRun,
  sessionProbeOf,
  stopSession,
  subagentProviderErrorCopy,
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

/**
 * 工单的 `drain`：排空后带着命名失败定终态。
 *
 * 排空出来的是**本轮**的新一轮（`message_task` 打断后的插话），所以这里也可能撞上模型供应商错误。
 * 那要和未打断的 `run`（`settleCarryOf` → `failureCopy`）走同一套（D263）：把 `provider_error` 与供应商原文
 * 随 checkpoint 带进 `report`，卡片才会显示「模型服务出错：…」与「重试」；只写 `unknown` +「运行未产出结果」
 * 会把可续跑的失败洗成不可续跑（#897）。
 */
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

  const answerAfter = checkpoint.emptyContinueAfterEntryId ?? checkpoint.afterEntryId;
  const tail = await readSessionTailState(session, checkpoint.sessionConversationId, ctx, answerAfter);
  // 命名失败的优先级：`run` 随 checkpoint 带过来的 `copy`（`turn_limit` / `provider_error`）最优先，
  // 不被本轮会话里的供应商错误覆盖；没有 `copy` 才看本轮排空出来的那一次失败。
  const copy = failureCopy(checkpoint);
  // **只认本轮**（#543 P1-2 / D263）：续跑轮的会话里还留着第 0 轮的 `stopReason:'error'`，不设下界就会把上一条
  // 429 认成本轮的失败。`afterEntryId` 是续跑轮提交 `continue` 前会话的最后一条 entry，首轮会话是新的、没有下界。
  const providerError = copy
    ? ''
    : await readSessionProviderError(
        session.conversationById,
        checkpoint.sessionConversationId,
        ctx,
        answerAfter,
      );
  const failure: WorkSettleCarry = providerError
    ? { failureReason: PROVIDER_ERROR_REASON, errorText: providerError }
    : {};
  const named = copy ?? failureCopy(failure);
  if (!named && tail.kind === 'empty') {
    if (
      await commitEmptyFinalContinue(
        session,
        checkpoint,
        runtime,
        ctx,
        input,
        now,
        TASK_TIMEOUT_TEXT,
        checkpoint.afterEntryId,
        failure,
      )
    ) {
      return;
    }
    await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, checkpoint.afterEntryId, failure);
    return;
  }
  const result =
    tail.kind === 'text'
      ? tail.text
      : tail.kind === 'error'
        ? await readSessionAnswer(session, checkpoint.sessionConversationId, ctx, answerAfter)
        : '';
  // 供应商错误时即使有文本也保持 `failed`（与未打断的 `run` 同一口径）；无错误、无结果仍是 `unknown`。
  const status: WorkTerminalStatus = named ? 'failed' : result.trim() ? 'completed' : 'failed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(
      checkpoint,
      {
        status,
        result,
        error: status === 'failed' ? named?.error ?? TASK_FAILED_NO_RESULT : '',
      },
      failure,
    ),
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

  const answerAfter = checkpoint.emptyContinueAfterEntryId ?? checkpoint.afterEntryId;
  const tail = await readSessionTailState(session, checkpoint.sessionConversationId, ctx, answerAfter);
  const providerError = await readSessionProviderError(
    session.conversationById,
    checkpoint.sessionConversationId,
    ctx,
    answerAfter,
  );
  if (!providerError && tail.kind === 'empty') {
    if (
      await commitEmptyFinalContinue(
        session,
        checkpoint,
        runtime,
        ctx,
        input,
        now,
        SUBAGENT_TIMEOUT_TEXT,
        checkpoint.afterEntryId,
      )
    ) {
      return;
    }
    await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, checkpoint.afterEntryId);
    return;
  }
  const result =
    tail.kind === 'text'
      ? tail.text
      : tail.kind === 'error'
        ? await readSessionAnswer(session, checkpoint.sessionConversationId, ctx, answerAfter)
        : '';
  const status: WorkTerminalStatus = providerError || !result.trim() ? 'failed' : 'completed';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, {
      status,
      result,
      error: status === 'failed' ? subagentProviderErrorCopy(providerError) : '',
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
  if (cp.status === 'cancelled') {
    try {
      await deps.delivery.cancel(delivery);
    } catch (error) {
      log.warn(`work ${input.workId}: 取消回执没送出去`, error);
    }
  } else if (workKindPolicy(input.kind).receipt === 'owner-dm') {
    await deps.delivery.routine(delivery);
  } else {
    await deps.delivery.terminal(delivery);
  }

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
