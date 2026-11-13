/**
 * `app.work` v1 的相位执行器与共享辅助函数（`open` / `await` / `run` / `drain` / `report` / `abort`）。
 *
 * 从 [work-task.ts](./work-task.ts) 拆出，保持状态机入口与类型契约精简。
 *
 * 约定与不变量：
 * - 等待定时运行只用调用方注入的 `sleepSlice`（5 秒 `sleepUntil` 切片）；工单 / 分身等待只走
 *   `assignment.ts` / `subagent.ts` 的 `waitBounded`。本文件绝不出现定时赛跑调用。
 * - 终态只有 `deps.apply` 一条写口；回执只走 `deps.delivery.*`。
 */
import type { Context } from '@earendil-works/chord/context';
import type { EntryId, SettledSubmissionRecord, SubmissionRecord } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { waitBounded as waitBoundedOfWorkOrder } from './assignment.js';
import { conversationIdOf } from './ids.js';
import { readRoutineCompletion, type RoutineCompletion } from './routine-outcome.js';
import {
  readFirstAssistantAnswer,
  readSessionAnswer,
  readSessionProviderError,
  sessionBusy,
} from './session-probe.js';
import { waitBounded as waitBoundedOfSubagent } from './subagent.js';
import {
  MODEL_ERROR_REASON,
  PROVIDER_ERROR_REASON,
  TURN_LIMIT_REASON,
  UNKNOWN_REASON,
  failureCopy,
  parseTurnLimitTurns,
} from './turn-limit.js';
import { assignRequestId, subagentSpecRequestId, taskContinueRequestId } from './work-ids.js';
import { routineClock, workKindPolicy } from './work-kind.js';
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
} from './work-task.js';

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

/** `report` 相位的 checkpoint（不带 `phase`，由 {@link toReport} 补）。 */
export type ReportCheckpoint = Omit<Extract<WorkTaskCheckpoint, { phase: 'report' }>, 'phase'>;

/** `run` / `drain` 的 checkpoint：两者的字段完全一样。 */
export type RunCheckpoint = Extract<WorkTaskCheckpoint, { phase: 'run' | 'drain' }>;

/** `await` 相位的 checkpoint（仅 `routine_run` 使用）。 */
export type AwaitCheckpoint = Extract<WorkTaskCheckpoint, { phase: 'await' }>;

/** 相位执行器所需的注入环境（由 `defineWorkTask` 构造）。 */
export interface WorkPhaseEnv {
  deps: WorkTaskDeps;
  now: () => number;
  sleepSlice: (
    runtime: WorkRuntime,
    checkpoint: AwaitCheckpoint,
    deadlineAt: number,
    ctx: Context,
  ) => Promise<void>;
}

/** `routine_run` 的七个必填字段（其它 kind 缺它们不是错，本 kind 缺就是）。 */
interface RoutineFields {
  botId: string;
  scheduleId: string;
  runId: string;
  prompt: string;
  scheduleSummary: string;
  timezone: string;
  trigger: 'scheduled' | 'manual';
}

/** `timeoutMin` 的毫秒版，与 `scheduler.runTimeoutMs()` 同一个式子（下限 1 分钟）。 */
function timeoutMsOf(timeoutMin: number): number {
  return Math.max(1, timeoutMin) * 60_000;
}

/** 超时收尾的错误文案：与 `defineRunTask` 的收尾逐字一致。 */
export function timeoutTextOf(timeoutMin: number): string {
  return `超过单任务墙钟上限（${timeoutMin} 分钟）`;
}

/** 执行提示的 requestId：与 `defineRunTask` 逐字一致，重放不产生第二条。 */
export function routineExecRequestId(runId: string): string {
  return `sched-exec:${runId}`;
}

/** 行上的 inbound 卡（display-only）：requestId 与 `assignment.ts` 逐字一致，重放不插第二条。 */
function taskCardOpenRequestId(workId: string): string {
  return `task-card:${workId}:open`;
}

/**
 * 本 kind 的必填字段：缺席就在相位入口抛错（不填空串凑数，也不静默用默认值）。
 */
export function requireText(input: WorkTaskInput, key: keyof WorkTaskInput): string {
  const value = input[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`app.work：${String(input.kind)} 的 input 缺少 ${String(key)}`);
  }
  return value;
}

function routineFieldsOf(input: WorkTaskInput): RoutineFields {
  const trigger = input.trigger;
  if (trigger !== 'scheduled' && trigger !== 'manual') {
    throw new Error(`app.work：routine_run 的 input 缺少 trigger（scheduled / manual）`);
  }
  return {
    botId: requireText(input, 'botId'),
    scheduleId: requireText(input, 'scheduleId'),
    runId: requireText(input, 'runId'),
    prompt: requireText(input, 'prompt'),
    scheduleSummary: requireText(input, 'scheduleSummary'),
    timezone: requireText(input, 'timezone'),
    trigger,
  };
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
    (await readSessionProviderError(deps.session?.conversationById, conversationId, ctx)) ||
    '';
  if (settled.reason === MODEL_ERROR_REASON || text) {
    carryInto(carry, { failureReason: PROVIDER_ERROR_REASON, errorText: text || undefined });
    return carry;
  }
  return { failureReason: UNKNOWN_REASON };
}

/**
 * 定时运行 / 检查执行提示（`prompts/events/routine.md`）。
 *
 * `watch` 的检查与主运行共用同一个渲染函数，确保提示词语义一致。
 */
export function renderRoutineExecutionPrompt(
  input: { title: string; prompt: string; timezone: string; scheduleSummary: string; trigger: 'scheduled' | 'manual' },
  at: number,
): string {
  const triggerLabel =
    input.trigger === 'manual'
      ? renderPrompt('events/routine-trigger-manual')
      : renderPrompt('events/routine-trigger-scheduled', { routine: { schedule: input.scheduleSummary } });
  let formattedNow = new Date(at).toISOString();
  try {
    formattedNow = new Date(at).toLocaleString('zh-CN', { timeZone: input.timezone, hour12: false });
  } catch {
    // keep ISO fallback（时区字符串坏了不能让一次定时运行直接失败）
  }
  return renderPrompt('events/routine', {
    routine: {
      title: input.title,
      trigger: triggerLabel,
      now: formattedNow,
      timezone: input.timezone,
      prompt: input.prompt,
    },
  });
}

function executionPromptOf(input: WorkTaskInput, routine: RoutineFields, at: number): string {
  return renderRoutineExecutionPrompt(
    {
      title: input.title,
      prompt: routine.prompt,
      timezone: routine.timezone,
      scheduleSummary: routine.scheduleSummary,
      trigger: routine.trigger,
    },
    at,
  );
}

/** 进 `report` 相位。终态写库与交付都在 `report`，一个地方算一次幂等。 */
async function toReport(runtime: WorkRuntime, ctx: Context, checkpoint: ReportCheckpoint): Promise<void> {
  await runtime.commit(
    () => ({ status: 'running' as const, checkpoint: { phase: 'report' as const, ...checkpoint } }),
    ctx,
  );
}

/** 读定时运行提交记录：`queued` / `placed` = 还没完，`done` / `unanswered` = 终态。 */
async function readSubmission(
  runtime: WorkRuntime,
  workerCid: string,
  runId: string,
  ctx: Context,
): Promise<SubmissionRecord | undefined> {
  let record: SubmissionRecord | undefined;
  await runtime.commit(async (tx) => {
    record = await tx.submissionByRequest(conversationIdOf(workerCid), routineExecRequestId(runId));
    return undefined;
  }, ctx);
  return record;
}

/** 结果正文：先读结算记录指向的那一条，读不到再按相位排前 200 条找第一条带助手文本的。 */
async function readAnswer(
  deps: WorkTaskDeps,
  workerCid: string,
  answerId: EntryId | undefined,
  ctx: Context,
): Promise<string> {
  return readFirstAssistantAnswer(
    (id) => deps.transcript(workerCid, { entryId: id }, ctx),
    (limit) => deps.transcript(workerCid, { limit }, ctx),
    answerId,
  );
}

/** 这一次执行的结构化收尾（D220）：只读这条 input 的 entry 到它的答案之间。 */
async function readCompletion(
  deps: WorkTaskDeps,
  workerCid: string,
  inputEntry: EntryId,
  answer: EntryId,
  ctx: Context,
): Promise<RoutineCompletion | undefined> {
  const records = await deps.transcript(workerCid, { range: { min: inputEntry, max: answer } }, ctx);
  return readRoutineCompletion(records);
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
            at: now(),
          },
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
    await commitSubagentRunning(deps, runtime, ctx, workId, reused, now());
    return;
  }

  const created = await deps.createWorker({
    botId: requireText(input, 'botId'),
    workId,
    kind: 'subagent',
    title: input.title,
    runtimeTaskId: runtime.taskId,
  });
  await commitSubagentRunning(deps, runtime, ctx, workId, created.conversationId, now());
}

/**
 * 定时运行的 `open`：建执行会话、落四列（`stampOpenColumns`）、进 `await`。
 */
async function openRoutine(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const routine = routineFieldsOf(input);
  const fallbackStart = deps.runStartedAt?.(routine.runId);
  const startedAt = typeof fallbackStart === 'number' && fallbackStart > 0 ? fallbackStart : now();
  const deadlineAt = startedAt + timeoutMsOf(input.timeoutMin);

  const { conversationId } = await deps.createWorker({
    botId: routine.botId,
    workId: input.workId,
    kind: 'routine_run',
    title: `[定时] ${input.title}`,
    runtimeTaskId: runtime.taskId,
  });

  deps.stampOpenColumns({
    workId: input.workId,
    sessionConversationId: conversationId,
    runtimeTaskId: String(runtime.taskId),
    startedAt,
    deadlineAt,
    now: now(),
  });

  await runtime.commit(
    () => ({
      status: 'running' as const,
      checkpoint: {
        phase: 'await' as const,
        workerConversationId: conversationId,
        startedAt,
        deadlineAt,
        submitted: false,
      },
    }),
    ctx,
  );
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

/** 将已结算的定时运行提交写入 `report` checkpoint。 */
async function settleRoutineSubmission(
  deps: WorkTaskDeps,
  workerCid: string,
  record: SettledSubmissionRecord,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const failure = deps.liveFailure ? await deps.liveFailure(workerCid) : undefined;
  const ok = record.status === 'done' && !failure;
  const completion =
    ok && record.type === 'input' && record.status === 'done'
      ? await readCompletion(deps, workerCid, record.entry, record.answer, ctx)
      : undefined;
  const result = completion
    ? completion.summary
    : ok
      ? await readAnswer(deps, workerCid, record.status === 'done' ? record.answer : undefined, ctx)
      : '';
  const error = ok
    ? ''
    : record.status === 'unanswered'
      ? `运行未完成：${String(record.reason)}${failure ? `（${failure}）` : ''}`
      : failure || '定时任务执行失败';

  await toReport(runtime, ctx, {
    workerConversationId: workerCid,
    status: ok ? 'completed' : 'failed',
    result,
    error,
    ...(completion ? { notify: completion.notify } : {}),
  });
}

/**
 * `await` 相位入口（仅 `routine_run`）：校验墙钟、单次提交执行提示、轮询结算并用 5 秒 `sleepSlice` 切片等待。
 */
export async function awaitPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  cp: AwaitCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now, sleepSlice } = env;
  const routine = routineFieldsOf(input);
  const workerCid = cp.workerConversationId;
  const clock = routineClock(cp, timeoutMsOf(input.timeoutMin), now(), deps.runStartedAt?.(routine.runId));

  const worker = await runtime.conversation(conversationIdOf(workerCid), ctx);
  if (!worker) {
    await toReport(runtime, ctx, {
      workerConversationId: workerCid,
      status: 'failed',
      result: '',
      error: `定时任务工作会话 ${workerCid} 不存在`,
    });
    return;
  }

  if (clock.remainingMs <= 0) {
    await deps.abortWorker(workerCid, ctx);
    deps.apply({
      workId: input.workId,
      from: 'running',
      to: 'timeout',
      now: now(),
      result: '',
      error: timeoutTextOf(input.timeoutMin),
    });
    await toReport(runtime, ctx, {
      workerConversationId: workerCid,
      status: 'timeout',
      result: '',
      error: timeoutTextOf(input.timeoutMin),
    });
    return;
  }

  let checkpoint = cp;
  if (clock.stamped) {
    checkpoint = { ...checkpoint, startedAt: clock.startedAt, deadlineAt: clock.deadlineAt };
    await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
  }

  if (!checkpoint.submitted) {
    const executionPrompt = executionPromptOf(input, routine, now());
    await worker.submit(
      {
        type: 'input',
        content: executionPrompt,
        whenBusy: 'followUp',
        requestId: routineExecRequestId(routine.runId),
        entry: {
          kind: 'app.chat',
          data: { author: 'system', text: executionPrompt, at: now() },
        },
      },
      ctx,
    );
    checkpoint = { ...checkpoint, submitted: true };
    await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
    await sleepSlice(runtime, checkpoint, clock.deadlineAt, ctx);
    return;
  }

  const record = await readSubmission(runtime, workerCid, routine.runId, ctx);
  if (record === undefined) {
    await toReport(runtime, ctx, {
      workerConversationId: workerCid,
      status: 'failed',
      result: '',
      error: `定时任务工作会话 ${workerCid} 里找不到这次执行记录`,
    });
    return;
  }
  if (record.status === 'done' || record.status === 'unanswered') {
    await settleRoutineSubmission(deps, workerCid, record, runtime, ctx);
    return;
  }

  await sleepSlice(runtime, checkpoint, clock.deadlineAt, ctx);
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

  const carry = await settleCarryOf(deps, conversationId, waited.settled, ctx);
  const maxTurns = carry.failureReason === TURN_LIMIT_REASON ? await deps.maxTurnsOf?.(conversationId) : undefined;
  const next: WorkSettleCarry = {};
  carryInto(next, carry);
  if (maxTurns !== undefined) next.maxTurns = maxTurns;

  if (await sessionBusy(session, conversationId)) {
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
                task: { fromBotId: requireText(input, 'fromBotId'), id: input.workId, spec: requireText(input, 'spec') },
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

    const waited = await waitBoundedOfWorkOrder(submission, runtime, ctx, timeoutMsOf(input.timeoutMin));
    await settleAssignmentRun(deps, input, checkpoint, session, handle, waited, runtime, ctx, now);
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
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
  if (!handle) throw new Error(`分身会话丢失: ${conversationId}`);

  const botId = requireText(input, 'botId');
  const spec = requireText(input, 'spec');
  const submission = await handle.submit(
    {
      type: 'input',
      content: renderPrompt('events/subagent-spec', { run: { id: input.workId, title: input.title, spec } }),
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
  if (await sessionBusy(session, conversationId)) {
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, checkpoint, ctx);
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
    const handle = await session.conversationById(conversationId);
    if (handle) await stopSession(handle, ctx, input.workId);
    await toReport(runtime, ctx, reportFromRun(checkpoint, { status: 'timeout', result: '', error: timeoutError }));
    return undefined;
  }
  if (await sessionBusy(session, conversationId)) {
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
