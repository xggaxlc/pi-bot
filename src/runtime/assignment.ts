import { AssistantEntry, defineTask } from '@earendil-works/pi-durable';
import type { ConversationId, EntryRecord, SettledSubmissionRecord } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { createLogger } from '../log.js';

const log = createLogger('assignment');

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
  | { phase: 'run'; conversationId: string; startedAt: number }
  | { phase: 'report'; conversationId: string; answer: string; status: TaskStatus };

export interface AssignmentResult {
  answer: string;
  status: TaskStatus;
}

/**
 * One assigned task, durable from creation to report.
 *
 * `open`   resolves the target bot's own chat conversation (its dm) as the place the task runs.
 * `run`    submits the spec there (idempotent by requestId, queued behind a busy run), waits for the
 *          answer, and is bounded by a wall-clock timer plus the conversation's `maxTurns`.
 * `report` writes the board row, posts the result back into the delegator's conversation as a
 *          follow-up input, and only then settles.
 *
 * A crash at any point reruns that phase; the `requestId`s keep the submission and the report from
 * being sent twice.
 */
export function createAssignmentTask(services: PluginServices) {
  return defineTask<AssignmentInput, AssignmentState, AssignmentResult, object>({
    name: 'app.assignment',
    version: 1,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        const boardTask = services.getTask(task.input.taskId);
        const target = services.store.getBot(boardTask?.toBotId ?? '');
        if (!target) throw new Error(`任务目标 Bot 不存在: ${task.input.taskId}`);

        // The task runs in the target bot's own chat, so the UI shows a real conversation. `ensureDmThread`
        // commits on its own, so it stays outside the commit below: a nested commit would queue on that line.
        const dm = await services.ensureDmThread(target.id);
        const targetConvId = conversationKey(dm.id);

        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: { phase: 'run', conversationId: targetConvId, startedAt: Date.now() } as const,
          }),
          ctx,
        );

        if (boardTask) {
          services.db.upsertTask({
            ...boardTask,
            conversationId: targetConvId,
            updatedAt: Date.now(),
          });
        }
      },

      run: async (task, runtime, ctx) => {
        const conversationId = conversationIdOf(task.state.checkpoint.conversationId);
        const handle = await runtime.conversation(conversationId, ctx);
        if (!handle) throw new Error(`任务会话丢失: ${task.state.checkpoint.conversationId}`);
        const targetId = services.getTask(task.input.taskId)?.toBotId ?? '';

        // The dm keeps the whole chat, so `lastAssistantText` over it would return the previous task's
        // reply. This anchor is the newest entry before the hand-off; only what comes after it counts.
        const before = await runtime.context(conversationId, ctx);
        const anchor = before.entries.at(-1)?.id ?? 0;

        services.updateTaskProgress(task.input.taskId, '执行中');
        const submission = await handle.submit(
          {
            type: 'input',
            // The model still reads the bare spec; the entry is only what the transcript shows.
            content: task.input.spec,
            // The chat may be mid-run on another message: queue the task instead of failing the hand-off.
            whenBusy: 'followUp',
            requestId: `assign:${task.input.taskId}`,
            entry: {
              kind: 'app.bot-message',
              data: {
                from: task.input.fromBotId,
                to: targetId,
                text: task.input.spec,
                direction: 'request',
                taskId: task.input.taskId,
              },
            },
          },
          ctx,
        );

        const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
        let settled: Awaited<ReturnType<typeof submission.wait>> | undefined;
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

        if (timedOut) {
          // Only this hand-off is withdrawn (a queued one), never the whole dm: the chat may also be
          // running the user's own message, which a conversation abort would cut off.
          await submission.abort(ctx);
          services.updateTaskProgress(task.input.taskId, `超时（${task.input.timeoutMin} 分钟）`);
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                conversationId: task.state.checkpoint.conversationId,
                answer: '',
                status: 'timeout' as TaskStatus,
              },
            }),
            ctx,
          );
          return;
        }

        const view = await runtime.context(conversationId, ctx);
        const settledStatus = settled?.status === 'done' ? 'done' : 'failed';
        const answer = settled && settledStatus === 'done' ? answerFrom(view.entries, settled, anchor, task.input.taskId) : '';
        const status: TaskStatus = settledStatus === 'done' ? 'completed' : 'failed';
        if (status === 'failed' && settled && 'reason' in settled) {
          services.updateTaskProgress(task.input.taskId, `未完成: ${String(settled.reason)}`);
        }
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: {
              phase: 'report',
              conversationId: task.state.checkpoint.conversationId,
              answer,
              status,
            },
          }),
          ctx,
        );
      },

      report: async (task, runtime, ctx) => {
        const { answer, status } = task.state.checkpoint;
        const existing = services.getTask(task.input.taskId);
        if (existing) {
          services.db.upsertTask({
            ...existing,
            status,
            result: answer,
            progress: status === 'completed' ? '已完成' : existing.progress,
            error: status === 'failed' ? existing.error || '运行未产出结果' : existing.error,
            completedAt: Date.now(),
            updatedAt: Date.now(),
            runtimeTaskId: String(runtime.taskId),
          });
        }

        const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
        if (parent) {
          const header =
            status === 'completed'
              ? `[任务 #${task.input.taskId} 完成] ${task.input.title}`
              : status === 'timeout'
                ? `[任务 #${task.input.taskId} 超时] ${task.input.title}`
                : `[任务 #${task.input.taskId} 未完成] ${task.input.title}`;
          const body = answer.trim() || '（执行方没有产出文本结果）';
          await parent.submit(
            {
              type: 'input',
              content: `${header}\n\n${body}\n\n请据此向用户汇报或决定下一步。`,
              requestId: `report:${task.input.taskId}`,
              // The same entry, structurally: the UI shows a reply from the executor instead of
              // parsing the header line for a peer name.
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: existing?.toBotId ?? '',
                  to: task.input.fromBotId,
                  text: `${header}\n\n${body}`,
                  direction: 'reply',
                  taskId: task.input.taskId,
                },
              },
            },
            ctx,
          );
        }

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
          ctx,
        );
      },
    },

    abort: async (task, runtime, ctx) => {
      const board = services.getTask(task.input.taskId);
      if (board) {
        services.db.upsertTask({
          ...board,
          status: 'cancelled',
          progress: '已取消',
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
      }
      const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
      if (parent) {
        // A write (not an input) so the cancellation note is visible without waking the delegator.
        await parent.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.note',
              data: { text: `任务 #${task.input.taskId}「${task.input.title}」已取消`, level: 'warn' },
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

/**
 * The answer this submission got, read from the dm's active entries.
 *
 * The dm also holds every earlier turn, so the extraction has to be bounded: `settled.answer` names the
 * exact assistant entry, so another task's reply can never be read as ours. After a compaction moved the
 * head past it, fall back to the last assistant entry after the hand-off itself (its own placement when
 * the record names it, else the pre-submit anchor), stopping at the next task's request.
 */
export function answerFrom(
  entries: readonly EntryRecord[],
  settled: SettledSubmissionRecord,
  anchor: number,
  taskId: string,
): string {
  // An unanswered hand-off produced no answer: anything after it belongs to someone else.
  if (settled.status !== 'done') return '';
  const exact = entries.find((record) => record.id === settled.answer);
  const exactText = exact ? lastAssistantText(exact.model ?? []) : '';
  if (exactText.trim()) return exactText;
  const boundary = settled.entry ?? anchor;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i];
    if (record.id <= boundary) break;
    // The next hand-off in the same dm: our answer, if any, sits before it.
    if (record.kind === 'app.bot-message') {
      const data = record.data as { taskId?: string; direction?: string } | undefined;
      if (data?.direction === 'request' && data.taskId !== taskId) break;
    }
    const text = lastAssistantText(record.model ?? []);
    if (text.trim()) return text;
  }
  return '';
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

/** Read the answer of an answered submission; exported for the API layer. */
export async function readAnswer(
  conversation: { commit: (cb: (tx: unknown) => unknown, ctx: unknown) => Promise<unknown> },
  answerId: number,
): Promise<string> {
  try {
    const entry = (await conversation.commit(
      (tx) => (tx as { entry: (token: unknown, id: number) => unknown }).entry(AssistantEntry, answerId),
      undefined,
    )) as { model?: readonly { role: string; content?: unknown }[] } | undefined;
    return entry?.model?.[0] ? lastAssistantText([entry.model[0]]) : '';
  } catch {
    return '';
  }
}

export type { ConversationId };
