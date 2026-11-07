import { defineTask } from '@earendil-works/pi-durable';
import type { TaskId } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf } from './ids.js';
import { selfExecRequestId, selfReportRequestId } from './work-ids.js';
import { answerFrom, ENTRY_PAGE } from './assignment.js';
import { createLogger } from '../log.js';

const log = createLogger('self-run');

function failBoard(
  services: PluginServices,
  taskId: string,
  phase: 'open' | 'run' | 'awaiting',
  error: unknown,
): void {
  try {
    services.markTaskFailed(taskId, phase, error);
  } catch (writeError) {
    log.warn(`writing the board for ${taskId} after a failed ${phase} phase failed too`, writeError);
  }
}

export interface SelfRunInput {
  taskId: string;
  title: string;
  spec: string;
  botId: string;
  dmConversationId: string;
  timeoutMin: number;
}

export type SelfRunState =
  | { phase: 'open' }
  | { phase: 'run'; workerConversationId: string; startedAt: number }
  | { phase: 'report'; answer: string; status: TaskStatus };

export interface SelfRunResult {
  answer: string;
  status: TaskStatus;
}

/**
 * Background execution initiated autonomously by a bot inside its own DM conversation.
 *
 * Unlike `app.assignment` which bridges two bots and two distinct conversations, `app.self_run`
 * is owned by the DM conversation with `background: true`:
 * - DM is never blocked: user can continue sending messages in the DM while the worker runs;
 * - User clicking "stop" (abortThread) in the DM only interrupts foreground turns, leaving background workers running;
 * - `cancelTask` stops the task and automatically tears down the worker conversation;
 * - When worker completes, the conclusion is reported back to the DM as a clean follow-up input.
 */
export function createSelfRunTask(services: PluginServices) {
  return defineTask<SelfRunInput, SelfRunState, SelfRunResult, object>({
    name: 'app.self_run',
    version: 1,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        try {
          const { conversationId: workerConversationId } = await services.createTaskWorkerConversation({
            botId: task.input.botId,
            boardTaskId: task.input.taskId,
            title: task.input.title,
            depth: 1,
            runtimeTaskId: runtime.taskId as never,
          });

          services.attachTaskWorker(task.input.taskId, workerConversationId);
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: { phase: 'run', workerConversationId, startedAt: Date.now() } as const,
            }),
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'open', error);
          throw error;
        }
      },

      run: async (task, runtime, ctx) => {
        const workerConversationId = task.state.checkpoint.workerConversationId;
        let registered = false;
        try {
          const handle = await services.conversationById(workerConversationId);
          if (!handle) throw new Error(`后台会话丢失: ${workerConversationId}`);

          services.updateTaskProgress(task.input.taskId, '后台执行中');
          services.markTaskDriver(workerConversationId, task.input.taskId);
          registered = true;

          const submission = await handle.submit(
            {
              type: 'input',
              content: task.input.spec,
              whenBusy: 'followUp',
              requestId: selfExecRequestId(task.input.taskId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.botId,
                  to: task.input.botId,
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
            const outcome = await submission.abort(ctx);
            if (outcome !== 'settled') {
              services.updateTaskProgress(
                task.input.taskId,
                outcome === 'aborted'
                  ? `超时（${task.input.timeoutMin} 分钟，已撤回排队中任务）`
                  : `超时（${task.input.timeoutMin} 分钟，任务仍可能在后台跑完）`,
              );
              await runtime.commit(
                () => ({
                  status: 'running',
                  checkpoint: {
                    phase: 'report',
                    answer: '',
                    status: 'timeout' as TaskStatus,
                  },
                }),
                ctx,
              );
              return;
            }
            settled = await submission.wait(ctx);
          }

          let answer = '';
          if (settled?.status === 'done') {
            const workerConv = await services.conversationById(workerConversationId);
            answer = await answerFrom(settled, task.input.taskId, (query, cursor) =>
              workerConv?.entries(query, ENTRY_PAGE, cursor, ctx),
            );
          }
          const status: TaskStatus = settled?.status === 'done' ? 'completed' : 'failed';
          if (status === 'failed' && settled && 'reason' in settled) {
            services.updateTaskProgress(task.input.taskId, `未完成: ${String(settled.reason)}`);
          }
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                answer,
                status,
              },
            }),
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'run', error);
          throw error;
        } finally {
          if (registered) services.clearTaskDriver(workerConversationId, task.input.taskId);
        }
      },

      report: async (task, runtime, ctx) => {
        const { answer, status } = task.state.checkpoint;
        const existing = services.getTask(task.input.taskId);
        if (existing) {
          services.markTaskSettled(task.input.taskId, {
            status,
            answer,
            runtimeTaskId: String(runtime.taskId),
          });
        }

        const dm = await runtime.conversation(conversationIdOf(task.input.dmConversationId), ctx);
        if (dm) {
          const header =
            status === 'completed'
              ? `[后台任务 #${task.input.taskId} 完成] ${task.input.title}`
              : status === 'timeout'
                ? `[后台任务 #${task.input.taskId} 超时] ${task.input.title}`
                : `[后台任务 #${task.input.taskId} 未完成] ${task.input.title}`;
          const body = answer.trim() || '（后台执行没有产出文本结果）';
          const content = `${header}\n\n${body}`;

          await dm.submit(
            {
              type: 'input',
              content,
              whenBusy: 'followUp',
              requestId: selfReportRequestId(task.input.taskId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.botId,
                  to: task.input.botId,
                  text: content,
                  direction: 'reply',
                  taskId: task.input.taskId,
                  at: Date.now(),
                },
              },
            },
            ctx,
          );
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
      if (board) {
        services.markTaskCancelled(task.input.taskId);
      }
      const dm = await runtime.conversation(conversationIdOf(task.input.dmConversationId), ctx);
      if (dm) {
        await dm.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.note',
              data: {
                text: `后台任务 #${task.input.taskId}「${task.input.title}」已取消`,
                level: 'warn',
                at: Date.now(),
              },
            },
          },
          ctx,
        );
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`self-run task ${task.input.taskId} aborted`);
    },
  });
}
