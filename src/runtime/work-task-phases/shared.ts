import type { Context } from '@earendil-works/chord/context';
import type {
  EntryId,
  SettledSubmissionRecord,
} from '@earendil-works/pi-durable';
import { createLogger } from '../../log.js';
import { readSessionProgressText, readSessionProviderError, readSessionTailEntryId } from '../session-probe.js';
import {
  EMPTY_FINAL_ERROR,
  MODEL_ERROR_REASON,
  PROVIDER_ERROR_REASON,
  TURN_LIMIT_REASON,
  UNKNOWN_REASON,
  failureCopy,
  parseTurnLimitTurns,
  truncateFailureText,
} from '../turn-limit.js';
import {
  timeoutMsOf,
  toReport,
  type ReportCheckpoint,
  type RunCheckpoint,
} from '../work-phase-common.js';
import type {
  WorkDelivery,
  WorkLedgerOutcome,
  WorkLedgerWrite,
  WorkRuntime,
  WorkSessionProbe,
  WorkSettleCarry,
  WorkTaskDeps,
  WorkTaskInput,
  WorkTerminalStatus,
} from '../work-task-types.js';

export const log = createLogger('work');

/** A turn cut short by an interrupt (or a context reset) is not a failure of the work item. */
export function isInterruptedSettle(settled: SettledSubmissionRecord | undefined): boolean {
  if (!settled || settled.status !== 'unanswered' || !('reason' in settled)) return false;
  return settled.reason === 'aborted' || settled.reason === 'reset';
}

/**
 * `drain` 相位两次检查之间最长的等待：2 秒，与 `assignment.ts` / `subagent.ts` 各写一份的 `DRAIN_POLL_MS` 同一个数。
 *
 * 这里只用来排空**已经落进同一会话**的插话（`run` 的提交已经结算），不是墙钟；墙钟仍由 `startedAt` + `timeoutMin`
 * 那对字段算，超时在 `drain` 入口先判。
 */
export const WORK_DRAIN_POLL_MS = 2_000;

/** `report` 里「没有正文 / 没有原因」的两句兜底：与 `markSettled` / `upsertSubagent` 文案逐字一致。 */
export const TASK_FAILED_NO_RESULT = '运行未产出结果';
export const TASK_TIMEOUT_TEXT = '任务执行超时';
export const SUBAGENT_TIMEOUT_TEXT = '分身执行超时';
export const SUBAGENT_NO_TEXT = '分身没有产出文本';
export const EMPTY_FINAL_CONTINUE_PROMPT = '上一轮没有给出结果，请继续；已完成就写出结论。';
export { EMPTY_FINAL_ERROR };

/** 行上的 inbound 卡（display-only）：requestId 与 `assignment.ts` 逐字一致，重放不插第二条。 */
export function taskCardOpenRequestId(workId: string): string {
  return `task-card:${workId}:open`;
}

/** 只把真有的字段写进去：checkpoint / delivery 里不出现 `undefined`（落盘与 `deepEqual` 都干净）。 */
export function carryInto(target: WorkSettleCarry, source: WorkSettleCarry): void {
  if (source.failureReason !== undefined) target.failureReason = source.failureReason;
  if (source.turns !== undefined) target.turns = source.turns;
  if (source.maxTurns !== undefined) target.maxTurns = source.maxTurns;
  if (source.errorText !== undefined) target.errorText = source.errorText;
}

/**
 * `run` / `drain` → `report`：将 `sessionConversationId` 统一成 `workerConversationId`，并合并结算原因。
 */
export function reportFromRun(
  checkpoint: RunCheckpoint,
  report: { status: WorkTerminalStatus; result: string; error: string; progressText?: string },
  carry: WorkSettleCarry = {},
): ReportCheckpoint {
  const target: ReportCheckpoint = {
    workerConversationId: checkpoint.sessionConversationId,
    status: report.status,
    result: report.result,
    error: report.error,
  };
  if (report.progressText) target.progressText = report.progressText;
  if (checkpoint.dmConversationId !== undefined) target.dmConversationId = checkpoint.dmConversationId;
  carryInto(target, checkpoint);
  carryInto(target, carry);
  return target;
}

/**
 * 检测到空收尾（最后一条 assistant 既无正文也无工具调用，且非取消/超时/报错）时，
 * 持久化 `emptyAutoContinued: true` 并切回 `run` 只续一次。返回 `true` 表示已提交状态转移。
 */
export async function commitEmptyFinalContinue(
  session: WorkSessionProbe,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  input: WorkTaskInput,
  now: () => number,
  timeoutError: string,
  roundAfter?: EntryId,
  carry: WorkSettleCarry = {},
): Promise<boolean> {
  if (checkpoint.emptyAutoContinued) return false;
  if (now() - checkpoint.startedAt >= timeoutMsOf(input.timeoutMin)) {
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: timeoutError }, carry),
    );
    return true;
  }
  const continueAfter = await readSessionTailEntryId(session.conversationById, checkpoint.sessionConversationId, ctx);
  const nextCheckpoint: RunCheckpoint = {
    ...checkpoint,
    phase: 'run',
    emptyAutoContinued: true,
  };
  carryInto(nextCheckpoint, carry);
  if (roundAfter !== undefined && nextCheckpoint.afterEntryId === undefined) {
    nextCheckpoint.afterEntryId = roundAfter;
  }
  if (continueAfter !== undefined) {
    nextCheckpoint.emptyContinueAfterEntryId = continueAfter;
  }
  await runtime.commit(() => ({ status: 'running' as const, checkpoint: nextCheckpoint }), ctx);
  return true;
}

/** 自动续一次后仍为空收尾：标 `failed` + `EMPTY_FINAL_ERROR`，`result` 留空，进度文本另附。 */
export async function reportEmptyFinalFailed(
  session: WorkSessionProbe,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  roundAfter?: EntryId,
  carry: WorkSettleCarry = {},
): Promise<void> {
  const progressText = await readSessionProgressText(session, checkpoint.sessionConversationId, ctx, roundAfter);
  await toReport(
    runtime,
    ctx,
    reportFromRun(
      checkpoint,
      {
        status: 'failed',
        result: '',
        error: EMPTY_FINAL_ERROR,
        ...(progressText ? { progressText } : {}),
      },
      carry,
    ),
  );
}

/** 工单 / 分身相位的读口。没注入就是接线 bug：不静默当成「会话不忙 / 答案为空」。 */
export function sessionProbeOf(deps: WorkTaskDeps): WorkSessionProbe {
  const session = deps.session;
  if (!session?.conversationById) {
    throw new Error('app.work：任务 / 分身相位需要注入 session（conversationById 必填）');
  }
  return session;
}

/** 中止一个会话：失败只记日志，避免超时 / 取消卡住相位。 */
export async function stopSession(
  handle: { abort: (ctx: Context) => Promise<unknown> },
  ctx: Context,
  workId: string,
): Promise<void> {
  try {
    await handle.abort(ctx);
  } catch (error) {
    log.warn(`app.work: 中止 ${workId} 的执行会话失败`, error);
  }
}

/**
 * 这一轮的命名失败（D146），随 checkpoint 从 `run` 走到 `report`（仅工单使用；分身不发明 `failureReason`）。
 */
export async function settleCarryOf(
  deps: WorkTaskDeps,
  conversationId: string,
  settled: SettledSubmissionRecord | undefined,
  ctx: Context,
  after?: EntryId,
): Promise<WorkSettleCarry> {
  if (!settled || settled.status === 'done' || !('reason' in settled)) return { failureReason: '' };
  const detail = 'detail' in settled && typeof settled.detail === 'string' ? settled.detail.trim() : '';
  const carry: WorkSettleCarry = {};
  if (settled.reason === TURN_LIMIT_REASON) {
    carryInto(carry, { failureReason: TURN_LIMIT_REASON, turns: parseTurnLimitTurns(detail) });
    return carry;
  }
  const text =
    (settled.reason === MODEL_ERROR_REASON && detail ? detail : '') ||
    // `after` 是本轮的下界：续跑轮的 `provider_error` 不能被上一轮留在会话里的 429 原文认领（P1-2）。
    (await readSessionProviderError(deps.session?.conversationById, conversationId, ctx, after)) ||
    '';
  if (settled.reason === MODEL_ERROR_REASON || text) {
    carryInto(carry, { failureReason: PROVIDER_ERROR_REASON, errorText: text || undefined });
    return carry;
  }
  return { failureReason: UNKNOWN_REASON };
}

/**
 * 终态写入的字段按账本 §2.2 的「副作用」列逐个给，避免 `unused-field` 拒绝。
 */
export function terminalWriteOf(workId: string, checkpoint: ReportCheckpoint, at: number): WorkLedgerWrite {
  const base: WorkLedgerWrite = { workId, from: 'running', to: checkpoint.status, now: at };
  switch (checkpoint.status) {
    case 'completed':
      return checkpoint.notify === undefined
        ? { ...base, result: checkpoint.result }
        : { ...base, result: checkpoint.result, notify: checkpoint.notify };
    case 'timeout':
      return { ...base, result: checkpoint.result, error: checkpoint.error };
    case 'cancelled':
      return base;
    case 'failed':
    default:
      return { ...base, error: checkpoint.error, failureReason: checkpoint.failureReason || UNKNOWN_REASON };
  }
}

/**
 * 分身失败时的 `error` 文案：复用工单的 `settleCarryOf` / `failureCopy`（带 `after` 下界），
 * 但**只返回文案字符串**，不把 `failureReason` / `errorText` 写进分身 checkpoint 或账本。
 */
export async function subagentFailureError(
  deps: WorkTaskDeps,
  conversationId: string,
  settled: SettledSubmissionRecord | undefined,
  ctx: Context,
  answerAfter?: EntryId,
): Promise<string> {
  const carry = await settleCarryOf(deps, conversationId, settled, ctx, answerAfter);
  if (carry.failureReason === TURN_LIMIT_REASON) {
    const maxTurns = await deps.maxTurnsOf?.(conversationId);
    return failureCopy({ ...carry, maxTurns })?.error ?? SUBAGENT_NO_TEXT;
  }
  if (carry.failureReason === PROVIDER_ERROR_REASON) {
    return failureCopy(carry)?.error ?? SUBAGENT_NO_TEXT;
  }
  return SUBAGENT_NO_TEXT;
}

/** `drain` 已经读到的本轮供应商原文 → 与工单同源的 `error` 文案；无原文时用分身原兜底。 */
export function subagentProviderErrorCopy(providerError: string): string {
  if (!providerError) return SUBAGENT_NO_TEXT;
  return failureCopy({ failureReason: PROVIDER_ERROR_REASON, errorText: providerError })?.error ?? SUBAGENT_NO_TEXT;
}

/**
 * ACP 分身失败的 `outcome.error` 文案：ACP 错误不一定是模型供应商错误（也可能是超时或运行时异常），
 * 不套「模型服务出错：」前缀，只按 `failureCopy` 的截断口径折叠空白并限到 `FAILURE_TEXT_LIMIT`。
 */
export function subagentAcpErrorCopy(error: string | undefined): string {
  const text = (error ?? '').trim();
  return text ? truncateFailureText(text) : SUBAGENT_NO_TEXT;
}

/** 收尾：写 harness 终态。 */
export async function finish(runtime: WorkRuntime, ctx: Context, status: WorkTerminalStatus): Promise<void> {
  await runtime.commit(
    () => ({
      status: 'terminal' as const,
      outcome: { status: 'completed' as const, result: { status } },
    }),
    ctx,
  );
}

/** `WorkDelivery` 的唯一构造处：本 kind 没有的字段不出现（不是 `undefined`）。 */
export function deliveryOf(input: WorkTaskInput, workerConversationId: string, checkpoint: ReportCheckpoint): WorkDelivery {
  const delivery: WorkDelivery = {
    workId: input.workId,
    kind: input.kind,
    botId: input.botId ?? input.executorBotId ?? '',
    title: input.title,
    workerConversationId,
    status: checkpoint.status,
    result: checkpoint.result,
    error: checkpoint.error,
  };
  if (checkpoint.progressText) delivery.progressText = checkpoint.progressText;
  if (checkpoint.notify !== undefined) delivery.notify = checkpoint.notify;
  if (input.scheduleId !== undefined) delivery.scheduleId = input.scheduleId;
  if (input.runId !== undefined) delivery.runId = input.runId;
  if (input.scheduleSummary !== undefined) delivery.scheduleSummary = input.scheduleSummary;
  if (input.trigger !== undefined) delivery.trigger = input.trigger;
  if (input.fromBotId !== undefined) delivery.fromBotId = input.fromBotId;
  if (input.originConversationId !== undefined) delivery.originConversationId = input.originConversationId;
  if (input.parentConversationId !== undefined) delivery.parentConversationId = input.parentConversationId;
  if (checkpoint.dmConversationId !== undefined) delivery.dmConversationId = checkpoint.dmConversationId;
  carryInto(delivery, checkpoint);
  return delivery;
}

/** `apply(queued→running)` 的结果：命中或行已经是 `running`（重放）；其它状态拒绝继续。 */
export function requireRunning(outcome: WorkLedgerOutcome, workId: string): void {
  if (outcome.applied || outcome.rejection?.status === 'running') return;
  throw new Error(
    `app.work：${workId} 没有从 queued 进 running（行是 ${String(outcome.rejection?.status ?? '未知')}），不跑这一轮`,
  );
}

/** 行还没 `running` 就把 `open` 失败写成 `failed`（`queued→failed` / `running→failed`）。 */
export function failOpen(deps: WorkTaskDeps, workId: string, error: string, at: number): void {
  const base: Omit<WorkLedgerWrite, 'from'> = {
    workId,
    to: 'failed',
    now: at,
    progress: '失败（open 阶段）',
    error,
    failureReason: UNKNOWN_REASON,
  };
  const outcome = deps.apply({ ...base, from: 'queued' });
  if (!outcome.applied && outcome.rejection?.status === 'running') deps.apply({ ...base, from: 'running' });
}

/** 错误文案：`Error.message` 优先，其余原样 `String()`。 */
export function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  const text = String(error);
  return text.trim() === '' ? '未知错误' : text;
}

