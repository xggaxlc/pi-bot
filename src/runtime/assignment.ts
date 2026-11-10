import { defineTask } from '@earendil-works/pi-durable';
import type { ConversationId, Cursor, EntryId, EntryRecord, SettledSubmissionRecord, TaskId } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { assignRequestId, reportCopyRequestId, reportRequestId } from './work-ids.js';
import { createLogger } from '../log.js';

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

export type AssignmentState =
  | { phase: 'open' }
  | { phase: 'run'; dmConversationId: string; taskConversationId: string; startedAt: number }
  /**
   * The spec submission has settled, but a follow-up (`message_task`) is still running in the work-order
   * session. Park until that session is idle, then report the last assistant text. The task stays live.
   */
  | { phase: 'drain'; dmConversationId: string; taskConversationId: string; startedAt: number }
  | {
      phase: 'report';
      dmConversationId: string;
      taskConversationId: string;
      answer: string;
      status: TaskStatus;
    };

export interface AssignmentResult {
  answer: string;
  status: TaskStatus;
}

/**
 * One assigned work order, durable from creation to report (D128).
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
              content:
                `[来自同伴智能体 ${task.input.fromBotId} 的委派任务 #${task.input.taskId}]：\n${task.input.spec}\n\n` +
                '这是该工单的专属会话。做完把结论写在最后一条回复里：回合结束即交付。',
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
          if (waited.timedOut) {
            await stopSession(handle, ctx, task.input.taskId);
            services.updateTaskProgress(task.input.taskId, `超时（${task.input.timeoutMin} 分钟，工单会话已中止）`);
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  dmConversationId,
                  taskConversationId,
                  answer: '',
                  status: 'timeout' as TaskStatus,
                },
              }),
              ctx,
            );
            return;
          }

          // A steer/followUp admitted while this submission was in flight keeps the session busy after it
          // settles. Reporting now would hand the delegator the interrupted partial. Drain first.
          if (await sessionBusy(services, taskConversationId)) {
            await runtime.sleepUntil(runtime.now() + DRAIN_POLL_MS, { phase: 'drain', dmConversationId, taskConversationId, startedAt }, ctx);
            return;
          }

          const answer = await readSessionAnswer(services, taskConversationId, ctx);
          const settled = waited.settled;
          const status: TaskStatus = settled?.status === 'done' ? 'completed' : 'failed';
          if (status === 'failed' && settled && 'reason' in settled) {
            services.updateTaskProgress(task.input.taskId, `未完成: ${String(settled.reason)}`);
          }
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: { phase: 'report', dmConversationId, taskConversationId, answer, status },
            }),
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
          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          if (Date.now() - checkpoint.startedAt >= timeoutMs) {
            const handle = await services.conversationById(checkpoint.taskConversationId);
            if (handle) await stopSession(handle, ctx, task.input.taskId);
            services.updateTaskProgress(task.input.taskId, `超时（${task.input.timeoutMin} 分钟，工单会话已中止）`);
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  dmConversationId: checkpoint.dmConversationId,
                  taskConversationId: checkpoint.taskConversationId,
                  answer: '',
                  status: 'timeout' as TaskStatus,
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
          const status: TaskStatus = answer.trim() ? 'completed' : 'failed';
          if (status === 'failed') services.updateTaskProgress(task.input.taskId, '未完成: 工单会话没有产出文本');
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                dmConversationId: checkpoint.dmConversationId,
                taskConversationId: checkpoint.taskConversationId,
                answer,
                status,
              },
            }),
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'drain', error);
          throw error;
        }
      },

      report: async (task, runtime, ctx) => {
        const { answer, status, dmConversationId } = task.state.checkpoint;
        const existing = services.getTask(task.input.taskId);
        if (existing) {
          services.markTaskSettled(task.input.taskId, {
            status,
            answer,
            runtimeTaskId: String(runtime.taskId),
          });
        }

        const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
        const header =
          status === 'completed'
            ? `[任务 #${task.input.taskId} 完成] ${task.input.title}`
            : status === 'timeout'
              ? `[任务 #${task.input.taskId} 超时] ${task.input.title}`
              : `[任务 #${task.input.taskId} 未完成] ${task.input.title}`;
        const body = answer.trim() || '（执行方没有产出文本结果）';
        if (parent) {
          await parent.submit(
            {
              type: 'input',
              content: `${header}\n\n${body}\n\n请据此向用户汇报或决定下一步。`,
              whenBusy: 'followUp',
              requestId: reportRequestId(task.input.taskId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: existing?.toBotId ?? '',
                  to: task.input.fromBotId,
                  text: `${header}\n\n${body}`,
                  direction: 'reply',
                  taskId: task.input.taskId,
                  at: Date.now(),
                },
              },
            },
            ctx,
          );
        }

        // The executor's dm gets a display card, not an input: the work already happened in the work-order
        // session, and waking the dm would block the user for a receipt they can open on click.
        try {
          const dm = await runtime.conversation(conversationIdOf(dmConversationId), ctx);
          if (dm) {
            await dm.submit(
              {
                type: 'write',
                requestId: reportCopyRequestId(task.input.taskId),
                entry: {
                  kind: 'app.task-card',
                  data: {
                    taskId: task.input.taskId,
                    from: task.input.fromBotId,
                    to: existing?.toBotId ?? '',
                    title: task.input.title,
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
          log.warn(`writing the delivery card for task ${task.input.taskId} failed`, error);
        }

        if (status === 'completed') {
          try {
            await services.scheduleTaskMemoryDistill?.(task.input.taskId);
          } catch (error) {
            log.warn(`scheduling memory distillation for task ${task.input.taskId} failed`, error);
          }
        }

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
          ctx,
        );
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

type Waitable = {
  wait: (ctx: import('@earendil-works/chord').Context) => Promise<SettledSubmissionRecord>;
  abort: (ctx: import('@earendil-works/chord').Context) => Promise<'aborted' | 'already_placed' | 'settled' | 'not_found' | string>;
};

async function waitBounded(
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

async function sessionBusy(services: PluginServices, conversationId: string): Promise<boolean> {
  if (!services.conversationBusy) return false;
  try {
    return await services.conversationBusy(conversationId);
  } catch (error) {
    log.warn(`reading whether ${conversationId} is busy failed`, error);
    return false;
  }
}

async function readSessionAnswer(
  services: PluginServices,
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
