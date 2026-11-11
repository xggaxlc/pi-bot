import { defineTask } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, Cursor, EntryId, EntryRecord, SettledSubmissionRecord, TaskId, TaskRuntime } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { assignRequestId, reportCopyRequestId, reportRequestId, taskContinueRequestId } from './work-ids.js';
import { TURN_LIMIT_NO_TEXT, TURN_LIMIT_REASON, MODEL_ERROR_REASON, PROVIDER_ERROR_REASON, UNKNOWN_REASON, failureCopy, parseTurnLimitTurns, turnLimitCopy } from './turn-limit.js';
import { createLogger } from '../log.js';
import { firstSentence } from '../memory/journal.js';
import { renderPrompt } from '../prompts/render.js';

const log = createLogger('assignment');

/** How often a draining work-order session is rechecked for a follow-up that is still running. */
const DRAIN_POLL_MS = 2_000;

/**
 * A phase threw. The harness marks the task faulted, but nothing else ever writes the board row — it used to
 * stay `running` forever, and `runtime.concurrency` counts those rows, so two tombstones could lock a bot out
 * of new work. Write `failed` (idempotently: terminal rows are left alone) and rethrow, so the fault stays
 * visible to the harness.
 */
function failBoard(
  services: PluginServices,
  taskId: string,
  phase: 'open' | 'run' | 'drain',
  error: unknown,
): void {
  try {
    services.markTaskFailed(taskId, phase, error);
  } catch (writeError) {
    log.warn(`writing the board for ${taskId} after a failed ${phase} phase failed too`, writeError);
  }
}

export interface AssignmentInput {
  taskId: string;
  title: string;
  spec: string;
  fromBotId: string;
  fromConversationId: string;
  timeoutMin: number;
}

/**
 * One continuation of an assignment that stopped at its tool-round cap (D146).
 *
 * No `spec`: a continue places no user message, so the new run resumes on the tool results the stopped run left in
 * the same work-order session. `round` is the `resume_round` the claim incremented, and it keys this round's
 * `task-continue:` / `report:` request ids.
 */
export interface AssignmentResumeInput {
  taskId: string;
  title: string;
  round: number;
  fromBotId: string;
  fromConversationId: string;
  /** The executor's dm — the same pair the first round's `open` phase recorded. */
  dmConversationId: string;
  /** The work-order session the continue was submitted into; the context a continue resumes on lives here. */
  taskConversationId: string;
  timeoutMin: number;
}

/** What every phase of both tasks needs from their input. */
export type WorkOrderInput = Pick<
  AssignmentInput,
  'taskId' | 'title' | 'fromBotId' | 'fromConversationId' | 'timeoutMin'
>;

/**
 * The named failure of one run, carried `run` → `drain` → `report` (D146).
 *
 * Only the round cap is stored: the timeout and the plain-failure branches leave `failureReason` empty, so
 * `tasks.failure_reason` stays `''` for them (spec §2).
 */
export interface SettleCarry {
  failureReason: string;
  /** Tool rounds the run took, parsed from `settled.detail` (`"3 turns"`). */
  turns?: number;
  /** The conversation's `pi.agent.maxTurns` when the run settled — the denominator of the copy. */
  maxTurns?: number;
  /** Provider / model error text (`settled.detail` for `model_error`, else the last `errorMessage` in the session). */
  errorText?: string;
}

export type AssignmentState =
  | { phase: 'open' }
  | ({ phase: 'run'; dmConversationId: string; taskConversationId: string; startedAt: number } & SettleCarry)
  /**
   * A follow-up (`message_task`) is still running in the work-order session. Park until that session is idle, then
   * report the last assistant text. The task stays live. `failureReason` is **carried, never recomputed**: the drain
   * used to decide completion from "is there assistant text", which would wash a round-cap stop into `completed`
   * just because the run got half a sentence out (spec §1).
   */
  | ({
      phase: 'drain';
      dmConversationId: string;
      taskConversationId: string;
      startedAt: number;
    } & SettleCarry)
  | ({
      phase: 'report';
      dmConversationId: string;
      taskConversationId: string;
      answer: string;
      status: TaskStatus;
    } & SettleCarry);

export interface AssignmentResult {
  answer: string;
  status: TaskStatus;
}

/**
 * One assigned work order, durable from creation to report (D131).
 *
 * `open`   creates the work-order session (owned by this harness task) and writes a display-only card into
 *          the executor's dm. The dm is never the place the model runs.
 * `run`    submits the spec into that session and waits. The turn ending is the delivery.
 * `drain`  waits out a follow-up that arrived before the session went idle, then reports.
 * `report` posts the result into the delegator's conversation and a display card into the executor's dm.
 *
 * The session belongs to this task, so a timeout and `cancel_task` both abort it. The executor's dm is
 * never aborted from here.
 */
export function createAssignmentTask(services: PluginServices) {
  return defineTask<AssignmentInput, AssignmentState, AssignmentResult, object>({
    name: 'app.assignment',
    version: 2,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        try {
          const boardTask = services.getTask(task.input.taskId);
          const target = services.store.getBot(boardTask?.toBotId ?? '');
          if (!target) throw new Error(`任务目标 Bot 不存在: ${task.input.taskId}`);

          const dm = await services.ensureDmThread(target.id);
          const dmConversationId = conversationKey(dm.id);
          const created = await services.createTaskWorkerConversation({
            botId: target.id,
            boardTaskId: task.input.taskId,
            title: task.input.title,
            depth: boardTask?.depth ?? 1,
            runtimeTaskId: runtime.taskId as never,
          });

          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'run',
                dmConversationId,
                taskConversationId: created.conversationId,
                startedAt: Date.now(),
                failureReason: '',
              } as const,
            }),
            ctx,
          );

          if (boardTask) {
            services.markTaskRunning(task.input.taskId, {
              conversationId: dmConversationId,
              taskConversationId: created.conversationId,
            });
          }

          // Display-only. The executor's dm stays idle; opening the card is how a person watches the session.
          try {
            await dm.submit(
              {
                type: 'write',
                requestId: `task-card:${task.input.taskId}:open`,
                entry: {
                  kind: 'app.task-card',
                  data: {
                    taskId: task.input.taskId,
                    from: task.input.fromBotId,
                    to: target.id,
                    title: task.input.title,
                    status: 'running',
                    direction: 'inbound',
                    at: Date.now(),
                  },
                },
              },
              ctx,
            );
          } catch (error) {
            log.warn(`writing the inbound card for task ${task.input.taskId} failed`, error);
          }
        } catch (error) {
          failBoard(services, task.input.taskId, 'open', error);
          throw error;
        }
      },

      run: async (task, runtime, ctx) => {
        const { dmConversationId, taskConversationId, startedAt } = task.state.checkpoint;
        let registered = false;
        try {
          const handle = await runtime.conversation(conversationIdOf(taskConversationId), ctx);
          if (!handle) throw new Error(`工单会话丢失: ${taskConversationId}`);
          const targetId = services.getTask(task.input.taskId)?.toBotId ?? '';

          services.updateTaskProgress(task.input.taskId, '执行中');
          services.markTaskDriver(taskConversationId, task.input.taskId);
          registered = true;
          const submission = await handle.submit(
            {
              type: 'input',
              content: renderPrompt('events/task-spec', {
                task: { fromBotId: task.input.fromBotId, id: task.input.taskId, spec: task.input.spec },
              }),
              whenBusy: 'followUp',
              requestId: assignRequestId(task.input.taskId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.fromBotId,
                  to: targetId,
                  text: task.input.spec,
                  direction: 'request',
                  taskId: task.input.taskId,
                  at: Date.now(),
                },
              },
            },
            ctx,
          );

          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          const waited = await waitBounded(submission, runtime, ctx, timeoutMs);
          await settleRun(
            services,
            task.input,
            { dmConversationId, taskConversationId, startedAt, handle },
            waited,
            runtime,
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'run', error);
          throw error;
        } finally {
          if (registered) services.clearTaskDriver(taskConversationId, task.input.taskId);
        }
      },

      drain: async (task, runtime, ctx) => {
        const checkpoint = task.state.checkpoint;
        try {
          await drainWorkOrder(services, task.input, checkpoint, runtime, ctx);
        } catch (error) {
          failBoard(services, task.input.taskId, 'drain', error);
          throw error;
        }
      },

      report: async (task, runtime, ctx) => {
        await reportWorkOrder(services, task.input, task.state.checkpoint, runtime, ctx);
      },
    },

    abort: async (task, runtime, ctx) => {
      const board = services.getTask(task.input.taskId);
      if (board) services.markTaskCancelled(task.input.taskId);
      const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
      if (parent) {
        await parent.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.note',
              data: { text: `任务 #${task.input.taskId}「${task.input.title}」已取消`, level: 'warn', at: Date.now() },
            },
          },
          ctx,
        );
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`task ${task.input.taskId} aborted`);
    },
  });
}

/** The phases a continuation runs: `run` → `drain` → `report`, no `open` (the session already exists). */
export type AssignmentResumeState = Extract<
  AssignmentState,
  { phase: 'run' } | { phase: 'drain' } | { phase: 'report' }
>;

/**
 * The continuation of an assignment stopped at its tool-round cap (D146).
 *
 * `run` → `drain` → `report`, exactly the tail of `app.assignment`, because the continue was already submitted by
 * `WorkService.continueTask` (idempotent, keyed by round) and all that is left is to wait for it and deliver its
 * receipt. Version 1: nothing older exists, so there is no `migrate()`. It is a different `kind` on purpose, so
 * `staleAssignment()` does not treat it as an old v1 assignment.
 */
export function createAssignmentResumeTask(services: PluginServices) {
  return defineTask<AssignmentResumeInput, AssignmentResumeState, AssignmentResult, object>({
    name: 'app.assignment_resume',
    version: 1,
    initial: (input) => ({
      phase: 'run',
      dmConversationId: input.dmConversationId,
      taskConversationId: input.taskConversationId,
      startedAt: Date.now(),
      failureReason: '',
    }),
    phases: {
      run: async (task, runtime, ctx) => {
        const { dmConversationId, taskConversationId, startedAt } = task.state.checkpoint;
        let registered = false;
        try {
          const handle = await runtime.conversation(conversationIdOf(taskConversationId), ctx);
          if (!handle) throw new Error(`工单会话丢失: ${taskConversationId}`);
          services.markTaskDriver(taskConversationId, task.input.taskId);
          registered = true;

          // Same request id as the one `continueTask` admitted: the base returns that submission without writing
          // (D42), so a replay waits on the run that exists instead of starting a second one.
          const submission = await handle.submit(
            { type: 'continue', requestId: taskContinueRequestId(task.input.taskId, task.input.round) },
            ctx,
          );
          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          const waited = await waitBounded(submission, runtime, ctx, timeoutMs);
          await settleRun(
            services,
            task.input,
            { dmConversationId, taskConversationId, startedAt, handle },
            waited,
            runtime,
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'run', error);
          throw error;
        } finally {
          if (registered) services.clearTaskDriver(taskConversationId, task.input.taskId);
        }
      },

      drain: async (task, runtime, ctx) => {
        try {
          await drainWorkOrder(services, task.input, task.state.checkpoint, runtime, ctx);
        } catch (error) {
          failBoard(services, task.input.taskId, 'drain', error);
          throw error;
        }
      },

      report: async (task, runtime, ctx) => {
        await reportWorkOrder(services, task.input, task.state.checkpoint, runtime, ctx);
      },
    },

    abort: async (task, runtime, ctx) => {
      const board = services.getTask(task.input.taskId);
      if (board) services.markTaskCancelled(task.input.taskId);
      const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
      if (parent) {
        await parent.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.note',
              data: { text: `任务 #${task.input.taskId}「${task.input.title}」已取消`, level: 'warn', at: Date.now() },
            },
          },
          ctx,
        );
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`task ${task.input.taskId} resume round ${task.input.round} aborted`);
    },
  });
}

/** The subset of `TaskRuntime` the shared phases touch. */
type PhaseRuntime = Pick<
  TaskRuntime<any, any, any, object>, // eslint-disable-line @typescript-eslint/no-explicit-any
  'commit' | 'now' | 'sleepUntil' | 'taskId' | 'conversation'
>;

/** Where one run's session lives, plus the handle a wall-clock timeout aborts. */
interface RunTarget {
  dmConversationId: string;
  taskConversationId: string;
  startedAt: number;
  handle: { abort: (ctx: import('@earendil-works/chord').Context) => Promise<unknown> };
}

/**
 * The named failure of this run, read off the settled submission (D146).
 *
 * Three values, because one sentence used to cover three different things:
 * - `turn_limit` — the tool-round breaker; the context is intact, so the UI offers 「继续」.
 * - `provider_error` — the provider said something (`model_error`, whose `detail` *is* the error text —
 *   `generation.js:334`); the original words are carried into `tasks.error` instead of being swallowed.
 * - `unknown` — settled unanswered for any other reason; the fallback sentence stays.
 *
 * A provider error also survives a *different* settle reason (a restart after a 429, say), so when the reason is not
 * `model_error` the session's last `errorMessage` is tried before giving up to `unknown`.
 */
async function settleCarry(
  services: PluginServices,
  conversationId: string,
  settled: SettledSubmissionRecord | undefined,
  ctx: import('@earendil-works/chord').Context,
): Promise<SettleCarry> {
  if (!settled || settled.status === 'done' || !('reason' in settled)) return { failureReason: '' };
  const detail = 'detail' in settled && typeof settled.detail === 'string' ? settled.detail.trim() : '';
  if (settled.reason === TURN_LIMIT_REASON) {
    return { failureReason: TURN_LIMIT_REASON, turns: parseTurnLimitTurns(detail) };
  }
  const text = (settled.reason === MODEL_ERROR_REASON && detail ? detail : '') || (await readProviderError(services, conversationId, ctx)) || '';
  if (settled.reason === MODEL_ERROR_REASON || text) {
    return { failureReason: PROVIDER_ERROR_REASON, errorText: text || undefined };
  }
  return { failureReason: UNKNOWN_REASON };
}

/**
 * What both `run` phases do once the submission settled: the wall-clock guard, the drain hand-off, and the
 * checkpoint that carries the answer *and* its failure reason to `report`.
 */
async function settleRun(
  services: PluginServices,
  input: WorkOrderInput,
  target: RunTarget,
  waited: { timedOut: boolean; settled?: SettledSubmissionRecord },
  runtime: PhaseRuntime,
  ctx: import('@earendil-works/chord').Context,
): Promise<void> {
  const { dmConversationId, taskConversationId, startedAt, handle } = target;
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.taskId);
    services.updateTaskProgress(input.taskId, `超时（${input.timeoutMin} 分钟，工单会话已中止）`);
    await runtime.commit(
      () => ({
        status: 'running',
        checkpoint: {
          phase: 'report',
          dmConversationId,
          taskConversationId,
          answer: '',
          status: 'timeout' as TaskStatus,
          failureReason: '',
        },
      }),
      ctx,
    );
    return;
  }

  const carry = await settleCarry(services, taskConversationId, waited.settled, ctx);
  const maxTurns = carry.failureReason === TURN_LIMIT_REASON
    ? await services.maxTurnsOf?.(taskConversationId)
    : undefined;

  // A steer/followUp admitted while this submission was in flight keeps the session busy after it settles.
  // Reporting now would hand the delegator the interrupted partial. Drain first, carrying the reason along.
  if (await sessionBusy(services, taskConversationId)) {
    await runtime.sleepUntil(
      runtime.now() + DRAIN_POLL_MS,
      { phase: 'drain', dmConversationId, taskConversationId, startedAt, ...carry, maxTurns },
      ctx,
    );
    return;
  }

  const answer = await readSessionAnswer(services, taskConversationId, ctx);
  const settled = waited.settled;
  const status: TaskStatus = settled?.status === 'done' ? 'completed' : 'failed';
  if (status === 'failed') {
    const copy = failureCopy({ ...carry, maxTurns });
    services.updateTaskProgress(
      input.taskId,
      copy?.progress ??
        (settled && 'reason' in settled ? `未完成: ${String(settled.reason)}` : '未完成'),
    );
  }
  await runtime.commit(
    () => ({
      status: 'running',
      checkpoint: { phase: 'report', dmConversationId, taskConversationId, answer, status, ...carry, maxTurns },
    }),
    ctx,
  );
}

/**
 * `drain`: wait out a follow-up that arrived before the session went idle, then report.
 *
 * The carried reason wins over "is there assistant text": a run that stopped at its round cap with half a sentence
 * out is still a stopped run (spec §1, test 6).
 */
async function drainWorkOrder(
  services: PluginServices,
  input: WorkOrderInput,
  checkpoint: Extract<AssignmentState, { phase: 'drain' }>,
  runtime: PhaseRuntime,
  ctx: import('@earendil-works/chord').Context,
): Promise<void> {
  const timeoutMs = Math.max(input.timeoutMin, 1) * 60_000;
  if (Date.now() - checkpoint.startedAt >= timeoutMs) {
    const handle = await services.conversationById(checkpoint.taskConversationId);
    if (handle) await stopSession(handle, ctx, input.taskId);
    services.updateTaskProgress(input.taskId, `超时（${input.timeoutMin} 分钟，工单会话已中止）`);
    await runtime.commit(
      () => ({
        status: 'running',
        checkpoint: {
          phase: 'report',
          dmConversationId: checkpoint.dmConversationId,
          taskConversationId: checkpoint.taskConversationId,
          answer: '',
          status: 'timeout' as TaskStatus,
          failureReason: '',
        },
      }),
      ctx,
    );
    return;
  }
  if (await sessionBusy(services, checkpoint.taskConversationId)) {
    await runtime.sleepUntil(runtime.now() + DRAIN_POLL_MS, checkpoint, ctx);
    return;
  }
  const answer = await readSessionAnswer(services, checkpoint.taskConversationId, ctx);
  const copy = failureCopy(checkpoint);
  // A named failure is carried, never recomputed: a stopped run that left half a sentence out is still stopped.
  const status: TaskStatus = copy ? 'failed' : answer.trim() ? 'completed' : 'failed';
  if (status === 'failed') {
    services.updateTaskProgress(input.taskId, copy?.progress ?? '未完成: 工单会话没有产出文本');
  }
  await runtime.commit(
    () => ({
      status: 'running',
      checkpoint: {
        phase: 'report',
        dmConversationId: checkpoint.dmConversationId,
        taskConversationId: checkpoint.taskConversationId,
        answer,
        status,
        failureReason: checkpoint.failureReason,
        turns: checkpoint.turns,
        maxTurns: checkpoint.maxTurns,
        errorText: checkpoint.errorText,
      },
    }),
    ctx,
  );
}

/** `report`: settle the row, then hand the receipt to the delegator and a display card to the executor's dm. */
async function reportWorkOrder(
  services: PluginServices,
  input: WorkOrderInput,
  checkpoint: Extract<AssignmentState, { phase: 'report' }>,
  runtime: PhaseRuntime,
  ctx: import('@earendil-works/chord').Context,
): Promise<void> {
  const { answer, status, dmConversationId } = checkpoint;
  const existing = services.getTask(input.taskId);
  const failure = status === 'failed' ? failureCopy(checkpoint) : undefined;
  if (existing) {
    services.markTaskSettled(input.taskId, {
      status,
      answer,
      runtimeTaskId: String(runtime.taskId),
      failureReason: checkpoint.failureReason,
      turns: checkpoint.turns,
      maxTurns: checkpoint.maxTurns,
      errorText: checkpoint.errorText,
    });
  }

  // Round 0 keeps `report:<id>`; every resume round joins its round number, or the delegator would never see the
  // second receipt (the base deduplicates a known request id, spec §3.4).
  const round = existing?.resumeRound ?? 0;
  const parent = await runtime.conversation(conversationIdOf(input.fromConversationId), ctx);
  const taskVars = { task: { id: input.taskId, title: input.title } };
  const header =
    status === 'completed'
      ? renderPrompt('events/task-header-completed', taskVars)
      : status === 'timeout'
        ? renderPrompt('events/task-header-timeout', taskVars)
        : failure?.header
          ? // 命名失败的标题是动态文本（turn_limit 的文案在 turn-limit.ts），不在 §1.3 的搬迁表里，留在 TS。
            `[任务 #${input.taskId} ${failure.header}] ${input.title}`
          : renderPrompt('events/task-header-failed', taskVars);
  const text = answer.trim();
  const body = failure
    ? text
      ? `${text}\n\n${failure.error}`
      : checkpoint.failureReason === TURN_LIMIT_REASON
        ? `${TURN_LIMIT_NO_TEXT}\n\n${failure.error}`
        : failure.error
    : text || renderPrompt('events/task-empty');
  if (parent) {
    await parent.submit(
      {
        type: 'input',
        // 拼接仍是 `${header}\n\n${body}\n\n${footer}`；页脚是「汇报」，不是分身的「汇总」。
        content: `${header}\n\n${body}\n\n${renderPrompt('events/task-footer')}`,
        whenBusy: 'followUp',
        requestId: reportRequestId(input.taskId, round),
        entry: {
          kind: 'app.bot-message',
          data: {
            from: existing?.toBotId ?? '',
            to: input.fromBotId,
            text: `${header}\n\n${body}`,
            direction: 'reply',
            taskId: input.taskId,
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }

  // The executor's dm gets a display card, not an input: the work already happened in the work-order session, and
  // waking the dm would block the user for a receipt they can open on click.
  try {
    const dm = await runtime.conversation(conversationIdOf(dmConversationId), ctx);
    if (dm) {
      await dm.submit(
        {
          type: 'write',
          requestId: reportCopyRequestId(input.taskId, round),
          entry: {
            kind: 'app.task-card',
            data: {
              taskId: input.taskId,
              from: input.fromBotId,
              to: existing?.toBotId ?? '',
              title: input.title,
              status,
              direction: 'inbound',
              phase: 'delivered',
              summary: body.slice(0, 500),
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    }
  } catch (error) {
    log.warn(`writing the delivery card for task ${input.taskId} failed`, error);
  }

  if (status === 'completed') {
    try {
      await services.scheduleTaskMemoryDistill?.(input.taskId);
    } catch (error) {
      log.warn(`scheduling memory distillation for task ${input.taskId} failed`, error);
    }
  }

  await runtime.commit(
    () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
    ctx,
  );
}

type Waitable = {
  wait: (ctx: import('@earendil-works/chord').Context) => Promise<SettledSubmissionRecord>;
  abort: (ctx: import('@earendil-works/chord').Context) => Promise<'aborted' | 'already_placed' | 'settled' | 'not_found' | string>;
};

/**
 * 等这一提交结算，最多等整窗（不读 `startedAt`）。**函数体没动**：G3b 的 `app.work` 相位经注入端口调这一份。
 */
export async function waitBounded(
  submission: Waitable,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void },
  ctx: import('@earendil-works/chord').Context,
  timeoutMs: number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  let settled: SettledSubmissionRecord | undefined;
  const timedOut = await new Promise<boolean>((resolve) => {
    const disarm = runtime.setTimer(() => resolve(true), timeoutMs);
    submission
      .wait(ctx)
      .then((record) => {
        settled = record;
        disarm();
        resolve(false);
      })
      .catch(() => {
        disarm();
        resolve(false);
      });
  });
  if (!timedOut) return { timedOut: false, settled };
  const outcome = await submission.abort(ctx);
  if (outcome === 'settled') {
    settled = await submission.wait(ctx);
    return { timedOut: false, settled };
  }
  return { timedOut: true, settled };
}

async function stopSession(
  handle: { abort: (ctx: import('@earendil-works/chord').Context) => Promise<unknown> },
  ctx: import('@earendil-works/chord').Context,
  taskId: string,
): Promise<void> {
  try {
    await handle.abort(ctx);
  } catch (error) {
    log.warn(`aborting the work-order session of ${taskId} failed`, error);
  }
}

/**
 * 会话还忙吗（D131）。
 *
 * 入参收窄成 `conversationBusy` 一个成员，**函数体没动**：G3b 的 `app.work` 相位也调这一份（它拿不到整份
 * `PluginServices`），不再写第二份同样的探针。
 */
export async function sessionBusy(
  services: Pick<PluginServices, 'conversationBusy'>,
  conversationId: string,
): Promise<boolean> {
  if (!services.conversationBusy) return false;
  try {
    return await services.conversationBusy(conversationId);
  } catch (error) {
    log.warn(`reading whether ${conversationId} is busy failed`, error);
    return false;
  }
}

/** 会话里最后一条助手文本；入参收窄同上（只用到 `conversationById`）。 */
export async function readSessionAnswer(
  services: Pick<PluginServices, 'conversationById'>,
  conversationId: string,
  ctx: import('@earendil-works/chord').Context,
): Promise<string> {
  const conversation = await services.conversationById(conversationId);
  if (!conversation) return '';
  return sessionAnswer((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
}

/** Entry ids are global and monotonic, so a page window is an ID range. */
type EntryPage = { readonly items: readonly EntryRecord[]; readonly next?: Cursor };

/** `Conversation.entries()`: fork-aware raw history, including what a reset or compaction hid. */
export type ReadEntries = (
  query: { readonly minEntryId?: EntryId; readonly maxEntryId?: EntryId; readonly order?: 'ascending' | 'descending' },
  cursor: Cursor | undefined,
) => Promise<EntryPage>;

/** `Conversation.entries()` page size, and a cap so a session cannot page forever. */
export const ENTRY_PAGE = 100;
const MAX_PAGES = 20;

/**
 * The last assistant text in a session.
 *
 * A work-order session contains only that work order, so the last assistant text is the delivery — including
 * text written after a `message_task` steer. `read` is `undefined` when the session cannot be resolved.
 */
export async function sessionAnswer(read: ReadEntries | undefined): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      const text = lastAssistantText(record.model ?? []);
      if (text.trim()) return text;
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return '';
}

/**
 * The last provider error recorded in a session: the newest assistant message with `stopReason: 'error'`.
 *
 * `model_error` already carries the text in `settled.detail`; this covers the case where the run settled for another
 * reason but the session still holds the provider's words (a restart after a 429, say).
 */
export async function sessionProviderError(read: ReadEntries | undefined): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      const messages = (record.model ?? []) as readonly { role?: string; stopReason?: string; errorMessage?: string }[];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.role !== 'assistant' || message.stopReason !== 'error') continue;
        if (typeof message.errorMessage === 'string' && message.errorMessage.trim()) {
          return message.errorMessage.trim();
        }
      }
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return '';
}

async function readProviderError(
  services: PluginServices,
  conversationId: string,
  ctx: import('@earendil-works/chord').Context,
): Promise<string> {
  try {
    const conversation = await services.conversationById(conversationId);
    if (!conversation) return '';
    return await sessionProviderError((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
  } catch (error) {
    // The copy is a nicety; a broken read must not turn a named failure back into a fault.
    log.warn(`reading the provider error of ${conversationId} failed`, error);
    return '';
  }
}

/**
 * The answer this submission got, read from raw history.
 *
 * Kept for callers that still have a single submission's answer entry. A work-order session uses
 * `sessionAnswer` instead: a later steer lives in a different submission, and the delivery is the last
 * assistant text in the session.
 */
export async function answerFrom(
  settled: SettledSubmissionRecord,
  taskId: string,
  read: ReadEntries | undefined,
): Promise<string> {
  if (settled.status !== 'done' || !read) return '';

  const exact = await read({ minEntryId: settled.answer, maxEntryId: settled.answer }, undefined);
  const exactText = lastAssistantText(exact.items[0]?.model ?? []);
  if (exactText.trim()) return exactText;

  let cursor: Cursor | undefined;
  let ownTaskId: TaskId | undefined;
  let answer = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ minEntryId: settled.entry, order: 'ascending' }, cursor);
    for (const record of chunk.items) {
      const data = record.kind === 'app.bot-message'
        ? (record.data as { taskId?: string; direction?: string } | undefined)
        : undefined;
      if (data?.direction === 'request' && data.taskId === taskId) ownTaskId ??= record.byTaskId;
      if (endsInterval(record, taskId, ownTaskId)) return answer;
      const text = lastAssistantText(record.model ?? []);
      if (text.trim()) answer = text;
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return answer;
}

/** Whether this entry belongs to someone else's turn, which ends the interval we may read from. */
function endsInterval(record: EntryRecord, taskId: string, ownTaskId: TaskId | undefined): boolean {
  if (record.kind === 'app.chat') return true;
  if (record.kind !== 'app.bot-message') return false;
  const data = record.data as { taskId?: string; direction?: string } | undefined;
  if (data?.direction !== 'request') return false;
  if (data.taskId !== undefined) return data.taskId !== taskId;
  return ownTaskId !== undefined && record.byTaskId !== undefined && record.byTaskId !== ownTaskId;
}

/** The last assistant text in a context, which is the worker's answer. */
export function lastAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((part): part is { type: string; text: string } => typeof part === 'object' && part !== null && 'text' in part)
        .map((part) => part.text)
        .join('');
      if (text.trim()) return text;
    }
  }
  return '';
}

export type { ConversationId };
