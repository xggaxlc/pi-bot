/**
 * `app.work` v1 的相位执行器与共享辅助函数（`open` / `await` / `run` / `drain` / `report` / `abort`）。
 *
 * 从 [work-task.ts](./work-task.ts) 拆出，保持状态机入口与类型契约精简。
 *
 * 约定与不变量：
 * - 等待定时运行只用调用方注入的 `sleepSlice`（5 秒 `sleepUntil` 切片）；工单 / 分身等待只走
 *   `session-probe.ts` 的 `waitBoundedOfWorkOrder` / `waitBoundedOfSubagent`。本文件绝不出现定时赛跑调用。
 * - 终态只有 `deps.apply` 一条写口；回执只走 `deps.delivery.*`。
 */
import type { Context } from '@earendil-works/chord/context';
import type { EntryId, SettledSubmissionRecord } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import {
  readSessionAnswer,
  readSessionProviderError,
  readSessionTailEntryId,
  sessionBusy,
  waitBoundedOfSubagent,
  waitBoundedOfWorkOrder,
} from './session-probe.js';
import {
  MODEL_ERROR_REASON,
  PROVIDER_ERROR_REASON,
  TURN_LIMIT_REASON,
  UNKNOWN_REASON,
  failureCopy,
  parseTurnLimitTurns,
} from './turn-limit.js';
import { assignRequestId, subagentSpecRequestId, taskContinueRequestId } from './work-ids.js';
import { workKindPolicy } from './work-kind.js';
import {
  requireText,
  timeoutMsOf,
  timeoutTextOf,
  toReport,
  type AwaitCheckpoint,
  type ReportCheckpoint,
  type RunCheckpoint,
  type WorkPhaseEnv,
} from './work-phase-common.js';
import { awaitPhase, openRoutine, renderRoutineExecutionPrompt, routineExecRequestId } from './work-phase-routine.js';
import type {
  WorkDelivery,
  WorkLedgerOutcome,
  WorkLedgerWrite,
  WorkRuntime,
  WorkSessionProbe,
  WorkSettleCarry,
  WorkTaskCheckpoint,
  WorkTaskDeps,
  WorkTaskInput,
  WorkTerminalStatus,
} from './work-task-types.js';
import { taskCardModelMessage } from './task-card-context.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';

export { awaitPhase, renderRoutineExecutionPrompt, routineExecRequestId };
export {
  requireText,
  timeoutMsOf,
  timeoutTextOf,
  toReport,
  type AwaitCheckpoint,
  type ReportCheckpoint,
  type RunCheckpoint,
  type WorkPhaseEnv,
};

const log = createLogger('work');

/**
 * `drain` 相位两次检查之间最长的等待：2 秒，与 `assignment.ts` / `subagent.ts` 各写一份的 `DRAIN_POLL_MS` 同一个数。
 *
 * 这里只用来排空**已经落进同一会话**的插话（`run` 的提交已经结算），不是墙钟；墙钟仍由 `startedAt` + `timeoutMin`
 * 那对字段算，超时在 `drain` 入口先判。
 */
export const WORK_DRAIN_POLL_MS = 2_000;

/** `report` 里「没有正文 / 没有原因」的两句兜底：与 `markSettled` / `upsertSubagent` 文案逐字一致。 */
const TASK_FAILED_NO_RESULT = '运行未产出结果';
const TASK_TIMEOUT_TEXT = '任务执行超时';
const SUBAGENT_TIMEOUT_TEXT = '分身执行超时';

/** 行上的 inbound 卡（display-only）：requestId 与 `assignment.ts` 逐字一致，重放不插第二条。 */
function taskCardOpenRequestId(workId: string): string {
  return `task-card:${workId}:open`;
}

/** 只把真有的字段写进去：checkpoint / delivery 里不出现 `undefined`（落盘与 `deepEqual` 都干净）。 */
function carryInto(target: WorkSettleCarry, source: WorkSettleCarry): void {
  if (source.failureReason !== undefined) target.failureReason = source.failureReason;
  if (source.turns !== undefined) target.turns = source.turns;
  if (source.maxTurns !== undefined) target.maxTurns = source.maxTurns;
  if (source.errorText !== undefined) target.errorText = source.errorText;
}

/**
 * `run` / `drain` → `report`：将 `sessionConversationId` 统一成 `workerConversationId`，并合并结算原因。
 */
function reportFromRun(
  checkpoint: RunCheckpoint,
  report: { status: WorkTerminalStatus; result: string; error: string },
  carry: WorkSettleCarry = {},
): ReportCheckpoint {
  const target: ReportCheckpoint = {
    workerConversationId: checkpoint.sessionConversationId,
    status: report.status,
    result: report.result,
    error: report.error,
  };
  if (checkpoint.dmConversationId !== undefined) target.dmConversationId = checkpoint.dmConversationId;
  carryInto(target, checkpoint);
  carryInto(target, carry);
  return target;
}

/** 工单 / 分身相位的读口。没注入就是接线 bug：不静默当成「会话不忙 / 答案为空」。 */
function sessionProbeOf(deps: WorkTaskDeps): WorkSessionProbe {
  const session = deps.session;
  if (!session?.conversationById) {
    throw new Error('app.work：任务 / 分身相位需要注入 session（conversationById 必填）');
  }
  return session;
}

/** 中止一个会话：失败只记日志，避免超时 / 取消卡住相位。 */
async function stopSession(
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
async function settleCarryOf(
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
function terminalWriteOf(workId: string, checkpoint: ReportCheckpoint, at: number): WorkLedgerWrite {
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

/** 收尾：写 harness 终态。 */
async function finish(runtime: WorkRuntime, ctx: Context, status: WorkTerminalStatus): Promise<void> {
  await runtime.commit(
    () => ({
      status: 'terminal' as const,
      outcome: { status: 'completed' as const, result: { status } },
    }),
    ctx,
  );
}

/** `WorkDelivery` 的唯一构造处：本 kind 没有的字段不出现（不是 `undefined`）。 */
function deliveryOf(input: WorkTaskInput, workerConversationId: string, checkpoint: ReportCheckpoint): WorkDelivery {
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
function requireRunning(outcome: WorkLedgerOutcome, workId: string): void {
  if (outcome.applied || outcome.rejection?.status === 'running') return;
  throw new Error(
    `app.work：${workId} 没有从 queued 进 running（行是 ${String(outcome.rejection?.status ?? '未知')}），不跑这一轮`,
  );
}

/** 行还没 `running` 就把 `open` 失败写成 `failed`（`queued→failed` / `running→failed`）。 */
function failOpen(deps: WorkTaskDeps, workId: string, error: string, at: number): void {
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
function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  const text = String(error);
  return text.trim() === '' ? '未知错误' : text;
}

/**
 * 计算 `app.work` 的初始 checkpoint：续跑轮直接从 `run` 起，其余一律从 `open` 起。
 */
export function initialCheckpoint(input: WorkTaskInput, now: () => number): WorkTaskCheckpoint {
  if (input.resume !== true) return { phase: 'open' };
  if (input.kind !== 'assignment') {
    throw new Error(`app.work：只有任务有续跑轮（收到 resume=true 的 ${String(input.kind)}）`);
  }
  const checkpoint: RunCheckpoint = {
    phase: 'run',
    sessionConversationId: requireText(input, 'sessionConversationId'),
    startedAt: now(),
    failureReason: '',
  };
  if (input.dmConversationId !== undefined) checkpoint.dmConversationId = input.dmConversationId;
  return checkpoint;
}

/**
 * 工单的首轮 `open`：建工单会话、`apply(queued→running)`、写执行方 dm 的 display-only inbound 卡，进 `run`。
 */
async function openAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const executorBotId = requireText(input, 'executorBotId');
  const fromBotId = requireText(input, 'fromBotId');
  const ensureDm = deps.ensureDm;
  if (!ensureDm) throw new Error('app.work：任务 open 需要注入 ensureDm（执行方 dm）');

  const dmConversationId = (await ensureDm(executorBotId)).conversationId;
  const created = await deps.createWorker({
    botId: executorBotId,
    workId,
    kind: 'assignment',
    title: input.title,
    runtimeTaskId: runtime.taskId,
  });
  const startedAt = now();
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId: created.conversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );

  const checkpoint: RunCheckpoint = {
    phase: 'run',
    sessionConversationId: created.conversationId,
    dmConversationId,
    startedAt,
    failureReason: '',
  };
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
  deps.boardStarted?.(workId);

  try {
    const dm = await runtime.conversation(conversationIdOf(dmConversationId), ctx);
    if (!dm) return;
    const at = now();
    await dm.submit(
      {
        type: 'write',
        requestId: taskCardOpenRequestId(workId),
        entry: {
          kind: 'app.task-card',
          data: {
            taskId: workId,
            from: fromBotId,
            to: executorBotId,
            title: input.title,
            status: 'running',
            direction: 'inbound',
            at,
          },
          model: taskCardModelMessage({
            direction: 'inbound',
            phase: 'open',
            taskId: workId,
            title: input.title,
            peerBotId: fromBotId,
            peerBotName: deps.botNameOf?.(fromBotId),
            status: 'running',
            at,
          }),
        },
      },
      ctx,
    );
  } catch (error) {
    log.warn(`app.work: 任务 ${workId} 的 inbound 卡没写进去`, error);
  }
}

async function commitSubagentRunning(
  deps: WorkTaskDeps,
  runtime: WorkRuntime,
  ctx: Context,
  workId: string,
  sessionConversationId: string,
  startedAt: number,
): Promise<void> {
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );
  deps.ensureSubagentRunning?.(workId, runtime.taskId, sessionConversationId);
  const checkpoint: RunCheckpoint = { phase: 'run', sessionConversationId, startedAt };
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
}

/**
 * 分身的 `open`：续用轮检查旧会话并补 `queued→running`；首轮新建会话并进 `run`。
 */
async function openSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const reused = (input.reusedConversationId ?? '').trim();
  if (reused !== '') {
    const existing = await sessionProbeOf(deps).conversationById(reused);
    if (!existing) {
      failOpen(deps, workId, '会话已经不在了', now());
      throw new Error(`分身会话已经不在了: ${reused}`);
    }
    if (input.model !== undefined || input.thinkingLevel !== undefined) {
      await deps.reconfigureWorker?.({
        conversationId: reused,
        model: input.model,
        thinkingLevel: input.thinkingLevel,
      });
    }
    await commitSubagentRunning(deps, runtime, ctx, workId, reused, now());
    return;
  }

  const created = await deps.createWorker({
    botId: requireText(input, 'botId'),
    workId,
    kind: 'subagent',
    title: input.title,
    runtimeTaskId: runtime.taskId,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
  });
  await commitSubagentRunning(deps, runtime, ctx, workId, created.conversationId, now());
}

/**
 * `open` 相位入口：按 `workKindPolicy` 分发到工单 / 分身 / 定时运行，失败时把看板行写成 `failed`。
 */
export async function openPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  try {
    const policy = workKindPolicy(input.kind);
    if (policy.session === 'executor-task') await openAssignment(deps, input, runtime, ctx, now);
    else if (policy.session === 'self-subagent') await openSubagent(deps, input, runtime, ctx, now);
    else await openRoutine(deps, input, runtime, ctx, now);
  } catch (error) {
    failOpen(deps, input.workId, errorMessageOf(error), now());
    throw error;
  }
}

/** 工单这一轮结算之后：墙钟超时 → `drain`（会话还忙）→ `report`。 */
async function settleAssignmentRun(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  session: WorkSessionProbe,
  handle: { abort: (ctx: Context) => Promise<unknown> },
  waited: { timedOut: boolean; settled?: SettledSubmissionRecord },
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
  after?: EntryId,
): Promise<void> {
  const conversationId = checkpoint.sessionConversationId;
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: TASK_TIMEOUT_TEXT }),
    );
    return;
  }

  const carry = await settleCarryOf(deps, conversationId, waited.settled, ctx, after);
  const maxTurns = carry.failureReason === TURN_LIMIT_REASON ? await deps.maxTurnsOf?.(conversationId) : undefined;
  const next: WorkSettleCarry = {};
  carryInto(next, carry);
  if (maxTurns !== undefined) next.maxTurns = maxTurns;

  if ((await sessionBusy(session, conversationId)) || deps.hasPendingApprovals?.(conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, { ...checkpoint, ...next, phase: 'drain' }, ctx);
    return;
  }

  const result = await readSessionAnswer(session, conversationId, ctx);
  const status: WorkTerminalStatus = waited.settled?.status === 'done' ? 'completed' : 'failed';
  const copy = status === 'failed' ? failureCopy({ ...carry, maxTurns }) : undefined;
  await toReport(
    runtime,
    ctx,
    reportFromRun(
      checkpoint,
      { status, result, error: status === 'failed' ? copy?.error ?? TASK_FAILED_NO_RESULT : '' },
      next,
    ),
  );
}

/** 工单的 `run`：注册 driver、提交 spec 或 continue、`waitBounded`，`finally` 注销 driver。 */
async function runAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  let registered = false;
  try {
    const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
    if (!handle) throw new Error(`任务会话丢失: ${conversationId}`);
    deps.driver?.(conversationId, input.workId, true);
    registered = true;

    const executorBotId = input.executorBotId ?? '';
    if (executorBotId && deps.isAcpBot?.(executorBotId) && deps.runAcpAssignment) {
      const fromBotId = requireText(input, 'fromBotId');
      const spec = input.resume === true ? '' : requireText(input, 'spec');
      if (input.resume !== true) {
        await handle.submit(
          {
            type: 'write',
            requestId: assignRequestId(input.workId),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: fromBotId,
                to: executorBotId,
                text: spec,
                direction: 'request',
                taskId: input.workId,
                at: now(),
              },
            },
          },
          ctx,
        );
      }
      const modelPrompt =
        input.resume === true
          ? '请继续完成上一轮未完成的任务。'
          : renderPrompt('events/task-spec', {
              task: { fromBotId, id: input.workId, spec: neutralizeIdentityPrefixes(spec) },
            });
      const remainingMs = Math.max(1, timeoutMsOf(input.timeoutMin) - (now() - checkpoint.startedAt));
      const outcome = await deps.runAcpAssignment({
        conversationId,
        botId: executorBotId,
        workId: input.workId,
        fromBotId,
        spec: modelPrompt,
        title: input.title,
        timeoutMs: remainingMs,
        startedAt: checkpoint.startedAt,
        resume: input.resume,
        signal: ctx.abortSignal,
      });
      if (ctx.abortSignal?.aborted || outcome.status === 'cancelled') {
        return;
      }
      // 与分身分支（同上）同一个口径：`completed` 必须有正文。ACP 智能体跑完了却一个字没产出的，是 failed，
      // 不是一条空的「已完成」——落到回执上就是一句可以照做的「没有产出文本」。
      const status: WorkTerminalStatus =
        outcome.status === 'completed' && outcome.text.trim()
          ? 'completed'
          : outcome.status === 'timeout'
            ? 'timeout'
            : 'failed';
      await toReport(
        runtime,
        ctx,
        reportFromRun(checkpoint, {
          status,
          result: status === 'completed' ? outcome.text : '',
          error:
            status === 'timeout'
              ? TASK_TIMEOUT_TEXT
              : status === 'failed'
                ? outcome.error || TASK_FAILED_NO_RESULT
                : '',
        }),
      );
      return;
    }

    // 续跑轮（`type:'continue'`）不写 user 消息，回合边界只能靠「提交前的最后一条 entry」划（D263 / P1-2）：
    // 第 0 轮留下的 `stopReason:'error'` 助手消息在 `settleCarryOf` 里必须看不见。首轮会话是新的，不用读。
    const after = input.resume === true ? await readSessionTailEntryId(session.conversationById, conversationId, ctx) : undefined;

    const submission =
      input.resume === true
        ? await handle.submit(
            { type: 'continue', requestId: taskContinueRequestId(input.workId, input.round ?? 0) },
            ctx,
          )
        : await handle.submit(
            {
              type: 'input',
              content: renderPrompt('events/task-spec', {
                // D233：同伴写的正文里伪造的来源标记降级；进 entry 的原文不动。
                task: { fromBotId: requireText(input, 'fromBotId'), id: input.workId, spec: neutralizeIdentityPrefixes(requireText(input, 'spec')) },
              }),
              whenBusy: 'followUp',
              requestId: assignRequestId(input.workId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: requireText(input, 'fromBotId'),
                  to: requireText(input, 'executorBotId'),
                  text: requireText(input, 'spec'),
                  direction: 'request',
                  taskId: input.workId,
                  at: now(),
                },
              },
            },
            ctx,
          );

    const waited = await waitBoundedOfWorkOrder(
      submission,
      runtime,
      ctx,
      timeoutMsOf(input.timeoutMin),
      checkpoint.startedAt,
      now,
    );
    await settleAssignmentRun(deps, input, checkpoint, session, handle, waited, runtime, ctx, now, after);
  } finally {
    if (registered) deps.driver?.(conversationId, input.workId, false);
  }
}

/** 分身的 `run`：提交 spec、`waitBounded`，忙就进 `drain`。 */
async function runSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  deps.ensureSubagentRunning?.(input.workId, runtime.taskId, checkpoint.sessionConversationId);
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
  if (!handle) throw new Error(`分身会话丢失: ${conversationId}`);

  const botId = requireText(input, 'botId');
  const spec = requireText(input, 'spec');
  if (deps.isAcpBot?.(botId) && deps.runAcpSubagent) {
    await handle.submit(
      {
        type: 'write',
        requestId: subagentSpecRequestId(input.workId),
        entry: {
          kind: 'app.bot-message',
          data: { from: botId, to: botId, text: spec, direction: 'request', taskId: input.workId, at: now() },
        },
      },
      ctx,
    );
    const modelPrompt = renderPrompt('events/subagent-spec', {
      run: { id: input.workId, title: sanitizeXmlAttr(input.title), spec: neutralizeIdentityPrefixes(spec) },
    });
    const remainingMs = Math.max(1, timeoutMsOf(input.timeoutMin) - (now() - checkpoint.startedAt));
    const outcome = await deps.runAcpSubagent({
      conversationId,
      botId,
      workId: input.workId,
      spec: modelPrompt,
      title: input.title,
      timeoutMs: remainingMs,
      startedAt: checkpoint.startedAt,
      signal: ctx.abortSignal,
    });
    if (ctx.abortSignal?.aborted || outcome.status === 'cancelled') {
      return;
    }
    const status: WorkTerminalStatus =
      outcome.status === 'completed' && outcome.text.trim()
        ? 'completed'
        : outcome.status === 'timeout'
          ? 'timeout'
          : 'failed';
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, {
        status,
        result: status === 'completed' ? outcome.text : '',
        error:
          status === 'timeout'
            ? SUBAGENT_TIMEOUT_TEXT
            : status === 'failed'
              ? outcome.error || '分身没有产出文本'
              : '',
      }),
    );
    return;
  }
  const submission = await handle.submit(
    {
      type: 'input',
      content: renderPrompt('events/subagent-spec', {
        run: { id: input.workId, title: sanitizeXmlAttr(input.title), spec: neutralizeIdentityPrefixes(spec) },
      }),
      whenBusy: 'followUp',
      requestId: subagentSpecRequestId(input.workId),
      entry: {
        kind: 'app.bot-message',
        data: { from: botId, to: botId, text: spec, direction: 'request', taskId: input.workId, at: now() },
      },
    },
    ctx,
  );

  const waited = await waitBoundedOfSubagent(
    submission,
    runtime,
    ctx,
    checkpoint.startedAt,
    timeoutMsOf(input.timeoutMin),
    now,
  );
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: SUBAGENT_TIMEOUT_TEXT }),
    );
    return;
  }
  if ((await sessionBusy(session, conversationId)) || deps.hasPendingApprovals?.(conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, { ...checkpoint, phase: 'drain' }, ctx);
    return;
  }
  const result = await readSessionAnswer(session, conversationId, ctx);
  const status: WorkTerminalStatus = waited.settled?.status === 'done' && result.trim() ? 'completed' : 'failed';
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
 * `run` 相位入口：工单与分身执行主提交与有界等待（定时运行不经过 `run`）。
 */
export async function runPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  const policy = workKindPolicy(input.kind);
  if (policy.session === 'executor-task') {
    await runAssignment(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  if (policy.session === 'self-subagent') {
    await runSubagent(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  throw new Error(`app.work：${String(input.kind)} 没有 run 相位（定时任务的执行是 open → await → report）`);
}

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
  const copy = failureCopy(checkpoint);
  const status: WorkTerminalStatus = copy ? 'failed' : result.trim() ? 'completed' : 'failed';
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
  const status: WorkTerminalStatus = result.trim() ? 'completed' : 'failed';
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
