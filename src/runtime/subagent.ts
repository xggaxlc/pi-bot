import { defineTask } from '@earendil-works/pi-durable';
import type { SettledSubmissionRecord } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf } from './ids.js';
import { subagentReportRequestId, subagentSpecRequestId } from './work-ids.js';
import { ENTRY_PAGE, sessionAnswer } from './assignment.js';
import { createLogger } from '../log.js';

const log = createLogger('subagent');

export interface SubagentInput {
  runId: string;
  title: string;
  spec: string;
  botId: string;
  parentConversationId: string;
  timeoutMin: number;
}

export type SubagentState =
  | { phase: 'open' }
  | { phase: 'run'; subagentConversationId: string; startedAt: number }
  | { phase: 'report'; subagentConversationId: string; answer: string; status: TaskStatus };

export interface SubagentResult {
  answer: string;
  status: TaskStatus;
}

/**
 * One private subagent (D131). Owned by the parent conversation with `background: true`, so stopping the
 * parent does not kill it. The child session is owned by this harness task, so `abortTask` does stop it.
 *
 * `open` creates the session. `run` submits the spec and waits; the turn ending is the result. `report`
 * followUps that result into the parent. Nobody outside the owning bot can address the session.
 */
export function createSubagentTask(services: PluginServices) {
  return defineTask<SubagentInput, SubagentState, SubagentResult, object>({
    name: 'app.subagent_run',
    version: 1,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        const created = await services.createTaskWorkerConversation({
          botId: task.input.botId,
          boardTaskId: task.input.runId,
          title: task.input.title,
          depth: 1,
          runtimeTaskId: runtime.taskId as never,
        });
        const row = services.db.getSubagent(task.input.runId);
        if (row) {
          services.db.upsertSubagent({
            ...row,
            subagentConversationId: created.conversationId,
            runtimeTaskId: String(runtime.taskId),
            status: 'running',
            progress: '执行中',
            updatedAt: Date.now(),
          });
        }
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: {
              phase: 'run',
              subagentConversationId: created.conversationId,
              startedAt: Date.now(),
            } as const,
          }),
          ctx,
        );
      },

      run: async (task, runtime, ctx) => {
        const { subagentConversationId, startedAt } = task.state.checkpoint;
        const handle = await runtime.conversation(conversationIdOf(subagentConversationId), ctx);
        if (!handle) throw new Error(`分身会话丢失: ${subagentConversationId}`);
        const submission = await handle.submit(
          {
            type: 'input',
            content:
              `[私有分身 #${task.input.runId}] ${task.input.title}\n\n${task.input.spec}\n\n` +
              '做完把结论写在最后一条回复里。不要再开分身，也不要把任务派给自己。',
            whenBusy: 'followUp',
            requestId: subagentSpecRequestId(task.input.runId),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: task.input.botId,
                to: task.input.botId,
                text: task.input.spec,
                direction: 'request',
                taskId: task.input.runId,
                at: Date.now(),
              },
            },
          },
          ctx,
        );
        const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
        const waited = await waitBounded(submission, runtime, ctx, startedAt, timeoutMs);
        if (waited.timedOut) {
          try {
            await handle.abort(ctx);
          } catch (error) {
            log.warn(`aborting subagent ${task.input.runId} after timeout failed`, error);
          }
          note(services, task.input.runId, `超时（${task.input.timeoutMin} 分钟，分身会话已中止）`);
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                subagentConversationId,
                answer: '',
                status: 'timeout' as TaskStatus,
              },
            }),
            ctx,
          );
          return;
        }
        const answer = await readAnswer(services, subagentConversationId, ctx);
        const status: TaskStatus = waited.settled?.status === 'done' && answer.trim() ? 'completed' : 'failed';
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: { phase: 'report', subagentConversationId, answer, status },
          }),
          ctx,
        );
      },

      report: async (task, runtime, ctx) => {
        const { answer, status } = task.state.checkpoint;
        const row = services.db.getSubagent(task.input.runId);
        if (row && row.status !== 'cancelled') {
          services.db.upsertSubagent({
            ...row,
            status,
            result: answer,
            error: status === 'completed' ? '' : row.error || (status === 'timeout' ? '分身执行超时' : '分身没有产出文本'),
            progress: status === 'completed' ? '已完成' : status === 'timeout' ? '已超时' : '未完成',
            completedAt: Date.now(),
            updatedAt: Date.now(),
            runtimeTaskId: String(runtime.taskId),
          });
        }
        const parent = await runtime.conversation(conversationIdOf(task.input.parentConversationId), ctx);
        // A cancelled or already finished work order must not be woken by this follow-up. `type: 'input'`
        // starts another model turn (D118's false cancel, moved onto the work-order session). A dm parent
        // has no dedicated work-order row, so its follow-up still lands.
        const parentTerminal = parentWorkOrderIsTerminal(services, task.input.parentConversationId);
        if (parentTerminal) {
          log.info(
            `subagent ${task.input.runId} dropped follow-up: parent work order ${task.input.parentConversationId} is already terminal`,
          );
        }
        if (parent && row?.status !== 'cancelled' && !parentTerminal) {
          const header =
            status === 'completed'
              ? `[分身 #${task.input.runId} 完成] ${task.input.title}`
              : status === 'timeout'
                ? `[分身 #${task.input.runId} 超时] ${task.input.title}`
                : `[分身 #${task.input.runId} 未完成] ${task.input.title}`;
          const body = answer.trim() || '（分身没有产出文本结果）';
          await parent.submit(
            {
              type: 'input',
              content: `${header}\n\n${body}\n\n请据此向用户汇总，或决定下一步。`,
              whenBusy: 'followUp',
              requestId: subagentReportRequestId(task.input.runId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.botId,
                  to: task.input.botId,
                  text: `${header}\n\n${body}`,
                  direction: 'reply',
                  taskId: task.input.runId,
                  notice: 'subagent-done',
                  roundStatus: status === 'completed' ? 'done' : 'unanswered',
                  at: Date.now(),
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
      const row = services.db.getSubagent(task.input.runId);
      if (row && row.status !== 'completed' && row.status !== 'failed' && row.status !== 'timeout') {
        const specific = row.status === 'cancelled' && row.progress.trim() !== '';
        services.db.upsertSubagent({
          ...row,
          status: 'cancelled',
          progress: specific ? row.progress : '已取消',
          completedAt: row.completedAt ?? Date.now(),
          updatedAt: Date.now(),
        });
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`subagent ${task.input.runId} aborted`);
    },
  });
}

const TERMINAL_PARENT = new Set(['completed', 'failed', 'cancelled', 'timeout']);

/**
 * True when `parentConversationId` is a dedicated work-order session whose board row is already terminal.
 * Historical rows store the executor dm in `taskConversationId`; those are not this session, and a follow-up
 * into the dm is still delivered.
 *
 * A session owns one row, so the second condition (`taskConversationId !== conversationId`, i.e. "not a dm row")
 * stays in JS; the session lookup itself is an indexed query (D136) instead of a 2000-row page filtered in JS.
 */
function parentWorkOrderIsTerminal(services: PluginServices, parentConversationId: string): boolean {
  if (!parentConversationId) return false;
  const rows = services.db
    .listTasks({ taskConversationId: parentConversationId })
    .filter((task) => Boolean(task.taskConversationId) && task.taskConversationId !== task.conversationId);
  if (rows.length === 0) return false;
  return rows.every((task) => TERMINAL_PARENT.has(task.status));
}

function note(services: PluginServices, runId: string, progress: string): void {
  const row = services.db.getSubagent(runId);
  if (!row) return;
  services.db.upsertSubagent({ ...row, progress, updatedAt: Date.now() });
}

async function readAnswer(
  services: PluginServices,
  conversationId: string,
  ctx: import('@earendil-works/chord').Context,
): Promise<string> {
  const conversation = await services.conversationById(conversationId);
  if (!conversation) return '';
  return sessionAnswer((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
}

type Waitable = {
  wait: (ctx: import('@earendil-works/chord').Context) => Promise<SettledSubmissionRecord>;
  abort: (ctx: import('@earendil-works/chord').Context) => Promise<'aborted' | 'already_placed' | 'settled'>;
};

async function waitBounded(
  submission: Waitable,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void; now: () => number },
  ctx: import('@earendil-works/chord').Context,
  startedAt: number,
  timeoutMs: number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
  let settled: SettledSubmissionRecord | undefined;
  const timedOut = await new Promise<boolean>((resolve) => {
    const disarm = runtime.setTimer(() => resolve(true), remaining);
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
