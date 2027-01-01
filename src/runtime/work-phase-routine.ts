/**
 * `app.work` v1 的定时运行（`routine_run`）相位与辅助函数（`openRoutine` / `awaitPhase`）。
 *
 * 从 [work-task-phases.ts](./work-task-phases.ts) 拆出，保持两份文件各司其职：本模块只管定时运行的开局、
 * 提示渲染、提交轮询与结算；工单 / 分身相位及共享终态写入留在 `work-task-phases.ts`；
 * 两边共用的小件在 [work-phase-common.ts](./work-phase-common.ts)，本文件不 import `work-task-phases.ts`。
 */
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';
import type { Context } from '@earendil-works/chord/context';
import type { EntryId, SettledSubmissionRecord, SubmissionRecord } from '@earendil-works/pi-durable';
import { renderPrompt } from '../prompts/render.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { readRoutineCompletion, type RoutineCompletion } from './routines/outcome.js';
import { readFirstAssistantAnswer } from './session-probe.js';
import { routineClock } from './work-kind.js';
import {
  requireText,
  timeoutMsOf,
  timeoutTextOf,
  toReport,
  type AwaitCheckpoint,
  type WorkPhaseEnv,
} from './work-phase-common.js';
import type { WorkRuntime, WorkTaskDeps, WorkTaskInput } from './work-task-types.js';

export type { AwaitCheckpoint };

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

/** 执行提示的 requestId：与 `defineRunTask` 逐字一致，重放不产生第二条。 */
export function routineExecRequestId(runId: string): string {
  return `sched-exec:${runId}`;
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
      title: sanitizeXmlAttr(input.title),
      trigger: sanitizeXmlAttr(triggerLabel),
      now: formattedNow,
      timezone: sanitizeXmlAttr(input.timezone),
      // D233：定时任务的指令可能是 Bot 用 schedule 工具写的，伪造的身份前缀中和掉。
      prompt: neutralizeIdentityPrefixes(input.prompt),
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
 * 定时运行的 `open`：建执行会话、落四列（`stampOpenColumns`）、进 `await`。
 */
export async function openRoutine(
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
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.model !== undefined && input.modelName ? { modelName: input.modelName } : {}),
    ...(input.clearModel ? { clearModel: true } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
    ...(input.clearThinkingLevel ? { clearThinkingLevel: true } : {}),
    ...(input.inheritBotThinking ? { inheritBotThinking: true } : {}),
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

  if (deps.isAcpBot?.(routine.botId) && deps.runAcpRoutine) {
    if (checkpoint.submitted) {
      await toReport(runtime, ctx, {
        workerConversationId: workerCid,
        status: 'failed',
        result: '',
        error: '定时任务执行因服务重启中断',
      });
      return;
    }
    const executionPrompt = executionPromptOf(input, routine, now());
    await worker.submit(
      {
        type: 'write',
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

    const outcome = await deps.runAcpRoutine({
      conversationId: workerCid,
      botId: routine.botId,
      workId: input.workId,
      scheduleId: routine.scheduleId,
      runId: routine.runId,
      title: input.title,
      prompt: executionPrompt,
      timeoutMs: clock.remainingMs,
      signal: ctx.abortSignal,
    });
    if (ctx.abortSignal?.aborted) {
      return;
    }
    if (outcome.status === 'cancelled') {
      await toReport(runtime, ctx, {
        workerConversationId: workerCid,
        status: 'cancelled',
        result: '',
        error: '',
      });
      return;
    }
    if (outcome.status === 'timeout') {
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
    const completion = outcome.status === 'completed' ? outcome.routineCompletion : undefined;
    const result = completion ? completion.summary : outcome.status === 'completed' ? outcome.text : '';
    const error = outcome.status === 'completed' ? '' : outcome.error || '定时任务执行失败';
    await toReport(runtime, ctx, {
      workerConversationId: workerCid,
      status: outcome.status,
      result,
      error,
      ...(completion ? { notify: completion.notify } : {}),
    });
    return;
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
