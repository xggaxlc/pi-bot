import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy, defineTask } from '@earendil-works/pi-durable';
import { LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, EntryId, EntryRecord, Harness, Submission, TaskId } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import type { BotDb } from '../db.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { BoardTask, BotConfig, TaskAudience, TaskStatus } from '../domain/types.js';
import { createLogger } from '../log.js';
import { answerFrom, ENTRY_PAGE, type AssignmentInput } from './assignment.js';
import { assignRequestId, changeRequestId, MAX_BACKGROUND_ROUNDS, reportRequestId, selfExecRequestId, selfReportRequestId, workerDoneRequestId, workerMessageRequestId, workerSpecRequestId } from './work-ids.js';
import { foldChange, type FoldedChange } from './change-fold.js';
import { executionConversationId, taskAudience } from '../domain/types.js';
import type { ThreadDoc } from './docs.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import type { ThreadService } from './threads.js';
import type { PluginServices } from './services.js';

const log = createLogger('work');
const selfRunLog = createLogger('self-run');
const ctx: Context = BACKGROUND_CONTEXT;

/** How this one round ended: what `worker-done` reports (D57). */
type RoundOutcome = { status: 'done' | 'unanswered'; reason?: string };

/**
 * One background round that ended and whose `workerdone:` wake-up was never written (D112).
 *
 * `round` is the round's submission id, which is also the suffix of its wake-up request id — the same key
 * `postWorkerDone` uses, so posting a backfill is idempotent against a wake-up that did land after all.
 */
export interface UnannouncedRound {
  workerConversationId: string;
  round: string;
  outcome: RoundOutcome;
  /** How long this platform has known the round is unannounced (a restart resets it; it only feeds the warning). */
  ageMs: number;
}

/** A round that ended this long ago and still has no wake-up is a lost receipt, not a slow one (D112). */
const UNANNOUNCED_WARN_MS = 120_000;

/**
 * One worker conversation of a task, as the `worker:` parameter of `message_worker` / `cancel_worker` sees it (D114).
 *
 * Two spellings, one list: `conversationId` is exact but long, `ordinal` is short but positional — creation order, the
 * order the scan already returns. The error text hands the executor both, so a retry never has to guess.
 */
export interface WorkerSession {
  /** The worker conversation id — what `worker:` accepts verbatim. */
  conversationId: string;
  /** 1-based, creation order: the fallback spelling when the id is unknown. */
  ordinal: number;
  /** How this worker's newest background round stands, read from its own durable records. */
  state: 'running' | 'done' | 'unanswered' | 'idle';
}

const WORKER_STATE_LABEL: Record<WorkerSession['state'], string> = {
  running: '进行中',
  done: '已终态·完成',
  unanswered: '已终态·未完成',
  idle: '未见轮次',
};

const TERMINAL_TASK_STATUSES: readonly BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

/** How far to walk `TaskRecord.owner`. A tool call is a handful of hops (`pi.tool` → `pi.generation`). */
const OWNER_HOPS = 16;
/** Hand-off entries read from the active run, up to the first assistant message. */
const RUN_ENTRY_LIMIT = 40;

/**
 * Which board task `continue_in_background` may move (D115).
 *
 * `absent`: the call has no harness task id, so it is not a model tool call. The single-slot map still answers those.
 * `none`: the call is a real tool call and it is not inside a board task — the DM self-run path.
 */
export type ContinueDriver =
  | { kind: 'absent' }
  | { kind: 'none' }
  | { kind: 'live'; task: BoardTask }
  | { kind: 'terminal'; task: BoardTask }
  | { kind: 'ambiguous'; tasks: BoardTask[] };

function entryHasAssistant(entry: EntryRecord): boolean {
  return (entry.model ?? []).some((message) => message.role === 'assistant');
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

function failBoard(
  services: PluginServices,
  taskId: string,
  phase: 'open' | 'run' | 'awaiting',
  error: unknown,
): void {
  try {
    services.markTaskFailed(taskId, phase, error);
  } catch (writeError) {
    selfRunLog.warn(`writing the board for ${taskId} after a failed ${phase} phase failed too`, writeError);
  }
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
      open: async (task, runtime, context) => {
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
            context,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'open', error);
          throw error;
        }
      },

      run: async (task, runtime, context) => {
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
            context,
          );

          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          let settled: Awaited<ReturnType<typeof submission.wait>> | undefined;
          const timedOut = await new Promise<boolean>((resolve) => {
            const disarm = runtime.setTimer(() => resolve(true), timeoutMs);
            submission
              .wait(context)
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
            const outcome = await submission.abort(context);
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
                context,
              );
              return;
            }
            settled = await submission.wait(context);
          }

          let answer = '';
          if (settled?.status === 'done') {
            const workerConv = await services.conversationById(workerConversationId);
            answer = await answerFrom(settled, task.input.taskId, (query, cursor) =>
              workerConv?.entries(query, ENTRY_PAGE, cursor, context),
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
            context,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'run', error);
          throw error;
        } finally {
          if (registered) services.clearTaskDriver(workerConversationId, task.input.taskId);
        }
      },

      report: async (task, runtime, context) => {
        const { answer, status } = task.state.checkpoint;
        const existing = services.getTask(task.input.taskId);
        if (existing) {
          services.markTaskSettled(task.input.taskId, {
            status,
            answer,
            runtimeTaskId: String(runtime.taskId),
          });
        }

        const dm = await runtime.conversation(conversationIdOf(task.input.dmConversationId), context);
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
            context,
          );
        }

        if (status === 'completed') {
          try {
            await services.scheduleTaskMemoryDistill?.(task.input.taskId);
          } catch (error) {
            selfRunLog.warn(`scheduling memory distillation for task ${task.input.taskId} failed`, error);
          }
        }

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
          context,
        );
      },
    },

    abort: async (task, runtime, context) => {
      const board = services.getTask(task.input.taskId);
      if (board) {
        services.markTaskCancelled(task.input.taskId);
      }
      const dm = await runtime.conversation(conversationIdOf(task.input.dmConversationId), context);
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
          context,
        );
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
      selfRunLog.info(`self-run task ${task.input.taskId} aborted`);
    },
  });
}


/**
 * Everything one **board task** needs: dispatch it, steer it, cancel it, and keep the row honest about what the
 * harness is doing (D48). This is step 1 of the Work aggregate — a pure extraction, no behaviour change: the same
 * rows, the same `assign:`/`report:` request ids, the same progress strings, the same harness calls.
 *
 * Not here on purpose: the user's DM path (`sendUserMessage` / `abortThread` / the queued-input actions), bot
 * messaging, approvals, skills, settings, and the read models — `Platform` keeps those.
 */
export interface WorkDeps {
  db: BotDb;
  store: DomainStore;
  events: EventBus;
  threads: ThreadService;
  /** Late-bound: the harness only exists after `Platform.start()`. */
  harness(): Harness;
  /** Same reason: the assignment task is created in `start()`. */
  assignmentTask(): ReturnType<typeof import('./assignment.js').createAssignmentTask>;
  selfRunTask(): ReturnType<typeof createSelfRunTask>;
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  ensureDmThread(botId: string): Promise<Conversation>;
  /** D37's re-freeze hook, owned by `Platform` (it also serves bot messages). */
  refreshBeforeDispatch(conversationId: string): Promise<void>;
}

export class WorkService {
  constructor(private readonly deps: WorkDeps) {}

  /**
   * Rounds this process has seen terminal without a wake-up, keyed by `<worker>:<round>`, valued by the moment it was
   * first seen (D112). In-memory on purpose: it only measures how long the *audit* has been failing to repair a lost
   * receipt, it is not state anything else reads, and losing it in a restart costs one warning.
   */
  private readonly unannouncedSince = new Map<string, number>();

  /**
   * conversationId → board task id, one slot (D36 depth, and tool calls that have no harness task id).
   *
   * Not an identity. Several board tasks share one DM, and the later `markTaskDriver` overwrites the earlier one.
   * `continue_in_background` does not read this when the call carries a harness task id (D115).
   */
  private readonly taskDriver = new Map<string, string>();

  /**
   * Register the board task whose run is currently submitted into this conversation.
   * Depth accounting (D36) still reads it. A model tool call does not: see `resolveContinueDriver`.
   */
  markTaskDriver(conversationId: string, taskId: string): void {
    this.taskDriver.set(conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    // Only the task that registered may clear it: a later task may already own the conversation.
    if (this.taskDriver.get(conversationId) === taskId) this.taskDriver.delete(conversationId);
  }

  /**
   * 1 + the depth of the task driving `fromConversationId` — the number a child hand-off gets.
   *
   * Resolution order (D36): the registered driver task → the newest non-terminal board task that runs in this
   * conversation (covers a restart, where the map is empty) → 0, i.e. depth 1 for a user-driven conversation.
   */
  dispatchDepth(fromConversationId: string): number {
    const registered = this.taskDriver.get(fromConversationId);
    const registeredTask = registered ? this.deps.db.getTask(registered) : undefined;
    // A registration can outlive its task: the run phase clears it in a `finally` now, but a task that ended
    // *before* that fix (or any path that skipped the clear) would keep this conversation permanently deep —
    // a chain tail at `runtime.maxDepth` would then refuse every hand-off until a restart. Only a live row counts.
    const live = registeredTask && !TERMINAL_TASK_STATUSES.includes(registeredTask.status) ? registeredTask : undefined;
    const driver =
      live ??
      // Fallback: the conversation's newest non-terminal task. `limit: 500` is `listTasks`' page size cap (the
      // board is a display list, not a scan API): with more than 500 non-terminal rows the oldest are not seen,
      // so a very busy platform could under-report the depth by one level. Terminal rows never reach this list.
      this.deps.db
        .listTasks({ status: ['queued', 'running'], limit: 500 })
        // The conversation a task runs in may be its worker (D53): matching on `conversationId` alone made every
        // worker-driven hand-off look like depth 1, silently disabling `maxDepth` (D36).
        .filter((task) => executionConversationId(task) === fromConversationId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
    return (driver?.depth ?? 0) + 1;
  }

  /**
   * Where a dispatched task's result must be delivered (D121).
   *
   * A **cron run** executes in its own worker conversation (`taskId = sched:<scheduleId>`), and `finalizeRun`
   * archives that conversation the moment the run ends. A receipt addressed there wakes nobody — the thread is
   * `task` (never listed as a window) and archived on top — so a scheduled task could dispatch work and never learn
   * the answer. Dispatch therefore registers the bot's **DM** as the delegator: same bot, same depth rules, same
   * guard rails, but the answer lands where the bot (and the user) can act on it. The run's own execution context is
   * untouched: its model round still happens in the worker conversation.
   *
   * A **board task's** worker conversation is a different case and is left alone: it belongs to a live task, its owner
   * is the running assignment, and an input submitted there starts that worker's next round — the receipt is seen.
   */
  private async receiptConversation(
    conversationId: string,
    thread: ThreadDoc | undefined,
    botId: string,
  ): Promise<string> {
    if (!thread || thread.kind !== 'task' || !thread.taskId.startsWith('sched:')) return conversationId;
    const dm = await this.deps.ensureDmThread(botId);
    return String(dm.id);
  }

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    // 平级协作：任何 Bot 都能给任何 Bot 派活，没有权限层级。
    const { bot: fromBot, thread: fromThread } = await this.deps.whoIs(input.fromConversationId);
    const target = this.deps.store.getBot(input.toBotId);
    if (!target) {
      const candidates = this.deps.store.listBots().map((bot) => bot.id);
      return { ok: false, message: `未知 Bot「${input.toBotId}」。可用：${candidates.join(', ')}` };
    }
    // 护栏只有两条：不能派给自己、不能超过 runtime.maxDepth。
    if (target.id === fromBot.id) {
      return { ok: false, message: '不能把任务派给自己。' };
    }
    if (!input.title.trim() || !input.spec.trim()) {
      return { ok: false, message: 'title 和 spec 不能为空。' };
    }

    // One settings read for the whole dispatch: the guard rails below and the timeout further down share it, so
    // wiring them costs no extra yaml read (and needs no cache to invalidate after a save).
    const settings = resolveSettings(target.id).values;
    const configured = (key: string, fallback: number, min: number): number => {
      const value = Number(settings[key]);
      return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    };
    // 委派深度 = 驱动本次 run 的**看板任务**的 depth + 1（D36）。以前读的是发起方 DM 的 `AppThread.depth`，
    // 而 DM 文档写死 0、永不更新 → 从 DM 派活永远是 1，`runtime.maxDepth` 成了死代码（生产 163 条全 1）。
    const depth = this.dispatchDepth(input.fromConversationId);
    // `runtime.maxDepth` / `runtime.concurrency` are global-only settings (`overridable: false`), so the setting
    // wins and the per-bot fields are only a fallback for a value the settings layer cannot read.
    const maxDepth = configured(
      'runtime.maxDepth',
      Math.min(fromBot.maxDepth ?? DEFAULTS.maxDepth, target.maxDepth ?? DEFAULTS.maxDepth),
      1,
    );
    if (depth > maxDepth) {
      // 拒绝在这里就返回：不建 board 行、不落任何任务。
      return { ok: false, message: `协作链深度已达上限 ${maxDepth}（当前 depth ${depth}）。请自己完成，或把任务拆小。` };
    }
    // 记忆工具只改磁盘，`app.memory` 是**冻结**的快照；重冻只发生在提示词本来就要变的时刻（reset / 压缩 /
    // 改设置或人设 / 用户改记忆，见 D47），派活不经过那些路径（D37）。这里在投递前重冻一次，目标 Bot 才能
    // 看见刚写下的坑。失败只 warn：不阻断派活。
    try {
      const targetDm = await this.deps.ensureDmThread(target.id);
      await this.deps.refreshBeforeDispatch(String(targetDm.id));
    } catch (error) {
      log.warn(`refreshing ${target.id}'s memory before dispatch failed`, error);
    }

    const running = this.deps.db.countRunning(target.id);
    // `runtime.concurrency` is a normal setting now: `resolveSettings(target.id)` already merged global → bot, so a bot
    // that set its own limit is guarded by it and a bot that did not follows the global value (default 2). The second
    // argument only covers an unreadable settings file.
    const limit = configured('runtime.concurrency', 2, 1);
    if (running >= limit) {
      return { ok: false, message: `${target.id} 已经有 ${running} 个任务在跑（并发上限 ${limit}）。稍后再派，或先取消一个。` };
    }

    // D121: a cron run executes in its own worker conversation, which `finalizeRun` archives as the run ends. A
    // receipt addressed there wakes nobody (the thread is `task`, never listed, and archived on top), so the
    // dispatch would be a fake: the work happens and its answer is never seen. Report to the bot's DM instead.
    const fromConversationId = await this.receiptConversation(input.fromConversationId, fromThread, fromBot.id);

    const taskId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const board: BoardTask = {
      id: taskId,
      title: input.title,
      spec: input.spec,
      priority: input.priority ?? 'normal',
      status: 'queued',
      fromBotId: fromBot.id,
      fromConversationId,
      toBotId: target.id,
      conversationId: null,
      runtimeTaskId: null,
      depth,
      progress: '排队中',
      result: '',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
    };
    this.deps.db.upsertTask(board);
    this.deps.events.publish({ type: 'task', data: board });

    // The wall clock is the executor's working budget, so it follows the executor's settings
    // (`runtime.taskTimeoutMin`), not whoever dispatched the task.
    const assignedTimeout = Number(settings['runtime.taskTimeoutMin']);
    const assignmentInput: AssignmentInput = {
      taskId,
      title: input.title,
      spec: input.spec,
      fromBotId: fromBot.id,
      fromConversationId,
      timeoutMin: Number.isFinite(assignedTimeout) && assignedTimeout > 0 ? assignedTimeout : DEFAULTS.taskTimeoutMin,
    };

    try {
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.assignmentTask(), assignmentInput, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(fromConversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      this.deps.db.upsertTask({ ...board, runtimeTaskId, status: 'running', progress: '已派发，等待接单', updatedAt: Date.now() });
    } catch (error) {
      this.deps.db.upsertTask({
        ...board,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: Date.now(),
      });
      return { ok: false, message: `派发失败：${error instanceof Error ? error.message : String(error)}` };
    }

    // A task card in the delegator's thread so the hand-off is visible in the transcript. The
    // executor needs no card of its own: it runs on the spec as its user message.
    const delegator = await this.deps.harness().conversation(conversationIdOf(fromConversationId), ctx);
    await delegator?.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.task-card',
          data: {
            taskId,
            from: fromBot.id,
            to: target.id,
            title: input.title,
            status: this.deps.db.getTask(taskId)?.status ?? 'queued',
            at: Date.now(),
          },
        },
      },
      ctx,
    );

    return {
      ok: true,
      message: `任务 #${taskId} 已派给 ${target.id}（「${input.title}」）。完成或失败时会自动回到这个会话，你可以继续做别的事。`,
      task: this.deps.db.getTask(taskId),
    };
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    /** Which conversation this follow-up goes to (D125). Missing/unknown means `'bot'` — see `taskAudience`. */
    audience?: TaskAudience;
  }): Promise<{ ok: boolean; message: string }> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') {
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），如需继续请新建任务。` };
    }
    // **The executor's dm, never its worker** (D58 red line) — for the `'bot'` audience, which stays the only thing a
    // bot can reach. A cross-bot message is an instruction to a *bot*; the bot decides what its own background work
    // does. Reaching into `workerConversationId` there would let any delegator drive another bot's subagent directly,
    // which is exactly what a bot's autonomy is made of. `conversationId` is the dm (D1: never repurposed), so this is
    // also the conversation the board opens.
    //
    // D125 adds the other side of that line: the **human operator** of the task console is not a delegator, so an
    // instruction they type there can go straight into the worker conversation they are looking at. The audience is an
    // explicit argument and never inferred from the caller — `fromBotId` defaults to `task.fromBotId`, so identity
    // cannot tell an operator from the delegator (and defaulting to `'worker'` would break every caller that has not
    // been updated).
    const audience = taskAudience(input.audience);
    if (audience === 'worker' && !task.workerConversationId) {
      // Never quietly fall back to the dm: the operator asked for the background thread, and delivering to the dm
      // instead looks like success while the worker never sees it.
      return {
        ok: false,
        message: `任务 #${task.id} 还没有 worker 会话（可能未开始或已归档），无法直接给 worker 发消息。`,
      };
    }
    if (audience === 'worker' && input.mode === 'interrupt') {
      // The interrupt branch withdraws `assign:<id>`, which `run` submits into the **dm** (D60) — pointed at the worker
      // it would look for a hand-off that was never there and answer `not_found`, i.e. report success for nothing.
      return {
        ok: false,
        message: `任务 #${task.id} 的追加要求发给 worker 会话时不支持 interrupt（撤回排队中的派发是 dm 的事），请用 steer 或 followUp。`,
      };
    }
    const execConversation = audience === 'worker' ? task.workerConversationId : task.conversationId;
    if (!execConversation) {
      return { ok: false, message: `任务 #${task.id} 还没开始执行，稍后再试。` };
    }
    const conversation = await this.deps.harness().conversation(conversationIdOf(execConversation), ctx);
    if (!conversation) return { ok: false, message: '任务会话不存在' };
    // Same reason as `sendUserMessage`: this conversation was opened by id, not handed out by `ensureDmThread`.
    await this.deps.threads.ensureMaxTurns(execConversation);
    const text = `[任务 #${task.id} 追加要求]：\n\n${input.text}`;

    // An interrupt withdraws this task's own hand-off while it is still queued (the spec has not been picked up yet).
    // It is the *before-start* variant of a change; the rest of the path is the same and folds the same way. Only the
    // dm can do it: `audience: 'worker'` + `interrupt` was refused above, because the hand-off was never submitted
    // there (D125).
    let mode: 'steer' | 'followUp' = input.mode === 'followUp' ? 'followUp' : 'steer';
    let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
    if (input.mode === 'interrupt') {
      // `submissionByRequest` is a `Tx` read, not a `Harness` method: look the hand-off up in a read-only commit
      // (no writes before it, so no `ReadAfterWrite`), then withdraw it through `Harness.abortSubmission`. The hand-off
      // lives in this same dm — after D58 `execConversation` is the dm even for a background task, which is also where
      // `run` submits the spec.
      const conversationId = conversationIdOf(execConversation);
      const handoffId = await this.deps.harness().commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, assignRequestId(task.id));
        // Only a queued hand-off is worth withdrawing; a placed one is answered `already_placed` below.
        return record?.status === 'queued' ? record.id : undefined;
      }, ctx);
      handoff = handoffId
        ? await this.deps.harness().abortSubmission(handoffId, ctx, conversationId)
        : 'not_found';
      mode = handoff === 'aborted' ? 'followUp' : 'steer';
    } else {
      await this.deps.refreshBeforeDispatch(execConversation);
    }

    // One change at a time (D55): the new direction goes in first, then the still-queued previous one is withdrawn.
    // The base places one steer per tool round, so two queued changes would be executed in order — the abandoned one
    // first. The token is opaque and internal (never shown); it is only how the next change finds this one again.
    const token = randomUUID();
    const change = await this.admitChange(conversation, execConversation, { ...input, text }, token, mode, ctx, audience);
    this.recordPendingChange(task.id, token, audience);
    // Nothing here touches the worker's round bookkeeping: a background round is only started by `messageWorker`
    // (D58), and an operator's instruction is an *input* for the next round, not a round of its own. Marking it a
    // round would make the suspended assignment report this turn as if it were the worker's.

    const previous =
      change.previous === 'aborted'
        ? '上一版还排着队，已撤回，不会再执行。'
        : change.previous === 'already_placed'
          ? '上一版已经开跑、撤不回来，最迟本轮工具结束时切换。'
          : change.previous === 'settled'
            ? '上一版已经在上一轮里被执行过了。'
            : '';
    const withdrawnHandoff =
      handoff === 'aborted' ? `已撤回任务 #${task.id} 排队中的派发（原指令未执行）。` : '';
    const relay = task.workerConversationId
      ? '该任务的后台执行正在进行，已要求执行方用 message_worker 转达给它，它不会在这个会话里重做。'
      : '';
    // An operator's instruction went straight into the thread they are reading, so there is nothing to relay: the
    // 「已要求执行方转达」 sentence describes the dm path only (D125).
    const delivery =
      audience === 'worker'
        ? `已直接投递到任务 #${task.id} 的后台执行（${change.used}）。`
        : `已投递到任务 #${task.id}（${change.used}）。${relay}`;
    const when = change.used === 'steer' ? '它会在当前工具轮结束后看到。' : '它会在这一轮结束后被处理。';
    return {
      ok: true,
      message: [delivery, withdrawnHandoff, previous, when].filter(Boolean).join(''),
    };
  }

  /**
   * Admit a direction change and fold it onto the previous one (D55): submit first, withdraw the older still-queued
   * change second. `change-fold.ts` owns the order and the reason; this method only wires the two operations.
   *
   * The token is opaque and internal: it exists so the *next* change can rebuild this one's request id and withdraw it.
   * It never reaches the transcript, the prompt, a tool result or the UI — there is no product concept of a version.
   */
  private async admitChange(
    conversation: Conversation,
    execConversation: string,
    input: { taskId: string; text: string; fromBotId: string },
    token: string,
    mode: 'steer' | 'followUp',
    context: Context,
    audience: TaskAudience,
  ): Promise<FoldedChange> {
    const conversationId = conversationIdOf(execConversation);
    // Only the immediately previous change can still be queued: every change withdraws the one before it, so at most
    // one is pending at any time. Looking it up is a `Tx` read (same pattern as `cancelTask`), done before the submit
    // so the fold itself keeps the order submit → withdraw. The id is looked up whatever its status: a change that
    // already started must be *reported* as such (`already_placed`), not silently treated as absent — "cannot
    // withdraw this one" is information the delegator needs, and pretending there was nothing to withdraw is a lie.
    const previousToken = this.deps.db.pendingChange(input.taskId, audience);
    const previousId = previousToken
      ? await this.deps.harness().commit(async (tx) => {
          const record = await tx.submissionByRequest(conversationId, changeRequestId(input.taskId, previousToken));
          return record?.id;
        }, ctx)
      : undefined;
    return foldChange({
      hasPrevious: previousId !== undefined,
      submit: () =>
        this.admitTaskMessage(conversation, input, mode, context, {
          requestId: changeRequestId(input.taskId, token),
        }),
      abortPrevious: () => this.deps.harness().abortSubmission(previousId, context, conversationId),
    });
  }

  /**
   * Wake the executor up: one background round of task `taskId` has ended (D57).
   *
   * It is **not** the task's result — `report:<id>` stays the only "the task is finished" receipt. This message only
   * says "a round ended, go and check it", and it is delivered as a `followUp` so it never cuts into whatever the
   * executor is saying right now. The request id is per round (`workerdone:<worker>:<submissionOrCancelled>`), which is
   * what makes a replay after a crash cost no second entry.
   */
  async postWorkerDone(input: {
    taskId: string;
    workerConversationId: string;
    /** The round's submission id, or `cancelled` when the whole task was cancelled. */
    round: string;
    outcome: { status: 'done' | 'unanswered'; reason?: string } | 'cancelled';
    /**
     * This wake-up repairs a receipt that was never written (D112). The body says so, so neither the executor nor a
     * reader of the transcript mistakes it for a round that ended just now.
     */
    backfill?: boolean;
  }): Promise<boolean> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return false;
    const conversation = await this.deps.harness().conversation(conversationIdOf(task.conversationId ?? ''), ctx);
    if (!conversation) return false;
    // D120: the receipt is keyed by the worker that **actually ran this round**, not by whatever worker the caller
    // (or a checkpoint frozen when the task parked) named. `fresh: true` replaces the worker while the same task
    // waits, and keying by the old one filed one round twice — one receipt under a conversation that never ran it.
    const workerConversationId =
      input.round === 'cancelled'
        ? input.workerConversationId
        : (await this.workerRoundConversation({
            taskId: input.taskId,
            runtimeTaskId: task.runtimeTaskId ? Number(task.runtimeTaskId) : undefined,
            round: input.round,
            extraWorkerConversationIds: [input.workerConversationId, task.workerConversationId],
          })) ?? input.workerConversationId;
    const header = `[任务 #${task.id} 后台一轮结束] ${task.title}`;
    const body =
      input.outcome === 'cancelled'
        ? '这一轮不会再有结果：任务已被取消。'
        : input.outcome.status === 'done'
          ? '这一轮：已完成。'
          : `这一轮：未完成${input.outcome.reason ? `（${input.outcome.reason}）` : ''}。`;
    const marker = input.backfill ? '（回执丢失，补发）' : '';
    const text = `${header}${marker}\n${body}\n这不是整个任务的结果：你自己验收。满意就回复派活方（发起这个任务的人）；不满意就继续迭代，或用 message_task 给同一任务再开一轮。`;
    await conversation.submit(
      {
        type: 'input',
        content: text,
        // Never cut in: the executor may be talking to someone right now.
        whenBusy: 'followUp',
        requestId: workerDoneRequestId(workerConversationId, input.round),
        entry: {
          kind: 'app.bot-message',
          data: {
            from: task.toBotId,
            to: task.toBotId,
            text,
            // `direction: 'request'` and `taskId` are load-bearing, not decorative: `assignment.ts`
            // (`endsInterval` / the answer fallback scan) uses `direction === 'request' && taskId` to delimit which
            // assistant turn belongs to this task. A round-end notice is task-scoped in exactly that sense, so it keeps
            // both fields. `notice` is the **classification** marker the UI reads instead of matching the text prefix
            // (D123): this entry is neither a hand-off nor a result, it is a self-addressed "a round ended" notice.
            notice: 'worker-round',
            // The round outcome, so the banner can say 「· 已完成 / · 未完成 / · 已取消」 without reading the body.
            roundStatus: input.outcome === 'cancelled' ? 'cancelled' : input.outcome.status,
            direction: 'request',
            taskId: task.id,
            at: Date.now(),
          },
        },
      },
      ctx,
    );
    return true;
  }

  /**
   * Which worker conversation actually ran one background round (D120).
   *
   * A round's submission id says nothing about its conversation, and the `awaiting` checkpoint froze the worker that
   * existed when the task parked — `fresh: true` replaces that worker while the same task waits, so a receipt built
   * from the frozen id names a conversation that never ran the round (and, being a different idempotency key, adds a
   * second wake-up for a round that was already announced). The owner edge is what says it: round `n`'s spec
   * (`worker:<task>:<n>`) is admitted into exactly one conversation, and that is the conversation the receipt must name.
   *
   * `undefined` when the round is not found (the owner edge is gone, a legacy row, or the harness task is finished);
   * the caller falls back to the id it was given, which is what the pre-D120 code used unconditionally.
   */
  async workerRoundConversation(input: {
    taskId: string;
    /** The harness task id (the owner edge). `undefined` skips the owned-conversation scan. */
    runtimeTaskId: number | undefined;
    /** The round's submission id, as recorded in `worker_round_submission`. */
    round: string;
    extraWorkerConversationIds?: readonly (string | undefined)[];
  }): Promise<string | undefined> {
    const owned = input.runtimeTaskId
      ? await this.deps.harness().commit(
          async (tx) =>
            (
              await tx.scanConversations(
                { ownerTaskId: input.runtimeTaskId as never, order: 'ascending' },
                50,
              )
            ).items.map((record) => String(record.id)),
          ctx,
        )
      : [];
    const workers = [
      ...new Set([...owned, ...(input.extraWorkerConversationIds ?? []).filter((id): id is string => Boolean(id))]),
    ];
    if (workers.length === 0) return undefined;
    return this.deps.harness().commit(async (tx) => {
      for (const worker of workers) {
        const workerKey = conversationIdOf(worker);
        for (let round = 1; round <= MAX_BACKGROUND_ROUNDS; round += 1) {
          const submission = await tx.submissionByRequest(workerKey, workerSpecRequestId(input.taskId, round));
          if (submission && String(submission.id) === input.round) return worker;
        }
      }
      return undefined;
    }, ctx);
  }

  /**
   * Background rounds of `taskId` that ended and whose wake-up was never written (D112).
   *
   * The `awaiting` phase used to look at **one** cell — `worker_round_submission`, i.e. the *last* round the row was
   * told about. Two `continue_in_background` calls in the same turn used to race the round counter, open two worker
   * conversations and both use round 1; the row could only remember the second, so the first conversation's ending
   * never produced a `workerdone:` event and the executor waited forever. This walks what actually exists instead:
   * every worker conversation the harness task owns, every round spec admitted into it (`worker:<task>:<round>`, bounded
   * by the round cap), and whether the matching `workerdone:` request id is already in the executor's dm. The request
   * id stays the idempotency key, so "already announced" is the base's own answer — no new column, no migration.
   *
   * A round this platform has known about unannounced for {@link UNANNOUNCED_WARN_MS} is logged as a lost receipt:
   * that is the alarm for "nobody was ever going to tell the executor", and it is why the age is measured rather than
   * assumed. The clock starts when this process first saw the round (nothing durable records when a submission
   * settled), so a restart resets it; the backfill below is what actually repairs the loss.
   */
  async unannouncedWorkerRounds(input: {
    taskId: string;
    /** The harness task id: the owner edge that names this task's worker conversations. */
    runtimeTaskId: number;
    /** Workers named by the row/checkpoint, in case the owner edge is gone (a legacy or re-created row). */
    extraWorkerConversationIds?: readonly (string | undefined)[];
  }): Promise<UnannouncedRound[]> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task || TERMINAL_TASK_STATUSES.includes(task.status)) return [];
    const execConversation = conversationIdOf(task.conversationId ?? '');
    const owned = await this.deps.harness().commit(
      async (tx) =>
        (await tx.scanConversations({ ownerTaskId: input.runtimeTaskId as never }, 50)).items.map((record) =>
          String(record.id),
        ),
      ctx,
    );
    const workers = [
      ...new Set([...owned, ...(input.extraWorkerConversationIds ?? []).filter((id): id is string => Boolean(id))]),
    ];
    const found = await this.deps.harness().commit(async (tx) => {
      const rounds: { workerConversationId: string; round: string; outcome: RoundOutcome }[] = [];
      for (const worker of workers) {
        const workerKey = conversationIdOf(worker);
        for (let round = 1; round <= MAX_BACKGROUND_ROUNDS; round += 1) {
          const submission = await tx.submissionByRequest(workerKey, workerSpecRequestId(input.taskId, round));
          if (!submission || submission.type !== 'input') continue;
          if (submission.status !== 'done' && submission.status !== 'unanswered') continue;
          const roundId = String(submission.id);
          const announced = await tx.submissionByRequest(execConversation, workerDoneRequestId(worker, roundId));
          if (announced) continue;
          rounds.push({
            workerConversationId: worker,
            round: roundId,
            outcome:
              submission.status === 'done'
                ? { status: 'done' }
                : { status: 'unanswered', reason: submission.reason },
          });
        }
      }
      return rounds;
    }, ctx);

    const now = Date.now();
    const seen = new Set<string>();
    const missed = found.map((entry) => {
      const key = `${entry.workerConversationId}:${entry.round}`;
      seen.add(key);
      const since = this.unannouncedSince.get(key) ?? now;
      this.unannouncedSince.set(key, since);
      return { ...entry, ageMs: now - since };
    });
    // A round that is no longer missing (announced after all, or the task ended) drops its clock: this map lives as long
    // as the process, and an entry nobody asks about again is just a leak.
    for (const key of this.unannouncedSince.keys()) if (!seen.has(key)) this.unannouncedSince.delete(key);
    for (const round of missed) {
      if (round.ageMs < UNANNOUNCED_WARN_MS) continue;
      log.warn(
        `任务 #${input.taskId} 的后台轮 ${round.round} 已终态（${round.outcome.status}）仍有 ${Math.round(round.ageMs / 1000)}s 没有 workerdone 事件：` +
          `worker=${round.workerConversationId}`,
      );
    }
    return missed;
  }

  /**
   * Remember which change is currently waiting to be executed (D55). Internal plumbing between two `message_task`
   * calls: no text, tool result or UI reads it.
   */
  private recordPendingChange(taskId: string, token: string, audience: TaskAudience): void {
    const board = this.deps.db.getTask(taskId);
    if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
    this.deps.db.setPendingChange(taskId, token, audience);
    this.deps.events.publish({ type: 'task', data: board });
  }

  /**
   * Admit one instruction into the task's dm, preferring `mode` and falling back to `followUp` when a steer
   * is refused (a run that is not at a tool boundary cannot be steered). Never aborts the conversation.
   */
  private async admitTaskMessage(
    conversation: Conversation,
    input: { taskId: string; text: string; fromBotId: string },
    mode: 'steer' | 'followUp',
    context: Context,
    options: { requestId?: string; content?: string } = {},
  ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }> {
    const content = options.content ?? input.text;
    const send = (whenBusy: 'steer' | 'followUp') =>
      conversation.submit(
        {
          type: 'input',
          content,
          whenBusy,
          ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
          // Structured hand-off so the executor sees the bot-message card, same shape as sendBotMessage.
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: this.deps.db.getTask(input.taskId)?.toBotId ?? '',
              text: content,
              direction: 'request',
              taskId: input.taskId,
              at: Date.now(),
            },
          },
        },
        context,
      );
    try {
      return { submission: await send(mode), used: mode };
    } catch (error) {
      if (mode !== 'steer' || !(error instanceof ConversationBusy)) throw error;
      return { submission: await send('followUp'), used: 'followUp' };
    }
  }

  async cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    // A finished task is history: cancelling it again must not overwrite its result or final status.
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'timeout') {
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），不能再取消。` };
    }
    if (!task.runtimeTaskId) {
      this.deps.db.upsertTask({ ...task, status: 'cancelled', progress: '已取消（未启动）', updatedAt: Date.now(), completedAt: Date.now() });
      return { ok: true, message: `任务 #${task.id} 已在排队阶段取消。` };
    }
    // The hand-off that carries the spec is a *conversation submission*: a queued one used to run anyway, so a
    // "cancelled" task still cost a full model run and produced a result (measured). Withdraw it first, by request id,
    // before touching the task. Since P1 it lives in the task's own worker conversation, so a task-level abort reaches
    // the run that already started (D53); the withdrawal still comes first, because an abort cannot recall a queued
    // input — `Conversation.abort()` on the worker would work too, but it would also drop anything else queued there.
    // Same lookup as `messageTask`'s interrupt branch: `submissionByRequest` is a `Tx` read, so it runs in a
    // read-only commit (no writes before it, so no `ReadAfterWrite`).
    let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
    // The hand-off carrying the spec is submitted by `run` into the **dm** (`checkpoint.conversationId`), even for a
    // backgrounded task — D58 made `message_task` follow the same rule. Reading `executionConversationId()` here would
    // look for `assign:<id>` in the worker, where it never was (D60).
    const execConversation = task.conversationId;
    // P1: a worker conversation is owned by this task, so `abortTask` below stops its round. Before P1 the run was in a
    // shared dm that no task-level abort could touch — the "it may still finish" wording was true then, not now.
    const ownsRun = Boolean(task.workerConversationId);
    if (execConversation) {
      const conversationId = conversationIdOf(execConversation);
      const handoffId = await this.deps.harness().commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, assignRequestId(task.id));
        return record?.id;
      }, ctx);
      // `aborted` = the queued input is withdrawn; `already_placed` = the run took it and this round cannot be
      // stopped; `settled`/`not_found` = nothing left to withdraw (already ran, or never dispatched).
      if (handoffId !== undefined) handoff = await this.deps.harness().abortSubmission(handoffId, ctx, conversationId);
    }

    await this.deps.harness().abortTask(Number(task.runtimeTaskId) as TaskId, ctx);
    // The assignment task is gone from here on, so nobody else can tell the executor that its background round will
    // never finish. One message, its own request id: a replayed cancel cannot double-post it.
    if (task.workerConversationId) {
      try {
        await this.postWorkerDone({
          taskId: task.id,
          workerConversationId: task.workerConversationId,
          round: 'cancelled',
          outcome: 'cancelled',
        });
      } catch (error) {
        // Wake-up is bookkeeping: a failed post must not turn a successful cancel into an error.
        log.warn(`posting worker-done for the cancelled ${task.id} failed`, error);
      }
    }
    this.deps.db.upsertTask({
      ...task,
      status: 'cancelled',
      progress:
        handoff === 'aborted'
          ? '已取消（排队中的派发已撤回）'
          : handoff === 'already_placed'
            ? ownsRun
              ? '已取消（执行线程已中止）'
              : '已取消（该任务已在执行，无法撤回当前这一轮）'
            : input.reason
              ? `已取消：${input.reason}`
              : '已取消',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: this.deps.db.getTask(task.id)! });
    if (handoff === 'aborted') {
      return { ok: true, message: `任务 #${task.id} 已取消，排队中的派发已撤回（不会再被执行）。` };
    }
    if (handoff === 'already_placed') {
      // With a worker the abort above really stops the round; without one it does not, and saying otherwise would be a
      // lie. Legacy tasks (no `workerConversationId`) keep the honest warning.
      return {
        ok: true,
        message: ownsRun
          ? `任务 #${task.id} 已取消，它自己的执行线程已中止（不会再产生产出）。`
          : `任务 #${task.id} 已取消，但它已经在执行：当前这一轮无法撤回，执行方仍可能跑完（结果不会被收集）。`,
      };
    }
    return { ok: true, message: `任务 #${task.id} 已中止。` };
  }

  updateTaskProgress(taskId: string, progress: string): void {
    const task = this.deps.db.getTask(taskId);
    if (!task) return;
    const next = this.deps.db.upsertTask({ ...task, progress, updatedAt: Date.now() });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /**
   * An interrupt withdrew `taskId`'s hand-off before it ever ran, so nothing will ever collect its result: close
   * the row (D42). Same shape as `updateTaskProgress` — write, then publish — because a `failed` row has to reach
   * the board without waiting for the next poll.
   */
  markInterrupted(taskId: string): BoardTask | undefined {
    const task = this.deps.db.getTask(taskId);
    if (!task) return undefined;
    const next = this.deps.db.upsertTask({
      ...task,
      status: 'failed',
      progress: '用户打断：派发已被撤回，任务未执行',
      error: '用户打断：排队中的派发被撤回，任务没有执行；需要的话请重新派发。',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
    return next;
  }

  // ------------------------------------------------------- board-row transitions
  /**
   * The row's state transitions (D48 step 2). `assignment.ts` no longer writes the board itself: each phase calls
   * one of these **at the same point** it used to call `db.upsertTask`, and the fields are byte-for-byte what the
   * inline write produced (same `progress` strings, same `completedAt` moment, same conditional `error`/`progress`
   * rules). Nothing here touches the harness, so a row write can never be waiting on a `runtime.commit`.
   */

  /** `open` finished: the task runs in `conversationId` (the executor's dm). The row is the only place that records it. */
  markRunning(taskId: string, input: { conversationId: string }): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    this.deps.db.upsertTask({ ...board, conversationId: input.conversationId, updatedAt: Date.now() });
  }

  /**
   * The task moved its remaining work into its own background worker (D54): record where that is, on the **same row**.
   *
   * `conversationId` is untouched on purpose — it stays the executor's dm, which is what the UI opens and where the
   * reply copy goes (D1/D53). Re-reading the row keeps a concurrent writer from being clobbered by a stale spread.
   */
  attachTaskWorker(taskId: string, workerConversationId: string): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    const next = this.deps.db.upsertTask({ ...board, workerConversationId, updatedAt: Date.now() });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /**
   * Every worker conversation of `task`, oldest first (D114).
   *
   * Enumerated exactly the way the lost-receipt repair enumerates them (D112): `scanConversations({ ownerTaskId })`,
   * because the owner edge is what names a task's workers. That is why a second worker needed no column and no
   * migration — the row's single `workerConversationId` is only a pointer, not the list. The row pointer is appended as
   * a fallback for a legacy row whose owner edge is gone (it is what the single-pointer tools used to address).
   *
   * `state` comes from each worker's own round submissions (`worker:<task>:<round>`, bounded by the cap) so the executor
   * can tell "this one is still running" from "that one already answered" when picking one to steer.
   */
  async workerSessions(task: BoardTask): Promise<WorkerSession[]> {
    const owned = task.runtimeTaskId
      ? await this.deps.harness().commit(
          async (tx) =>
            (await tx.scanConversations({ ownerTaskId: Number(task.runtimeTaskId) as never, order: 'ascending' }, 50)).items.map(
              (record) => String(record.id),
            ),
          ctx,
        )
      : [];
    // Numeric ids are minted in creation order, so sorting by id *is* sorting by creation — and it also puts the row
    // pointer (when the scan missed it) in the position it was actually created in.
    const ids = [...new Set([...owned, ...(task.workerConversationId ? [task.workerConversationId] : [])])].sort(
      (left, right) => conversationIdOf(left) - conversationIdOf(right),
    );
    const states = await this.deps.harness().commit(async (tx) => {
      const found: WorkerSession['state'][] = [];
      for (const id of ids) {
        const workerKey = conversationIdOf(id);
        let state: WorkerSession['state'] = 'idle';
        for (let round = 1; round <= MAX_BACKGROUND_ROUNDS; round += 1) {
          const submission = await tx.submissionByRequest(workerKey, workerSpecRequestId(task.id, round));
          if (!submission) continue;
          state =
            submission.status === 'done'
              ? 'done'
              : submission.status === 'unanswered'
                ? 'unanswered'
                : 'running';
        }
        found.push(state);
      }
      return found;
    }, ctx);
    return ids.map((conversationId, index) => ({
      conversationId,
      ordinal: index + 1,
      state: states[index] ?? 'idle',
    }));
  }

  /**
   * Resolve the `worker:` argument of `message_worker` / `cancel_worker` (D114). Never guesses.
   *
   * - no `worker`: one worker means that one (the old behaviour); several means **refuse and list them**, because a
   *   wrong guess is silent — the executor believes it corrected worker A while B kept going off course, and it only
   *   finds out after reading a receipt for the wrong round. One extra round trip is cheaper than that.
   * - `worker`: an exact conversation id wins (a numeric string may be either), then a 1-based ordinal in creation
   *   order. Anything else — out of range, or a worker of another task — is refused with the same list.
   */
  private async pickWorker(
    task: BoardTask,
    requested: string | undefined,
    action: 'message' | 'cancel',
  ): Promise<{ session: WorkerSession } | { refusal: string }> {
    const sessions = await this.workerSessions(task);
    const verb = action === 'message' ? '投给' : '停';
    const list = sessions
      .map((session) => `  ${session.ordinal}. worker 会话 ${session.conversationId}（${WORKER_STATE_LABEL[session.state]}）`)
      .join('\n');
    const how = `用 worker 参数指定：会话 id（如 "${sessions[0]?.conversationId ?? ''}"）或序号（1..${sessions.length}，按创建顺序）。`;
    const wanted = (requested ?? '').trim();

    if (!wanted) {
      if (sessions.length === 1) return { session: sessions[0]! };
      if (sessions.length === 0) {
        return { refusal: `任务 #${task.id} 现在没有后台 worker，没有可${verb}的。` };
      }
      return {
        refusal:
          `任务 #${task.id} 有 ${sessions.length} 个后台 worker 并行在跑，不指定 worker 不知道该${verb}哪一个：\n${list}\n` +
          `${how}猜一个会把纠偏发错对象，所以这里不猜。`,
      };
    }

    const byId = sessions.find((session) => session.conversationId === wanted);
    if (byId) return { session: byId };

    const ordinal = /^\d+$/.test(wanted) ? Number(wanted) : undefined;
    if (ordinal !== undefined) {
      const byOrdinal = ordinal >= 1 ? sessions[ordinal - 1] : undefined;
      if (byOrdinal) return { session: byOrdinal };
    }

    log.warn(
      `${task.toBotId} 请求的 worker「${wanted}」不属于任务 #${task.id}（候选 ${sessions.length} 个：${sessions
        .map((session) => session.conversationId)
        .join(', ') || '无'}），已拒绝${action === 'message' ? '投递' : '停止'}`,
    );
    return {
      refusal:
        `worker「${wanted}」不是任务 #${task.id} 的后台 worker，不能${verb}它。` +
        (ordinal !== undefined ? `序号 ${ordinal} 超出范围（任务只有 ${sessions.length} 个 worker）。` : '') +
        `\n任务 #${task.id} 现在的后台 worker：\n${list || '  （没有）'}\n${how}`,
    };
  }

  /**
   * The **executor** sends a message to its own task's worker (D58). The only way anything reaches a worker after it was
   * created: no other bot has a route to it, by construction (see `messageTask`, which always addresses the dm).
   *
   * Gated exactly like `finishTask`: the task must be live, must have a worker, and must belong to this conversation
   * (`conversationId` is the executor's dm). A delegator calling it from its own dm matches no task and is refused.
   *
   * `worker` (D114) picks **which** worker of the task: the gate above is unchanged, it only chooses the target inside it.
   */
  async messageWorker(input: {
    conversationId: string;
    taskId?: string;
    text: string;
    /** Worker conversation id or 1-based ordinal (D114); required once a task has more than one worker. */
    worker?: string;
  }): Promise<{ ok: boolean; message: string; taskId?: string }> {
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    const candidates = this.deps.db
      .listTasks({ status: ['queued', 'running'], limit: 500 })
      .filter(
        (task) => task.conversationId === input.conversationId && Boolean(task.workerConversationId),
      );
    const pick = input.taskId
      ? candidates.find((task) => task.id === input.taskId)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!pick) {
      if (input.taskId) {
        return { ok: false, message: `任务 #${input.taskId} 不是这个会话里的后台任务。` };
      }
      return {
        ok: false,
        message:
          candidates.length === 0
            ? '这个会话里没有正在跑的后台任务。只有执行方、且只有这个任务已经转后台时，才能往它自己的 worker 投消息。'
            : `这个会话里有 ${candidates.length} 个后台任务在跑：${candidates
                .map((task) => `#${task.id}「${task.title}」`)
                .join('、')}。用 taskId 指明是哪一个。`,
      };
    }
    const chosen = await this.pickWorker(pick, input.worker, 'message');
    if ('refusal' in chosen) return { ok: false, message: chosen.refusal, taskId: pick.id };
    const workerConversationId = chosen.session.conversationId;
    const conversation = await this.deps.harness().conversation(conversationIdOf(workerConversationId), ctx);
    if (!conversation) return { ok: false, message: '后台会话不存在' };

    // One instruction at a time, folded exactly like a direction change (D55): admit the new one, then withdraw the
    // previous one **if it is still queued**. A worker places one steer per tool round, so two queued instructions
    // would be executed in order — the abandoned one first.
    const token = randomUUID();
    const workerKey = conversationIdOf(workerConversationId);
    const previousToken = this.deps.db.workerMessage(pick.id);
    const previousId = previousToken
      ? await this.deps.harness().commit(async (tx) => {
          const record = await tx.submissionByRequest(workerKey, workerMessageRequestId(pick.id, previousToken));
          return record?.id;
        }, ctx)
      : undefined;
    // Read before submitting: an instruction that lands in a round already running belongs to that round, an
    // instruction that starts a round *is* the round. Getting this wrong either reports a round the worker is still
    // running (a wake-up that says "finished" too early) or never reports the round this message started.
    const before = await this.deps.harness().snapshot(LiveDoc, workerKey, ctx);
    const roundInFlight = Boolean((before as { run?: unknown } | undefined)?.run);
    const folded = await foldChange({
      hasPrevious: previousId !== undefined,
      submit: () => this.admitWorkerMessage(conversation, pick, input.text, token, ctx),
      abortPrevious: () => this.deps.harness().abortSubmission(previousId, ctx, workerKey),
    });
    this.deps.db.setWorkerMessage(pick.id, token);
    if (!roundInFlight) this.deps.db.setWorkerRound(pick.id, String(folded.submission.id));

    const previous =
      folded.previous === 'aborted'
        ? '上一条还排着队，已撤回，后台不会再执行它。'
        : folded.previous === 'already_placed'
          ? '上一条后台已经取走、撤不回来，它和这一条都会被处理。'
          : folded.previous === 'settled'
            ? '上一条已经在这一轮里被执行过了。'
            : '';
    const when = folded.used === 'steer' ? '后台会在当前工具轮结束后看到它。' : '后台会在这一轮结束后处理它。';
    return {
      ok: true,
      taskId: pick.id,
      message: `已投给任务 #${pick.id} 的后台执行（worker 会话 ${workerConversationId}，第 ${folded.submission.id} 条）。${previous}${when}`,
    };
  }

  /**
   * Admit one instruction into the worker conversation, preferring `steer` (a worker inserted mid-round is worth more
   * than one queued behind a long round) and falling back to `followUp` when the run is not at a tool boundary.
   */
  private async admitWorkerMessage(
    conversation: Conversation,
    task: BoardTask,
    text: string,
    token: string,
    context: Context,
  ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }> {
    const send = (whenBusy: 'steer' | 'followUp') =>
      conversation.submit(
        {
          type: 'input',
          content: text,
          whenBusy,
          requestId: workerMessageRequestId(task.id, token),
          entry: {
            kind: 'app.bot-message',
            data: { from: task.toBotId, to: task.toBotId, text, direction: 'request', taskId: task.id, at: Date.now() },
          },
        },
        context,
      );
    try {
      return { submission: await send('steer'), used: 'steer' };
    } catch (error) {
      if (!(error instanceof ConversationBusy)) throw error;
      return { submission: await send('followUp'), used: 'followUp' };
    }
  }

  /**
   * The executor stops the **background execution of its own task** and nothing else (D59/D60): the worker's current
   * round ends, anything still queued in that conversation is withdrawn, and the board row is left untouched — still
   * `running`, because the task itself is still alive and the executor decides what happens next.
   *
   * Same ownership gate as `messageWorker`: the task must be live, must have a worker, and its `conversationId` must be
   * this conversation, so a delegator calling it from its own dm matches nothing. The abort is issued on the worker
   * conversation only: ownership edges point down, so the assignment that owns the worker keeps running and still
   * reports the round's ending through `worker-done` (D57).
   *
   * `worker` (D114) picks **which** worker of the task — the point of stopping one of two parallel workers; the gate
   * above is unchanged, and only the named conversation is aborted.
   */
  async cancelWorker(input: {
    conversationId: string;
    taskId?: string;
    /** Worker conversation id or 1-based ordinal (D114); required once a task has more than one worker. */
    worker?: string;
    /** Why the round is being stopped — recorded in the log, since a stop leaves nothing else behind. */
    reason?: string;
  }): Promise<{ ok: boolean; message: string; taskId?: string }> {
    const candidates = this.deps.db
      .listTasks({ status: ['queued', 'running'], limit: 500 })
      .filter((task) => task.conversationId === input.conversationId && Boolean(task.workerConversationId));
    const pick = input.taskId
      ? candidates.find((task) => task.id === input.taskId)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!pick) {
      if (input.taskId) {
        return { ok: false, message: `任务 #${input.taskId} 不是这个会话里的后台任务。` };
      }
      return {
        ok: false,
        message:
          candidates.length === 0
            ? '这个会话里没有正在跑的后台任务，没有可停的。只有执行方、且只有任务已经转后台时，才能停它自己的后台执行。'
            : `这个会话里有 ${candidates.length} 个后台任务在跑：${candidates
                .map((task) => `#${task.id}「${task.title}」`)
                .join('、')}。用 taskId 指明是哪一个。`,
      };
    }
    const chosen = await this.pickWorker(pick, input.worker, 'cancel');
    if ('refusal' in chosen) return { ok: false, message: chosen.refusal, taskId: pick.id };
    const workerConversationId = chosen.session.conversationId;
    const conversation = await this.deps.harness().conversation(conversationIdOf(workerConversationId), ctx);
    if (!conversation) return { ok: false, message: '后台会话不存在' };
    const round = this.deps.db.workerRound(pick.id);
    if (input.reason?.trim()) {
      log.info(`任务 #${pick.id} 的后台 worker ${workerConversationId} 被停止：${input.reason.trim()}`);
    }
    // `background: true` also reaches work the worker admitted as background (its own subagents, and a round admitted
    // with `background` — one of those survived a plain `abort()` in a probe). Ownership edges point down, so the abort
    // stops what the worker owns and never the assignment above it (asserted below in `worker-stop.test.ts`).
    await conversation.abort(ctx, { background: true });
    return {
      ok: true,
      taskId: pick.id,
      message:
        `后台执行已停${round ? `（第 ${round} 轮）` : ''}：worker 会话 ${workerConversationId}，任务 #${pick.id} 仍在进行中。` +
        '这一轮会以「未完成」收场，所以你还会收到一条 worker-done 回执；后台会话保留，接下来由你决定：' +
        '用 continue_in_background 在同一会话里开新一轮（fresh: true 换一个新会话），或者回到前台自己做，或者 finish_task 宣布结论。',
    };
  }

  /**
   * The executor declares *its own* task finished (D57): the only way a task that moved its work into the background
   * can end. It writes the announcement on the row; the suspended assignment picks it up (its `awaiting` phase polls)
   * and walks the existing `report` path, so the delegator gets the usual receipt with this summary.
   *
   * Deliberately narrow:
   * - only a task that is still live and still has a worker (a task that never left this conversation ends when its
   *   turn ends — its `report` comes from the phase, not from here);
   * - only a conversation that belongs to the task: **the executor's own dm** (`conversationId`) **or that task's worker
   *   conversation** (`workerConversationId`). Both are the executor acting on its own task — the dm is where it was
   *   asked, the worker is where the work now happens (`continue_in_background`). Anything else is refused (D130);
   * - `taskId` disambiguates when the executor has more than one background task waiting; without it, exactly one
   *   candidate must match, otherwise the answer lists them instead of guessing.
   */
  finishTask(input: {
    conversationId: string;
    taskId?: string;
    summary: string;
    status: 'completed' | 'failed';
  }): { ok: boolean; message: string; taskId?: string } {
    const candidates = this.deps.db
      .listTasks({ status: ['queued', 'running'], limit: 500 })
      .filter(
        (task) =>
          // dm **or** worker (D130): after `continue_in_background` the executor's tool call happens in the worker, so
          // matching `conversationId` alone refused every announcement made from the place the work actually is.
          (task.conversationId === input.conversationId || task.workerConversationId === input.conversationId) &&
          Boolean(task.workerConversationId) &&
          !task.announcedStatus,
      );
    const pick = input.taskId
      ? candidates.find((task) => task.id === input.taskId)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!pick) {
      if (input.taskId) {
        return {
          ok: false,
          message: `任务 #${input.taskId} 不是这个会话里等你宣布的后台任务。能宣布的会话只有两种：这个 Bot 的 DM，或该任务的 worker 会话。`,
        };
      }
      if (candidates.length === 0) {
        return {
          ok: false,
          message:
            '当前没有等你宣布的后台任务。普通任务在这一轮结束时自动回执，不需要 finish_task；要用它，先 continue_in_background 转后台。' +
            '（这类宣布只在这个 Bot 的 DM 或该任务的 worker 会话里有效。）',
        };
      }
      return {
        ok: false,
        message: `这个会话里有 ${candidates.length} 个后台任务在等宣布：${candidates
          .map((task) => `#${task.id}「${task.title}」`)
          .join('、')}。用 taskId 指明是哪一个。`,
      };
    }
    if (!this.announceTask(pick.id, { answer: input.summary, status: input.status })) {
      return { ok: false, message: `任务 #${pick.id} 已经结束（${pick.status}），不能再宣布。` };
    }
    return {
      ok: true,
      taskId: pick.id,
      message: `已宣布任务 #${pick.id} ${input.status === 'completed' ? '完成' : '失败'}。发起方会收到这条结论（含你写的正文）。`,
    };
  }

  /**
   * The executor announced a finished background task (D54): record it on the row, which is what the suspended
   * assignment task polls for. Until this appears the row stays `running` and the task stays live — on purpose: an
   * assignment that ended while its row is still `running` is what the startup reconciliation reads as a crash.
   *
   * Returns false for an unknown or already terminal row, so a late announcement cannot reopen a cancelled task.
   */
  announceTask(taskId: string, input: { answer: string; status: TaskStatus }): boolean {
    const board = this.deps.db.getTask(taskId);
    if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return false;
    const next = this.deps.db.upsertTask({
      ...board,
      announcedAnswer: input.answer,
      announcedStatus: input.status,
      updatedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
    return true;
  }

  /**
   * The live board task registered against `conversationId`, or `undefined`.
   *
   * Only tool calls that have **no** harness task id still use this (D115). A terminal row never counts, or a finished
   * task's registration would keep the door open. `continue_in_background` from a real model turn uses
   * `resolveContinueDriver` instead — this slot is overwritten whenever two assignments share the DM.
   */
  driverTask(conversationId: string): BoardTask | undefined {
    const registered = this.taskDriver.get(conversationId);
    if (registered) {
      const row = this.deps.db.getTask(registered);
      if (row && !TERMINAL_TASK_STATUSES.includes(row.status)) return row;
    }
    return undefined;
  }

  isTerminalDriver(conversationId: string): boolean {
    const registered = this.taskDriver.get(conversationId);
    if (registered) {
      const row = this.deps.db.getTask(registered);
      if (row && TERMINAL_TASK_STATUSES.includes(row.status)) return true;
    }
    return false;
  }

  /**
   * Which board task a `continue_in_background` call belongs to (D115).
   *
   * The conversation id is not an identity: several board tasks share one DM, and `taskDriver` keeps one of them.
   * A model tool call carries `ToolExecutionApi.taskId`. The reads are the public ones that API already exposes
   * (`Harness.getTask` is the same Session read as `ToolExecutionApi.getTask`, plus `LiveDoc` via `snapshot`,
   * `Tx.conversation`, and `Conversation.entries`):
   *
   * 1. Walk `TaskRecord.owner`. `pi.generation` is conversation-owned, so a DM tool call's chain stops there and
   *    does **not** reach `app.assignment`. When an ancestor *is* `app.assignment` / `app.self_run`, its `input.taskId`
   *    is the board id; a harness task id that is exactly one row's `runtime_task_id` matches too.
   * 2. Otherwise the conversation's `owner.taskId`. A worker conversation is owned by the assignment / self-run
   *    harness task (`createTaskWorkerConversation`), which is the board row's `runtime_task_id`.
   * 3. Otherwise the active `pi.live.run`, when this call's ancestor is that run. The board id is already on the
   *    hand-off entry (`app.bot-message`, `direction: 'request'`, `data.taskId`) — the same entry the assignment
   *    submits. No second identity map.
   *
   * No harness task id → `absent`. The caller keeps the single-slot map for those invocations only.
   */
  async resolveContinueDriver(
    conversationId: string,
    harnessTaskId: number | undefined,
    context: Context,
  ): Promise<ContinueDriver> {
    if (harnessTaskId == null || !Number.isFinite(harnessTaskId)) return { kind: 'absent' };
    const harness = this.deps.harness();
    const chain = await this.ownerChain(harness, harnessTaskId, context);
    for (const record of chain) {
      const matched = this.matchHarnessTask(record);
      if (matched) return this.noteMapMismatch(conversationId, matched);
    }
    const ownerTaskId = await harness.commit(
      async (tx) => (await tx.conversation(conversationIdOf(conversationId)))?.owner?.taskId,
      context,
    );
    if (ownerTaskId != null) {
      const owner = await harness.getTask(ownerTaskId, context);
      const matched = this.matchHarnessTask(owner ?? { id: ownerTaskId, kind: '', input: undefined });
      if (matched) return this.noteMapMismatch(conversationId, matched);
    }
    const live = await harness.snapshot(LiveDoc, conversationIdOf(conversationId), context);
    const run = live?.run;
    const inRun = run != null && chain.some((record) => String(record.id) === String(run.taskId));
    if (!inRun) {
      if (run) {
        log.info(
          `continue_in_background harness 任务 ${harnessTaskId} 不在当前 run ${String(run.taskId)} 上，不当作看板任务`,
        );
      }
      return { kind: 'none' };
    }
    const boards = await this.boardsInRun(conversationId, run.first, context);
    return this.noteMapMismatch(conversationId, this.classifyBoards(boards));
  }

  private async ownerChain(
    harness: Harness,
    harnessTaskId: number,
    context: Context,
  ): Promise<{ id: TaskId; kind: string; input: unknown }[]> {
    const chain: { id: TaskId; kind: string; input: unknown }[] = [];
    let current: TaskId | undefined = harnessTaskId as TaskId;
    const seen = new Set<string>();
    for (let hop = 0; hop < OWNER_HOPS && current != null; hop += 1) {
      const key = String(current);
      if (seen.has(key)) break;
      seen.add(key);
      const record = await harness.getTask(current, context);
      if (!record) break;
      chain.push({ id: record.id, kind: record.kind, input: record.input });
      current = record.owner;
    }
    return chain;
  }

  /**
   * The board row a harness task *is*, when it is one.
   * `app.assignment` / `app.self_run` carry the board id on `input`. Any other kind matches only when its id is
   * some row's `runtime_task_id` (the worker's owner edge).
   */
  private matchHarnessTask(record: { id: TaskId | number; kind: string; input: unknown }): ContinueDriver | undefined {
    if (record.kind === 'app.assignment' || record.kind === 'app.self_run') {
      const boardId = (record.input as { taskId?: unknown } | null)?.taskId;
      if (typeof boardId === 'string' && boardId) {
        const row = this.deps.db.getTask(boardId);
        if (row) return this.classifyBoard(row);
      }
    }
    const rows = this.deps.db.tasksByRuntimeId(String(record.id));
    if (rows.length === 0) return undefined;
    if (rows.length === 1) return this.classifyBoard(rows[0]!);
    const live = rows.filter((row) => !TERMINAL_TASK_STATUSES.includes(row.status));
    if (live.length === 1) return this.classifyBoard(live[0]!);
    return { kind: 'ambiguous', tasks: live.length > 0 ? live : rows };
  }

  private async boardsInRun(conversationId: string, first: EntryId | undefined, context: Context): Promise<BoardTask[]> {
    if (first == null) return [];
    const handle = await this.deps.harness().conversation(conversationIdOf(conversationId), context);
    if (!handle) return [];
    const page = await handle.entries({ minEntryId: first, order: 'ascending' }, RUN_ENTRY_LIMIT, undefined, context);
    const found: BoardTask[] = [];
    const seen = new Set<string>();
    const add = (task: BoardTask | undefined) => {
      if (!task || seen.has(task.id)) return;
      seen.add(task.id);
      found.push(task);
    };
    for (const entry of page.items) {
      if (entry.id !== first) {
        if (entry.kind === 'app.chat') break;
        if (entryHasAssistant(entry)) break;
      }
      if (entry.kind !== 'app.bot-message') continue;
      const data = entry.data as { taskId?: unknown; direction?: unknown } | undefined;
      if (data?.direction === 'request' && typeof data.taskId === 'string') add(this.deps.db.getTask(data.taskId));
      if (entry.byTaskId != null) {
        const rows = this.deps.db.tasksByRuntimeId(String(entry.byTaskId));
        if (rows.length === 1) add(rows[0]);
      }
    }
    return found;
  }

  private classifyBoard(task: BoardTask): ContinueDriver {
    return TERMINAL_TASK_STATUSES.includes(task.status) ? { kind: 'terminal', task } : { kind: 'live', task };
  }

  private classifyBoards(tasks: BoardTask[]): ContinueDriver {
    if (tasks.length === 0) return { kind: 'none' };
    if (tasks.length === 1) return this.classifyBoard(tasks[0]!);
    return { kind: 'ambiguous', tasks };
  }

  /** The map is not the answer. Say so when it would have named a different task, once per call. */
  private noteMapMismatch(conversationId: string, resolved: ContinueDriver): ContinueDriver {
    const registered = this.taskDriver.get(conversationId);
    if (!registered) return resolved;
    const resolvedId =
      resolved.kind === 'live' || resolved.kind === 'terminal'
        ? resolved.task.id
        : resolved.kind === 'ambiguous'
          ? resolved.tasks.map((task) => task.id).join(',')
          : undefined;
    if (resolvedId !== registered) {
      log.info(
        `continue_in_background 不采用会话 ${conversationId} 的登记 #${registered}，harness 解析为 ${resolvedId ?? '无看板任务'}`,
      );
    }
    return resolved;
  }

  /**
   * Autonomous sub-agent creation in bot's DM conversation (without an active delegating task).
   *
   * A bot in its direct chat with the user can move heavy work into an isolated background worker thread:
   * - Validates that the conversation is the bot's own DM;
   * - Respects the bot's concurrency limit (`runtime.concurrency`);
   * - Inserts a `BoardTask` where fromBotId === toBotId === bot.id, depth: 1, status: 'running';
   * - Creates `app.self_run` task owned by the DM with `background: true`, so user stop in DM does not kill it;
   * - Returns feedback guiding the bot to conclude its turn with a short confirmation to the user.
   */
  async startDmSelfRun(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
  }): Promise<{ ok: boolean; message: string; taskId?: string }> {
    const { bot, thread } = await this.deps.whoIs(input.conversationId);
    if (!thread || thread.kind !== 'dm' || thread.botId !== bot.id) {
      return { ok: false, message: '只有 Bot 的主对话（DM）支持直接自建后台子 Agent（定时任务执行会话里不可用：请在本轮做完，或用 assign_task 派出去）。' };
    }

    const running = this.deps.db.countRunning(bot.id);
    const settings = resolveSettings(bot.id).values;
    const configured = (key: string, fallback: number, min: number): number => {
      const value = Number(settings[key]);
      return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    };
    const limit = configured('runtime.concurrency', 2, 1);
    if (running >= limit) {
      return {
        ok: false,
        message: `${bot.name || bot.id} 当前已有 ${running} 个任务在后台运行（并发上限 ${limit}）。请在前台完成本次任务，或等待后台任务结束后再试。`,
      };
    }

    const taskId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const text = input.done?.trim() ? `${input.spec}\n\n完成标准：${input.done.trim()}` : input.spec;
    const title = (input.title ?? '').trim() || input.spec.slice(0, 40).replace(/\s+/g, ' ');

    const board: BoardTask = {
      id: taskId,
      title,
      spec: text,
      priority: 'normal',
      status: 'running',
      fromBotId: bot.id,
      toBotId: bot.id,
      fromConversationId: input.conversationId,
      conversationId: input.conversationId,
      runtimeTaskId: null,
      depth: 1,
      progress: '已启动后台执行',
      result: '',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
    };
    this.deps.db.upsertTask(board);
    this.deps.events.publish({ type: 'task', data: board });

    const timeoutMin = configured('runtime.taskTimeoutMin', DEFAULTS.taskTimeoutMin, 1);
    const selfRunInput: SelfRunInput = {
      taskId,
      title,
      spec: text,
      botId: bot.id,
      dmConversationId: input.conversationId,
      timeoutMin,
    };

    try {
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.selfRunTask(), selfRunInput, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(input.conversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      this.deps.db.upsertTask({ ...board, runtimeTaskId, updatedAt: Date.now() });
      this.deps.events.publish({ type: 'task', data: this.deps.db.getTask(taskId)! });
    } catch (error) {
      this.deps.db.upsertTask({
        ...board,
        status: 'failed',
        progress: '启动失败',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: Date.now(),
        completedAt: Date.now(),
      });
      this.deps.events.publish({ type: 'task', data: this.deps.db.getTask(taskId)! });
      return { ok: false, message: `启动后台子 Agent 失败：${error instanceof Error ? error.message : String(error)}` };
    }

    return {
      ok: true,
      taskId,
      message: '已转到后台，完成后直接在这个对话里汇报。请不要再调用其他工具，说一句话向用户确认即可。',
    };
  }

  /** `report` settled the task: status, answer and the harness task id all land together. */
  markSettled(
    taskId: string,
    input: { status: TaskStatus; answer: string; runtimeTaskId: string; error?: string },
  ): void {
    const existing = this.deps.db.getTask(taskId);
    if (!existing) return;
    // Terminal rows stay terminal (D119): a row settled by the delete of its executor (`failed`) or cancelled by hand
    // must not be flipped to `completed` by a report that arrives afterwards — the executor is gone, so there is no one
    // left to have verified that answer, and a late write would make the row disagree with what the delegator was told.
    if (TERMINAL_TASK_STATUSES.includes(existing.status)) return;
    const progress =
      input.status === 'completed'
        ? '已完成'
        : input.status === 'failed'
          ? input.error || existing.error || '执行中断或失败'
          : input.status === 'timeout'
            ? input.error || existing.error || '执行超时'
            : existing.progress;
    const error =
      input.status === 'failed'
        ? input.error || existing.error || '运行未产出结果'
        : input.status === 'timeout'
          ? input.error || existing.error || '任务执行超时'
          : existing.error;
    const next = this.deps.db.upsertTask({
      ...existing,
      status: input.status,
      result: input.answer,
      progress,
      error,
      completedAt: Date.now(),
      updatedAt: Date.now(),
      runtimeTaskId: input.runtimeTaskId,
    });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /** The `abort` phase. A row `cancelTask` already annotated keeps its progress (D38). */
  markCancelled(taskId: string): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    // Terminal rows stay terminal (D119): the abort of a task whose executor was deleted arrives after the delete
    // settled the row as `failed`, and flipping it to `cancelled` would rewrite the reason the delegator was told.
    // A row `cancelTask` already wrote is `cancelled` already, so this early exit keeps its specific progress too.
    if (TERMINAL_TASK_STATUSES.includes(board.status) && board.status !== 'cancelled') return;
    // `cancelTask` writes the specific line («排队中的派发已撤回» / «已在执行，无法撤回当前这一轮») *after* it awaits
    // `abortTask`, while the harness marks first and schedules this invocation afterwards — so this phase may land
    // after that write. Keep a cancelled row's progress: flattening it back to 「已取消」 loses the only place that
    // says whether the queued hand-off was actually withdrawn.
    const specific = board.status === 'cancelled' && board.progress.trim() !== '';
    const next = this.deps.db.upsertTask({
      ...board,
      status: 'cancelled',
      progress: specific ? board.progress : '已取消',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /**
   * A phase threw. The harness marks the task faulted, but nothing else would write the board row — it used to
   * stay `running` forever, and `runtime.concurrency` counts those rows. Terminal rows are left alone.
   */
  markFailed(taskId: string, phase: 'open' | 'run' | 'awaiting', error: unknown): void {
    const board = this.deps.db.getTask(taskId);
    if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
    const next = this.deps.db.upsertTask({
      ...board,
      status: 'failed',
      progress: `失败（${phase} 阶段）`,
      error: error instanceof Error ? error.message : String(error),
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /**
   * Settle every unfinished task whose **executor** is a bot that is about to be deleted (D119).
   *
   * A deleted executor can never call `finish_task`, so its `running` rows are orphaned: nobody can settle them, the
   * task only ends at `runtime.taskTimeoutMin` (180 min by default), and until it does `tasks.running` still counts
   * them — re-creating the bot with the same id is then refused with «已经有 N 个任务在跑» (the quota is held by rows
   * whose executor does not exist). Cancelling by hand was the only escape; this is that, done by the delete.
   *
   * What it does per row, in this order: stop the harness task (the run and every conversation it owns, i.e. the
   * background workers), settle the row as `failed` with a reason that names the deleted bot, then tell the delegator
   * in its own conversation — with the **same request id the report phase would use**, so a task that somehow still
   * reports can never produce a second copy of the same news. `failed`, not `cancelled`: nobody decided to stop this
   * work (D119); it could not be completed, and the delegator may want to re-dispatch it elsewhere.
   */
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    const rows = this.deps.db.listTasks({ botId: input.botId, status: ['queued', 'running'], limit: 500 });
    let settled = 0;
    for (const row of rows) {
      // Stop the machinery first: the assignment is parked in `awaiting` (or running), and an abort is what stops its
      // sleep, its run and the worker conversations it owns. A failure here must not keep the row alive — the row is
      // the product state and an executor that no longer exists cannot finish it either way.
      if (row.runtimeTaskId) {
        try {
          await this.deps.harness().abortTask(Number(row.runtimeTaskId) as TaskId, ctx);
        } catch (error) {
          log.warn(`aborting the harness task of the deleted bot ${input.botId} (task ${row.id}) failed`, error);
        }
      }
      const next = this.deps.db.upsertTask({
        ...row,
        status: 'failed',
        progress: `失败（执行方已删除）`,
        error: `执行方 Bot「${input.botName}」已被删除，任务无法继续，已标记失败。`,
        updatedAt: Date.now(),
        completedAt: Date.now(),
      });
      this.deps.events.publish({ type: 'task', data: next });
      settled += 1;
      await this.notifyDelegatorExecutorGone(next, input.botName);
    }
    if (settled > 0) {
      log.warn(`settled ${settled} unfinished task(s) of the deleted bot ${input.botId}`);
    }
    return { settled };
  }

  /**
   * The delegator learns in its own conversation that the executor is gone — a task must not end silently.
   * Bookkeeping only: a failure here cannot be allowed to change the row's fate or the delete itself.
   */
  private async notifyDelegatorExecutorGone(task: BoardTask, botName: string): Promise<void> {
    const conversationId = task.fromConversationId;
    if (!conversationId) return;
    const header = `[任务 #${task.id} 未完成] ${task.title}`;
    const body = `执行方 Bot「${botName}」已被删除，任务无法继续，已标记失败。需要的话请派给别的 Bot。`;
    try {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return;
      await conversation.submit(
        {
          type: 'input',
          content: `${header}\n\n${body}`,
          // Never cut into whatever the delegator is doing; a task ending is news, not an instruction.
          whenBusy: 'followUp',
          // The report phase's own key: this **is** the task's outcome receipt, so a replay (or a late report from an
          // assignment that somehow survived the abort) dedupes against it instead of delivering the news twice.
          requestId: reportRequestId(task.id),
          entry: {
            kind: 'app.bot-message',
            data: {
              from: task.toBotId,
              to: task.fromBotId,
              text: `${header}\n\n${body}`,
              direction: 'reply',
              taskId: task.id,
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    } catch (error) {
      log.warn(`notifying ${conversationId} about the deleted executor of task ${task.id} failed`, error);
    }
  }

  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    const result = { failed: 0, skipped: 0 };
    // Before `start()` there is no harness (`this.deps.harness()!`), and `inspect` would throw a TypeError that reads
    // like a failed reconciliation. Not started is not a failure: there is nothing to reconcile yet.
    if (!this.deps.harness()) return result;
    try {
      const inspection = await this.deps.harness().inspect(ctx);
      // `inspection.tasks` is the point-in-time set of *unfinished* harness tasks.
      const live = new Set(inspection.tasks.map((task) => String(task.record.id)));
      for (const row of this.deps.db.listTasks({ status: ['queued', 'running'], limit: 500 })) {
        // D119: the executor may have been deleted while this row was parked. The harness task is still alive, so
        // the check below ("is the runtime task gone?") cannot see it — only "does the executor exist?" can, and it
        // is the one fact that makes the row unfinishable. Reconcile it here so a restart repairs it too, including
        // rows orphaned by a delete that predates this fix.
        if (!this.deps.store.getBot(row.toBotId)) {
          const next = this.deps.db.upsertTask({
            ...row,
            status: 'failed',
            progress: '失败（执行方已删除）',
            error: '启动对账：执行方 Bot 已不存在，任务无法继续',
            updatedAt: Date.now(),
            completedAt: Date.now(),
          });
          this.deps.events.publish({ type: 'task', data: next });
          result.failed += 1;
          log.warn(`reconciled board task ${row.id}: its executor ${row.toBotId} does not exist`);
          if (row.runtimeTaskId) {
            try {
              await this.deps.harness().abortTask(Number(row.runtimeTaskId) as TaskId, ctx);
            } catch (error) {
              log.warn(`aborting the harness task of the missing executor (task ${row.id}) failed`, error);
            }
          }
          continue;
        }
        if (!row.runtimeTaskId) {
          result.skipped += 1;
          continue;
        }
        if (live.has(row.runtimeTaskId)) continue;
        this.deps.db.upsertTask({
          ...row,
          status: 'failed',
          progress: '失败（启动对账）',
          error: '启动对账：任务在运行时侧已不存在',
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
        result.failed += 1;
        log.warn(`reconciled board task ${row.id}: no live harness task ${row.runtimeTaskId}`);
      }
      if (result.skipped > 0) {
        log.warn(`${result.skipped} non-terminal board row(s) have no runtime task id; left untouched`);
      }
    } catch (error) {
      log.warn('board reconciliation failed', error);
    }
    return result;
  }

  async tasks(): Promise<BoardTask[]> {
    return this.deps.db.listTasks({ limit: 500 });
  }
}
