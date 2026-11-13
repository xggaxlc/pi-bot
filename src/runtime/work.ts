import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy } from '@earendil-works/pi-durable';
import type { Conversation, Harness, Submission, TaskId } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import { STALE_RUNNING_LIST_LIMIT } from '../db.js';
import type { BotDb } from '../db.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { BoardTask, BotConfig, SubagentRun, TaskStatus } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { AssignmentInput } from './assignment.js';
import { foldChange, type FoldedChange } from './change-fold.js';
import type { ThreadDoc } from './docs.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from './ids.js';
import type { createSubagentTask, SubagentInput } from './subagent.js';
import type { ThreadService } from './threads.js';
import { assignRequestId, changeRequestId, reportRequestId, subagentSteerRequestId, taskContinueRequestId } from './work-ids.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { renderPrompt } from '../prompts/render.js';
import { HEALTH_STALE_WORK_ITEMS, STALE_RUNNING_MIN_AGE_MS, classifyStaleRunning } from './stale-work.js';
import type { HarnessTaskView, StaleRunningReport } from './stale-work.js';
import { TURN_LIMIT_REASON, failureCopy, turnLimitCopy, UNKNOWN_REASON } from './turn-limit.js';
import { applyWorkStatus, markStarted, type WorkStatusTransition } from './work-status.js';
import { setWorkItemProgress } from './work-items-mutate.js';
import type { WorkTask, WorkTaskInput } from './work-task.js';

const log = createLogger('work');
const ctx: Context = BACKGROUND_CONTEXT;

/** 续用一轮（`continueId`）的返回头：整句在 `prompts/events/spawn-result.md`，这里只留动态那半。 */
const SUBAGENT_IN_BACKGROUND = '它在后台跑，完成后会回到这个会话。';
/**
 * 插话的返回末尾（D149）。**不再**接在 `spawn_subagent` 的返回值上：T-f §2.5（D212）把「说一句然后停」从工具
 * 返回值里删了，那句话只留工具描述（§2.4 的 spawn 句）与 DM 的 system；插话不归 §2.5 管。
 */
const SUBAGENT_STOP = '现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。';

/** `Error.message` only: a failure in a stop-all report never carries a stack (§4). */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const TERMINAL_TASK_STATUSES: readonly BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

/** The id a new subagent run gets: `sa` + time + random, the shape `spawn_subagent` has always returned (D131). */
function newSubagentRunId(): string {
  return `sa${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 「全部停止」(C1-c) 的列举上限。显式传 1000，不用 `BOARD_PAGE`（200）：一个 Bot 发起的在跑工作超过一页时，
 * 少列一个就等于少停一个。返回满页即视为可能还有没列出的（`truncated`），仍只处理取到的那些。
 */
const STOP_ALL_LIST_LIMIT = 1000;

/** One board row 「全部停止」 would stop, as the preview lists it (§1). */
export interface StopAllTask {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  toBotId: string;
  /** `runtimeTaskId == null`: it never started, so only the row has to be closed. */
  notStarted: boolean;
}

/** One private subagent the same stop covers. Not a board row (`spawn_subagent`, D131). */
export interface StopAllSubagent {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  parentConversationId: string;
}

/** A scheduled run that is executing right now and is deliberately **kept** (C1-1 = B). */
export interface StopAllRoutine {
  id: string;
  runId: string;
  title: string;
  nextRunAt: number | null;
}

/** Work another bot sent to this bot: not "initiated here", so not stopped. */
export interface StopAllInbound {
  id: string;
  title: string;
  fromBotId: string;
  status: 'queued' | 'running';
}

export interface StopAllKept {
  routines: StopAllRoutine[];
  inbound: StopAllInbound[];
}

/** `GET /api/bots/:id/stop-all/preview` — what the confirm dialog lists. */
export interface StopAllPreview {
  botId: string;
  conversationId: string;
  /** The dm's `live.running`: the current answer would be stopped too. */
  turn: boolean;
  willStop: { tasks: StopAllTask[]; subagents: StopAllSubagent[] };
  kept: StopAllKept;
  /** Only queued `app.chat` user messages; hand-offs, replies and `message_task` are not counted. */
  queuedUserMessages: number;
  truncated: boolean;
}

/** One item whose cancellation threw: the rest of the stop carried on (§4). */
export interface StopAllFailure {
  id: string;
  kind: 'task' | 'subagent';
  title: string;
  /** `Error.message` only — never a stack. */
  error: string;
}

/** Still non-terminal after the one rescan pass: reported, not retried. */
export interface StopAllLeft {
  id: string;
  kind: 'task' | 'subagent';
  title: string;
}

/** `POST /api/bots/:id/stop-all`. */
export interface StopAllResult {
  ok: true;
  /**
   * 动手**之前**这一轮回答在跑（`preview.turn` 的同一口径），所以它确实被这个 stop 停了。
   *
   * `false` = 它没停任何对话回合：`stop_all_work` 不能再说「已停止这一轮回答」，否则用户在空闲时点一下会收到
   * 一句没发生过的结果（G-25）。
   */
  turn: boolean;
  stopped: {
    tasks: StopAllTask[];
    subagents: StopAllSubagent[];
    /** Always empty: C1-1 = B — 全部停止 never stops scheduled runs. Kept so the shape stays stable. */
    routines: StopAllRoutine[];
  };
  kept: StopAllKept;
  failed: StopAllFailure[];
  left: StopAllLeft[];
  requeuedUserMessages: number;
  requeueFailed: boolean;
  truncated: boolean;
}

/** What `listInitiated` found: the enumeration the preview and the execution share. */
export interface StopAllInitiated {
  /** The dm plus every work-order session this bot's own tasks opened. */
  origins: string[];
  /** Everything non-terminal reachable from an origin, roots and downstream together. */
  tasks: BoardTask[];
  /** The subset dispatched straight from an origin — the ones `cancelTask` is called on. */
  roots: BoardTask[];
  /** Subagents spawned on an origin (a downstream session's are covered by `cancelOwnedWork`). */
  subagents: SubagentRun[];
  kept: StopAllKept;
  truncated: boolean;
}

const STOP_ALL_TASK_STATUSES: BoardTask['status'][] = ['queued', 'running'];

export function toStopAllTask(task: BoardTask): StopAllTask {
  return {
    id: task.id,
    title: task.title,
    // `failed` is D42's verdict for a hand-off this stop withdrew before it started; anything else non-terminal
    // is still queued or running here.
    status: task.status === 'cancelled' || task.status === 'failed' ? task.status : task.status === 'queued' ? 'queued' : 'running',
    toBotId: task.toBotId,
    notStarted: task.runtimeTaskId === null || task.runtimeTaskId === undefined || task.runtimeTaskId === '',
  };
}

export function toStopAllSubagent(run: SubagentRun): StopAllSubagent {
  return {
    id: run.id,
    title: run.title,
    status: run.status === 'cancelled' || run.status === 'failed' ? run.status : run.status === 'queued' ? 'queued' : 'running',
    parentConversationId: run.parentConversationId,
  };
}

/**
 * What 「全部停止」 says in the conversation — the system note and the `stop_all_work` tool output are this one
 * sentence (§1), so the model and the user never read two different accounts of the same stop.
 *
 * `''` means "nothing was stopped": the caller writes no note at all.
 */
export function stopAllMessage(input: { tasks: number; subagents: number; turn: boolean; truncated: boolean }): string {
  const tail = input.truncated ? '还有未列出的工作，停完请再点一次。' : '';
  if (input.tasks > 0 || input.subagents > 0) {
    return `已停止：${input.tasks} 个任务、${input.subagents} 个后台任务。定时任务没有停。${tail}`;
  }
  if (input.turn) return `已停止这一轮回答。定时任务没有停。${tail}`;
  return '';
}

/**
 * A harness task that must not keep a board row `running` (D131).
 *
 * `blocked` is the harness verdict after a failed migration. A v1 `app.assignment` that is still `sleeping`
 * has not reached that verdict: resume does not migrate it until the timer is due, and the row would hold
 * `countRunning` until then. `version` is absent on a test double that only stubs `{ id, state }`.
 */
function staleAssignment(task: { record: { kind?: string; version?: number }; state: { kind: string } }): boolean {
  if (task.state.kind === 'blocked') return true;
  return task.record.kind === 'app.assignment' && typeof task.record.version === 'number' && task.record.version < 2;
}

/** A subagent row whose harness task is gone, blocked, or still an old self-run definition (D131). */
function staleSubagent(task: { record: { kind?: string }; state: { kind: string } }): boolean {
  if (task.state.kind === 'blocked') return true;
  return typeof task.record.kind === 'string' && task.record.kind.length > 0 && task.record.kind !== 'app.subagent_run';
}

/**
 * Everything one **board task** needs: dispatch it, steer it, cancel it, and keep the row honest about what the
 * harness is doing (D48, narrowed by D131).
 *
 * Private subagents live here too (`spawnSubagent` / `cancelSubagent`) because they share the harness, but they
 * are not board rows and they are not published as `type: 'task'` events.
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
  /** The v1 continuation of an assignment stopped at its tool-round cap (D146). */
  assignmentResumeTask(): ReturnType<typeof import('./assignment.js').createAssignmentResumeTask>;
  subagentTask(): ReturnType<typeof createSubagentTask>;
  /**
   * `app.work`（G4b-wire 起工单首轮 / 续跑 / 分身都跑在它上面）。同样是 `start()` 里建出来的，晚绑定；
   * 四个旧定义仍在注册表里，只服务在途旧任务。
   */
  workTask(): WorkTask;
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  ensureDmThread(botId: string): Promise<Conversation>;
  /** D37's re-freeze hook, owned by `Platform` (it also serves bot messages). */
  refreshBeforeDispatch(conversationId: string): Promise<void>;
  /**
   * R-07（D198）：状态变了，让侧栏知道。同步签名、平台侧 fire-and-forget —— 这里的状态写手很多是同步的，
   * 一个「只是提示」的事件不该把它们变成 async。
   */
  noteActivity(botIds: string[]): void;
}

export class WorkService {
  constructor(private readonly deps: WorkDeps) {}

  /**
   * conversationId → board task id, one slot (D36 depth).
   *
   * A work-order session belongs to one task, so the slot is no longer shared across board rows the way a dm was.
   */
  private readonly taskDriver = new Map<string, string>();

  markTaskDriver(conversationId: string, taskId: string): void {
    this.taskDriver.set(conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    if (this.taskDriver.get(conversationId) === taskId) this.taskDriver.delete(conversationId);
  }

  /**
   * 1 + the depth of the task driving `fromConversationId` — the number a child hand-off gets.
   *
   * Resolution order (D36): the registered driver task → the newest non-terminal board task whose work-order
   * session is this conversation → 0, i.e. depth 1 for a user-driven conversation. The lookup is one indexed row
   * (D136): it runs on every dispatch, and it used to read a 500-row page and filter it in JS.
   */
  dispatchDepth(fromConversationId: string): number {
    const registered = this.taskDriver.get(fromConversationId);
    const registeredTask = registered ? this.deps.db.getTask(registered) : undefined;
    const live = registeredTask && !TERMINAL_TASK_STATUSES.includes(registeredTask.status) ? registeredTask : undefined;
    const driver =
      live ??
      this.deps.db.listTasks({
        status: ['queued', 'running'],
        executionConversationId: fromConversationId,
        limit: 1,
      })[0];
    return (driver?.depth ?? 0) + 1;
  }

  /**
   * Where a dispatched task's result must be delivered (D121).
   *
   * A **cron run** executes in its own worker conversation (`taskId = sched:<scheduleId>`), and `finalizeRun`
   * archives that conversation the moment the run ends. A receipt addressed there wakes nobody, so a scheduled
   * task reports to the bot's **DM**. A board task's work-order session is left alone: the receipt is an input
   * the delegator asked for, and it belongs in the conversation that dispatched.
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
    const { bot: fromBot, thread: fromThread } = await this.deps.whoIs(input.fromConversationId);
    const target = this.deps.store.getBot(input.toBotId);
    if (!target) {
      const candidates = this.deps.store.listBots().map((bot) => bot.id);
      return { ok: false, message: `未知 Bot「${input.toBotId}」。可用：${candidates.join(', ')}` };
    }
    if (target.id === fromBot.id) {
      return { ok: false, message: '不能把任务派给自己。' };
    }
    if (!input.title.trim() || !input.spec.trim()) {
      return { ok: false, message: 'title 和 spec 不能为空。' };
    }

    const settings = resolveSettings(target.id).values;
    const configured = (key: string, fallback: number, min: number): number => {
      const value = Number(settings[key]);
      return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    };
    const depth = this.dispatchDepth(input.fromConversationId);
    const maxDepth = configured(
      'runtime.maxDepth',
      Math.min(fromBot.maxDepth ?? DEFAULTS.maxDepth, target.maxDepth ?? DEFAULTS.maxDepth),
      1,
    );
    if (depth > maxDepth) {
      return { ok: false, message: `协作链深度已达上限 ${maxDepth}（当前 depth ${depth}）。请自己完成，或把任务拆小。` };
    }
    let executorDmId: string | null = null;
    try {
      const targetDm = await this.deps.ensureDmThread(target.id);
      executorDmId = String(targetDm.id);
      await this.deps.refreshBeforeDispatch(String(targetDm.id));
    } catch (error) {
      log.warn(`refreshing ${target.id}'s memory before dispatch failed`, error);
    }

    const running = this.deps.db.countRunning(target.id);
    const limit = configured('runtime.concurrency', 2, 1);
    if (running >= limit) {
      return { ok: false, message: `${target.id} 已经有 ${running} 个任务在跑（并发上限 ${limit}）。稍后再派，或先取消一个。` };
    }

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
      // 执行方 dm 现在就在这里写：G4b-wire 之后 `open` 的 `apply(queued→running)` 只写会话 / 任务 id / 起点，
      // 没有 `executor_dm_id` 那格（`work-status.ts` 的字段表）。dm 本来在派发前就要建（上面那句）。
      conversationId: executorDmId,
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

    const assignedTimeout = Number(settings['runtime.taskTimeoutMin']);
    // G4b-wire：工单首轮从 `app.assignment` 换到 `app.work`（`open → run → drain → report`）。
    // 字段对照见 c1g-g4b-plan.md §1.5 第一张表；depth / priority 不进 input（`open` 从行上读）。
    const workInput: WorkTaskInput = {
      workId: taskId,
      kind: 'assignment',
      title: input.title,
      spec: input.spec,
      fromBotId: fromBot.id,
      originConversationId: fromConversationId,
      executorBotId: target.id,
      timeoutMin: Number.isFinite(assignedTimeout) && assignedTimeout > 0 ? assignedTimeout : DEFAULTS.taskTimeoutMin,
    };

    try {
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.workTask(), workInput, {
          // Background on purpose: aborting the delegator's dm must not kill the work order (D131).
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(fromConversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      // 不 upsert `status`：`queued→running` 是 `open` 里 `apply` 的活（第二个状态写口会绕过 CAS）。
      // `runtime_task_id` 得现在写（窄写、只这一列）：`open` 在建会话时抛错的话行还停在 `queued`，
      // 没有 harness id 就既 abort 不了、`reconcile` 也认不出，只能永远挂着。
      log.info(`assignment ${taskId}: runtime task ${runtimeTaskId}`);
      if (!markStarted(this.deps.db.db, taskId, runtimeTaskId, Date.now())) {
        log.warn(`marking the runtime task ${runtimeTaskId} on ${taskId} failed: the column was already set`);
      }
      this.noteProgress(taskId, '已派发，正在开任务会话');
    } catch (error) {
      this.failDispatch(taskId, error instanceof Error ? error.message : String(error));
      return { ok: false, message: `派发失败：${error instanceof Error ? error.message : String(error)}` };
    }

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
            direction: 'outbound',
            at: Date.now(),
          },
        },
      },
      ctx,
    );

    return {
      ok: true,
      message: renderPrompt('events/assign-result', {
        task: { id: taskId, title: input.title },
        target: { id: target.id },
      }),
      task: this.deps.db.getTask(taskId),
    };
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
  }): Promise<{ ok: boolean; message: string }> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed' || task.status === 'timeout') {
      // The one terminal state that can be resumed in place (D146): stopped at the tool-round cap, context intact.
      // The tool name stays `message_task` (D133) and the allowlist is exactly this column. Mode and text are
      // ignored on purpose: a continue starts no user message, so the text must not be submitted as an `input`.
      if (task.status === 'failed' && task.failureReason === TURN_LIMIT_REASON) {
        const resumed = await this.continueTask({ taskId: task.id, fromBotId: input.fromBotId });
        if (!resumed.ok) return { ok: false, message: resumed.message };
        return {
          ok: true,
          message: `${resumed.message}这次没有把你的正文送进会话（「继续」是从工具结果接着跑，不是新指令）；要追加要求，等它回到 running 再发。`,
        };
      }
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），如需继续请新建任务。` };
    }
    // The work-order session is the bot's own working context for this task (D131). Steering it is not
    // reaching into a private subagent — those are a different table and have no address.
    const execConversation = task.taskConversationId;
    if (!execConversation) {
      return { ok: false, message: `任务 #${task.id} 的工单会话还没建好，稍后再试。` };
    }
    const conversation = await this.deps.harness().conversation(conversationIdOf(execConversation), ctx);
    if (!conversation) return { ok: false, message: '工单会话不存在' };
    await this.deps.threads.ensureAgentChange(execConversation);
    const text = renderPrompt('events/append', { task: { id: task.id }, text: input.text });

    let mode: 'steer' | 'followUp' = input.mode === 'followUp' ? 'followUp' : 'steer';
    let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
    if (input.mode === 'interrupt') {
      const conversationId = conversationIdOf(execConversation);
      const handoffId = await this.deps.harness().commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, assignRequestId(task.id));
        return record?.status === 'queued' ? record.id : undefined;
      }, ctx);
      handoff = handoffId
        ? await this.deps.harness().abortSubmission(handoffId, ctx, conversationId)
        : 'not_found';
      mode = handoff === 'aborted' ? 'followUp' : 'steer';
    } else {
      await this.deps.refreshBeforeDispatch(execConversation);
    }

    const token = randomUUID();
    const change = await this.admitChange(conversation, execConversation, { ...input, text }, token, mode, ctx);
    this.recordPendingChange(task.id, token);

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
    const when = change.used === 'steer' ? '它会在当前工具轮结束后看到。' : '它会在这一轮结束后被处理。';
    return {
      ok: true,
      message: [`已投递到任务 #${task.id} 的工单会话（${change.used}）。`, withdrawnHandoff, previous, when]
        .filter(Boolean)
        .join(''),
    };
  }

  /**
   * Resume a work order that stopped at its tool-round cap, in the same session (D146).
   *
   * Three steps, and the order matters:
   * 1. `apply(failed→running)` — one CAS flips `failed`+`turn_limit` to `running`, bumps `resume_round`, clears
   *    `completed_at` / `runtime_task_id`, and writes the single `continue:<round>` event. 0 rows means "already
   *    continuing" or "not this kind of failure", and **that** is what makes a double click open one round, not
   *    the front-end. (G4b-wire 之前这里是 `claimTaskContinue`：两个都调会把 `resume_round` 加两次，
   *    `task-continue:<id>:<round>` 和 `continue:<round>` 就对不上了。)
   * 2. `submit({ type:'continue' })` — no user message, so the run resumes on the tool results it stopped on
   *    (`harness/types.d.ts` `SubmissionDraft` `type:'continue'`). The request id is the round, so the base hands
   *    back the first submission for a repeat (`D42`).
   * 3. `app.work` with `resume: true` — `run` → `drain` → `report`, owned by the delegator's conversation and
   *    `background: true` like the original assignment. No new session, no new board row, no new tool; the same
   *    `work_items` row keeps going. `markStarted` 在 `createTask` 返回后补回 `runtime_task_id`（窄写，不写事件）。
   */
  async continueTask(input: {
    taskId: string;
    fromBotId?: string;
  }): Promise<{ ok: boolean; message: string; already?: boolean; round?: number }> {
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    // 抢占只有这一处写口：`apply(failed→running)`（CAS + `continue:<round>` 事件同一个 SAVEPOINT）。
    const claim = applyWorkStatus(this.deps.db.db, { workId: task.id, from: 'failed', to: 'running', now: Date.now() });
    if (!claim.applied) {
      if (claim.rejection?.status === 'running') {
        return {
          ok: true,
          already: true,
          round: Number(claim.row?.resume_round ?? task.resumeRound ?? 0),
          message: '已经在继续这一轮。',
        };
      }
      return { ok: false, message: `任务 #${task.id} 不是轮次上限停住的，不能这样继续。` };
    }
    const round = Number(claim.row?.resume_round ?? 0);
    const running = this.deps.db.getTask(task.id) ?? task;
    this.deps.events.publish({ type: 'task', data: running });

    const session = running.taskConversationId;
    const dm = running.conversationId;
    if (!session || !dm) {
      this.revertContinue(running);
      return { ok: false, message: `任务 #${task.id} 没有任务会话，无法继续。` };
    }
    const conversationId = conversationIdOf(session);
    const requestId = taskContinueRequestId(task.id, round);
    let admitted = false;
    try {
      const conversation = await this.deps.harness().conversation(conversationId, ctx);
      if (conversation) {
        await conversation.submit({ type: 'continue', requestId }, ctx);
        admitted = true;
      }
    } catch (error) {
      // `ConversationBusy`: another run still owns the session. Fall through to the ledger check below.
      log.warn(`continuing task ${task.id} in ${session} did not admit a continue`, error);
    }
    if (!admitted) {
      // A submit that lost a race, or one admitted before a restart: the ledger is the authority (D42).
      admitted = await this.deps.harness()
        .commit(async (tx) => (await tx.submissionByRequest(conversationId, requestId)) !== undefined, ctx)
        .catch(() => false);
    }
    if (!admitted) {
      this.revertContinue(running);
      return { ok: false, message: `任务 #${task.id} 的任务会话不在或正忙，这次没有继续；原因还在，可以再点一次。` };
    }

    const resolved = Number(resolveSettings(running.toBotId).values['runtime.taskTimeoutMin']);
    const timeoutMin = Number.isFinite(resolved) && resolved > 0 ? resolved : DEFAULTS.taskTimeoutMin;
    // 续跑轮的 input（§1.5 第二张表）：同一行再起一轮，`initial` 直接从 `run` 起。
    const resumeInput: WorkTaskInput = {
      workId: running.id,
      kind: 'assignment',
      resume: true,
      round,
      title: running.title,
      fromBotId: running.fromBotId,
      originConversationId: running.fromConversationId,
      dmConversationId: dm,
      sessionConversationId: session,
      timeoutMin,
    };
    try {
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.workTask(), resumeInput, {
          // Same shape as the original dispatch: the wall clock restarts here, and the run may outlive the
          // delegator's window (D131).
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(running.fromConversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      // `runtime_task_id` 在 `failed→running` 那一格被清空，这里补回来：只写这一列，不改 `status`、不写事件。
      if (!markStarted(this.deps.db.db, running.id, runtimeTaskId, Date.now())) {
        log.warn(`marking the resume task ${runtimeTaskId} on ${running.id} failed: the column was already set`);
      }
      const next = this.deps.db.getTask(running.id) ?? running;
      this.deps.events.publish({ type: 'task', data: next });
      return {
        ok: true,
        round,
        message: `任务 #${task.id} 继续中（第 ${round} 轮）：从它停下的工具结果接着跑，不是重派。`,
      };
    } catch (error) {
      log.warn(`creating the resume task for ${task.id} (round ${round}) failed`, error);
      this.revertContinue(running);
      return {
        ok: false,
        message: `任务 #${task.id} 的继续没建起来：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Undo a claim whose continue never got admitted (D146).
   *
   * `failure_reason` stays and `resume_round` is not decremented: the next click claims the *next* round, with a
   * fresh request id, rather than replaying a dead one.
   */
  private revertContinue(row: BoardTask): void {
    // `failed→running` 的反向：CAS 写回 `failed`，原因仍是 `turn_limit`（下一轮 report 会盖掉），
    // `resume_round` **不减**（旧 `revertContinue` 就不减）：下一次点击用下一个 round、新的 requestId。
    applyWorkStatus(this.deps.db.db, {
      workId: row.id,
      from: 'running',
      to: 'failed',
      now: Date.now(),
      progress: '继续没开起来（任务会话不可用），可以再点一次',
      error: row.error ?? '',
      failureReason: TURN_LIMIT_REASON,
    });
    const next = this.deps.db.getTask(row.id);
    if (next) this.deps.events.publish({ type: 'task', data: next });
  }

  private async admitChange(
    conversation: Conversation,
    execConversation: string,
    input: { taskId: string; text: string; fromBotId: string },
    token: string,
    mode: 'steer' | 'followUp',
    context: Context,
  ): Promise<FoldedChange> {
    const conversationId = conversationIdOf(execConversation);
    const previousToken = this.deps.db.pendingChange(input.taskId);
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

  private recordPendingChange(taskId: string, token: string): void {
    const board = this.deps.db.getTask(taskId);
    if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
    this.deps.db.setPendingChange(taskId, token);
    const next = this.deps.db.getTask(taskId);
    if (next) this.deps.events.publish({ type: 'task', data: next });
  }

  async cancelTask(
    input: { taskId: string; reason: string; fromBotId: string },
    seen: Set<string> = new Set(),
  ): Promise<{ ok: boolean; message: string }> {
    if (seen.has(input.taskId)) {
      return { ok: true, message: `任务 #${input.taskId} 已在本次取消里处理。` };
    }
    seen.add(input.taskId);
    const task = this.deps.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'timeout') {
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），不能再取消。` };
    }
    if (!task.runtimeTaskId) {
      // 排队阶段的取消也走 G1 的唯一终态写口（D170）：`upsertTask` 只改列，`work_item_events` 里会少一条
      // `cancel` 审计。行通常还在 `queued`；「继续」那一轮是先 `failed→running`、等 `createTask` 回来才由
      // `markStarted` 补 `runtime_task_id`（见 `continueTask`），中间这一小段是 `running` 且没有 harness
      // 任务 id，同样落进这个分支——所以与 `failDispatch` 同一条口径：先试 `queued`，读到的状态已经是
      // `running` 再试 `running`（顺带盖住「读之后 `open` 刚好把它翻成 running」的那一步）。
      const at = Date.now();
      const cancelAt = (from: 'queued' | 'running') =>
        applyWorkStatus(this.deps.db.db, {
          workId: task.id,
          from,
          to: 'cancelled',
          now: at,
          progress: '已取消（未启动）',
        });
      let outcome = cancelAt('queued');
      if (!outcome.applied && outcome.row?.status === 'running') outcome = cancelAt('running');
      if (!outcome.applied) {
        // 被别的终态抢先（abort 相先落了取消）：不再写第二遍，也不谎称「已取消」。
        return { ok: false, message: `任务 #${task.id} 已结束（${outcome.row?.status ?? '不存在'}），不能再取消。` };
      }
      this.deps.events.publish({ type: 'task', data: this.deps.db.getTask(task.id)! });
      await this.cancelOwnedWork(task, input.reason, seen);
      return { ok: true, message: `任务 #${task.id} 已在排队阶段取消。` };
    }

    // The spec lives in the work-order session. Withdrawing a queued one comes first: aborting the harness
    // task stops a run that already started, but it does not recall a queued input by itself.
    let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
    const execConversation = task.taskConversationId;
    if (execConversation) {
      const conversationId = conversationIdOf(execConversation);
      const handoffId = await this.deps.harness().commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, assignRequestId(task.id));
        return record?.id;
      }, ctx);
      if (handoffId !== undefined) handoff = await this.deps.harness().abortSubmission(handoffId, ctx, conversationId);
    }

    await this.deps.harness().abortTask(Number(task.runtimeTaskId) as TaskId, ctx);
    // A continued round is owned by the original assignment task, which is already terminal, so aborting the resume
    // task does not stop the run (D146). Abort the session itself — **without** `background: true`: that flag walks
    // past the terminal owner and would reach unrelated background work.
    if ((task.resumeRound ?? 0) > 0 && task.taskConversationId) {
      try {
        const conversation = await this.deps.harness().conversation(conversationIdOf(task.taskConversationId), ctx);
        await conversation?.abort(ctx);
      } catch (error) {
        log.warn(`aborting the continued round of task ${task.id} failed`, error);
      }
    }
    // Write after the abort phase so this specific line wins. `markCancelled` keeps a non-empty progress
    // when the row is already cancelled.
    const fresh = this.deps.db.getTask(task.id) ?? task;
    this.deps.db.upsertTask({
      ...fresh,
      status: 'cancelled',
      progress:
        handoff === 'aborted'
          ? '已取消（排队中的派发已撤回）'
          : handoff === 'already_placed'
            ? '已取消（任务会话已中止）'
            : input.reason
              ? `已取消：${input.reason}`
              : '已取消',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: this.deps.db.getTask(task.id)! });
    // `background: true` does not stop child work orders or subagents. Do it here, after this row is terminal,
    // so a child that reports in the meantime sees a cancelled parent and drops its follow-up.
    await this.cancelOwnedWork(task, input.reason, seen);
    if (handoff === 'aborted') {
      return { ok: true, message: `任务 #${task.id} 已取消，排队中的派发已撤回（不会再被执行）。` };
    }
    if (handoff === 'already_placed') {
      return { ok: true, message: `任务 #${task.id} 已取消，任务会话已中止（不会再产生产出）。` };
    }
    return { ok: true, message: `任务 #${task.id} 已中止。` };
  }

  /**
   * Stop work that belongs to this task's own work-order session (D131).
   *
   * Ownership is `background: true`, so aborting this harness task leaves child assignments and subagents
   * running. Match children by that session id. When `taskConversationId` is missing or is the executor dm
   * (a historical row), there is no private session to sweep — cancelling every dispatch from the dm would
   * stop unrelated work.
   */
  private async cancelOwnedWork(task: BoardTask, reason: string, seen: Set<string>): Promise<void> {
    const session = task.taskConversationId;
    if (!session || session === task.conversationId) return;
    const why = reason.trim() || '父工单已取消';
    const children = this.deps.db.listTasks({
      status: ['queued', 'running'],
      fromConversationId: session,
      limit: 500,
    });
    for (const child of children) {
      if (child.id === task.id) continue;
      try {
        await this.cancelTask({ taskId: child.id, reason: why, fromBotId: child.fromBotId }, seen);
      } catch (error) {
        log.warn(`cancelling child task ${child.id} of ${task.id} failed`, error);
      }
    }
    for (const run of this.deps.db.listSubagents({
      parentConversationId: session,
      status: ['queued', 'running'],
      limit: 200,
    })) {
      try {
        await this.cancelSubagent({ runId: run.id, reason: why });
      } catch (error) {
        log.warn(`cancelling subagent ${run.id} of task ${task.id} failed`, error);
      }
    }
  }

  /**
   * Everything 「全部停止」 would stop for this bot — the **only** enumeration: the preview and the execution both
   * call it, and the execution recomputes instead of trusting the preview or a client-sent id list (§2).
   *
   * Ownership is still conversation-based until the work ledger lands (C1-f2 / `work_items`): an origin is the
   * bot's dm plus every work-order session its own tasks opened — the same guard `cancelOwnedWork` uses, because
   * a historical row whose session *is* the dm has no private session and sweeping the dm would stop unrelated
   * work. Children are then found from those sessions, recursively, so "含下游" comes from one rule, not two.
   *
   * Change the queries here, not in the route: when C1-f2 lands this reads `parent_work_id`.
   */
  listInitiated(botId: string, conversationId: string): StopAllInitiated {
    const limit = STOP_ALL_LIST_LIMIT;
    let truncated = false;
    const page = <T>(rows: T[]): T[] => {
      if (rows.length >= limit) truncated = true;
      return rows;
    };

    const own = page(this.deps.db.listTasks({ botId, limit }));
    const origins = new Set<string>([conversationId]);
    for (const task of own) {
      if (task.toBotId !== botId) continue;
      const session = task.taskConversationId;
      if (!session || session === conversationId) continue;
      origins.add(session);
    }

    const tasks = new Map<string, BoardTask>();
    const roots: BoardTask[] = [];
    const subagents = new Map<string, SubagentRun>();
    const visited = new Set<string>();
    const pending = [...origins];
    while (pending.length > 0) {
      const session = pending.shift()!;
      if (visited.has(session)) continue;
      visited.add(session);
      for (const child of page(
        this.deps.db.listTasks({ fromConversationId: session, status: STOP_ALL_TASK_STATUSES, limit }),
      )) {
        if (tasks.has(child.id)) continue;
        tasks.set(child.id, child);
        if (origins.has(session)) roots.push(child);
        // Only a private work-order session is expanded: a row that ran in its executor's dm has none, and its
        // dm dispatches belong to whoever owns that dm.
        const next = child.taskConversationId;
        if (next && next !== child.conversationId) pending.push(next);
      }
      for (const run of page(
        this.deps.db.listSubagents({ parentConversationId: session, status: STOP_ALL_TASK_STATUSES, limit }),
      )) {
        if (!subagents.has(run.id)) subagents.set(run.id, run);
      }
    }

    // Work another bot sent here: non-terminal, but not initiated by this bot. Its own session *is* an origin
    // (the session belongs to this bot), so downstream dispatches from it are still stopped.
    const inbound: StopAllInbound[] = [];
    for (const task of own) {
      if (task.toBotId !== botId) continue;
      if (!STOP_ALL_TASK_STATUSES.includes(task.status)) continue;
      if (origins.has(task.fromConversationId)) continue;
      if (tasks.has(task.id)) continue;
      inbound.push({
        id: task.id,
        title: task.title,
        fromBotId: task.fromBotId,
        status: task.status === 'queued' ? 'queued' : 'running',
      });
    }

    // A scheduled run executes with `background: true` on the same dm, so the tree-wide abort would kill it. It is
    // listed instead of stopped (C1-1 = B); the work orders it dispatched look like dm dispatches (D121) and stop.
    const routines: StopAllRoutine[] = [];
    for (const schedule of this.deps.db.listScheduledTasks({ botId })) {
      if (!schedule.runningRunId) continue;
      routines.push({
        id: schedule.id,
        runId: schedule.runningRunId,
        title: schedule.title,
        nextRunAt: schedule.nextRunAt,
      });
    }

    return {
      origins: [...origins],
      tasks: [...tasks.values()],
      roots,
      subagents: [...subagents.values()],
      kept: { routines, inbound },
      truncated,
    };
  }

  /**
   * One cancellation pass of 「全部停止」 (§2 steps 2–4). `seen` is the whole stop's set, so `cancelTask`'s own
   * recursion (`cancelOwnedWork`) and a second pass never cancel the same row twice.
   *
   * A single failed cancellation never aborts the pass: it lands in `failed` and the rest continues (§4). Rows
   * that are already terminal are skipped — they are somebody else's (or a previous stop's) outcome, not a failure.
   * What actually ended up `cancelled` is read back from the rows by the caller: downstream work is cancelled
   * inside `cancelTask`'s recursion and never passes through here.
   */
  async stopInitiated(input: {
    botId: string;
    reason: string;
    tasks: BoardTask[];
    subagents: SubagentRun[];
    seen: Set<string>;
    seenSubagents: Set<string>;
  }): Promise<{ failed: StopAllFailure[] }> {
    const failed: StopAllFailure[] = [];
    for (const task of input.tasks) {
      if (input.seen.has(task.id)) continue;
      try {
        await this.cancelTask({ taskId: task.id, reason: input.reason, fromBotId: input.botId }, input.seen);
      } catch (error) {
        failed.push({ id: task.id, kind: 'task', title: task.title, error: errorMessage(error) });
      }
    }
    for (const run of input.subagents) {
      if (input.seenSubagents.has(run.id)) continue;
      input.seenSubagents.add(run.id);
      try {
        await this.cancelSubagent({ runId: run.id, reason: input.reason, fromBotId: input.botId });
      } catch (error) {
        failed.push({ id: run.id, kind: 'subagent', title: run.title, error: errorMessage(error) });
      }
    }
    return { failed };
  }

  updateTaskProgress(taskId: string, progress: string): void {
    const task = this.deps.db.getTask(taskId);
    if (!task) return;
    const next = this.deps.db.upsertTask({ ...task, progress, updatedAt: Date.now() });
    this.deps.events.publish({ type: 'task', data: next });
  }

  /**
   * 只改 `progress`（不改 `status`）。
   *
   * G4b-wire 之后 `status` 只有一条出路：`open` / `report` / `abort` 里的 `apply`（G1 的 CAS 写口）。
   * `updateTaskProgress` 是整行 `upsert`（读→写），在「`open` 刚把行翻成 `running`」的窗口里调它会把
   * `queued` 写回去——所以派发后的那句进度文案走这条单列 UPDATE。
   */
  private noteProgress(taskId: string, progress: string): void {
    if (!setWorkItemProgress(this.deps.db.db, taskId, progress, Date.now())) return;
    const task = this.deps.db.getTask(taskId);
    if (task) this.deps.events.publish({ type: 'task', data: task });
  }

  /**
   * R-07（D198）：这次状态变化影响到的侧栏行 = 执行方（它那一行在跑）+ 派单方（它等回执 / 等你处理）。
   * 事件是提示不是账本，所以接口吞掉失败由平台那边 warn。
   */
  private notifyStatusChange(task: BoardTask): void {
    this.deps.noteActivity([task.toBotId, task.fromBotId]);
  }

  /**
   * 派发没建起任务：行还停在 `queued`（`open` 没进来过）就 `queued→failed`；`open` 抢先把它翻成 `running`
   * 就再试 `running→failed`（与 `work-task.ts` 的 `failOpen` 同一条）。行已是别的终态则不动。
   */
  private failDispatch(taskId: string, error: string): void {
    const at = Date.now();
    const base: Omit<WorkStatusTransition, 'from'> = {
      workId: taskId,
      to: 'failed',
      now: at,
      error,
      failureReason: UNKNOWN_REASON,
    };
    const outcome = applyWorkStatus(this.deps.db.db, { ...base, from: 'queued' });
    if (!outcome.applied && outcome.rejection?.status === 'running') {
      applyWorkStatus(this.deps.db.db, { ...base, from: 'running' });
    }
    const task = this.deps.db.getTask(taskId);
    if (task) this.deps.events.publish({ type: 'task', data: task });
  }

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

  /** `open` finished: record the executor dm and the work-order session. */
  markRunning(taskId: string, input: { conversationId: string; taskConversationId?: string }): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    const next = this.deps.db.upsertTask({
      ...board,
      conversationId: input.conversationId,
      taskConversationId: input.taskConversationId || board.taskConversationId,
      updatedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
    this.notifyStatusChange(next);
  }

  markSettled(
    taskId: string,
    input: {
      status: TaskStatus;
      answer: string;
      runtimeTaskId: string;
      error?: string;
      /**
       * Why this round delivered nothing (D146): `'turn_limit'` / `'provider_error'` / `'unknown'`.
       * Timeout and cancel leave the column empty on purpose.
       */
      failureReason?: string;
      /** Tool rounds the run took, from `settled.detail` (`"3 turns"`). */
      turns?: number;
      /** The conversation's `pi.agent.maxTurns` when the run settled. */
      maxTurns?: number;
      /** Provider error text, kept verbatim (truncated) in `tasks.error` for `provider_error`. */
      errorText?: string;
    },
  ): void {
    const existing = this.deps.db.getTask(taskId);
    if (!existing) return;
    if (TERMINAL_TASK_STATUSES.includes(existing.status)) return;
    // The named branches rewrite both lines; the plain and timeout branches keep their existing defaults
    // verbatim (the timeout sentence belongs to the work order, not to D136's bash timeout).
    const failure =
      input.status === 'failed'
        ? failureCopy({
            failureReason: input.failureReason,
            turns: input.turns,
            maxTurns: input.maxTurns,
            errorText: input.errorText,
          })
        : undefined;
    const progress =
      failure?.progress ??
      (input.status === 'completed'
        ? '已完成'
        : input.status === 'failed'
          ? input.error || existing.error || '执行中断或失败'
          : input.status === 'timeout'
            ? input.error || existing.error || '执行超时'
            : existing.progress);
    const error =
      failure?.error ??
      (input.status === 'failed'
        ? input.error || existing.error || '运行未产出结果'
        : input.status === 'timeout'
          ? input.error || existing.error || '任务执行超时'
          : existing.error);
    const next = this.deps.db.upsertTask({
      ...existing,
      status: input.status,
      result: input.answer,
      progress,
      error,
      failureReason: input.status === 'failed' ? input.failureReason || UNKNOWN_REASON : '',
      completedAt: Date.now(),
      updatedAt: Date.now(),
      runtimeTaskId: input.runtimeTaskId,
    });
    this.deps.events.publish({ type: 'task', data: next });
    this.notifyStatusChange(next);
  }

  /** The `abort` phase. A row `cancelTask` already annotated keeps its progress. */
  markCancelled(taskId: string): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    if (TERMINAL_TASK_STATUSES.includes(board.status) && board.status !== 'cancelled') return;
    const specific = board.status === 'cancelled' && board.progress.trim() !== '';
    const next = this.deps.db.upsertTask({
      ...board,
      status: 'cancelled',
      progress: specific ? board.progress : '已取消',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.deps.events.publish({ type: 'task', data: next });
    this.notifyStatusChange(next);
  }

  markFailed(taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void {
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
    this.notifyStatusChange(next);
  }

  /**
   * Open a private subagent of the bot speaking in `conversationId` (D131), or — with `continueId` — continue one this
   * conversation already opened (D149).
   *
   * Allowed from a dm and from a work-order session. Refused from a subagent session (`sa…`) and from a cron
   * worker (`sched:`): a subagent must not fan out further, and a cron worker has no parent window to report to.
   * The count is separate from board tasks and uses the same `runtime.concurrency` number.
   *
   * `continueId` has two meanings, chosen by the tip's status and never by the caller (D149 §1): a **finished** run
   * starts another round in the same session (new row, `continue_of` / `round`, new harness task, takes a slot); a
   * **live** run is steered instead (no row, no task, no slot). Refusals are ordered and return before anything is
   * written: spec → caller session → the run exists → owned by this bot → opened by this conversation → parent work
   * order not terminal → tip of its chain → session still there.
   */
  async spawnSubagent(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    const spec = input.spec.trim();
    if (!spec) return { ok: false, message: 'spec 不能为空：写清目标、已经做了什么、还剩什么、相关文件路径。' };
    const { bot, thread } = await this.deps.whoIs(input.conversationId);
    const taskId = thread?.taskId ?? '';
    if (taskId.startsWith('sched:')) {
      return {
        ok: false,
        message: '定时任务的执行会话里不能再开分身。请在本轮直接做完，或用 assign_task 派给别的 Bot（回执会回到你的 DM）。',
      };
    }
    if (taskId.startsWith('sa')) {
      return { ok: false, message: '分身会话里不能再开分身。把结论写在最后一条回复里即可。' };
    }

    const settings = resolveSettings(bot.id).values;
    const configured = (key: string, fallback: number, min: number): number => {
      const value = Number(settings[key]);
      return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    };
    const limit = configured('runtime.concurrency', 2, 1);
    const title = (input.title ?? '').trim() || spec.split('\n')[0]!.slice(0, 40);
    const done = (input.done ?? '').trim();
    const fullSpec = done ? `${spec}\n\n完成标准：${done}` : spec;
    const timeoutMin = configured('runtime.taskTimeoutMin', DEFAULTS.taskTimeoutMin, 1);
    const continueId = (input.continueId ?? '').trim();
    if (!continueId) {
      const running = this.deps.db.countRunningSubagents(bot.id);
      if (running >= limit) return { ok: false, message: this.subagentQuotaMessage(bot.id, running, limit) };
      return this.startSubagent({
        conversationId: input.conversationId,
        botId: bot.id,
        runId: newSubagentRunId(),
        title,
        spec: fullSpec,
        timeoutMin,
        continueOf: null,
        round: 1,
      });
    }

    const prev = this.deps.db.getSubagent(continueId);
    if (!prev) {
      // A work-order id is the most likely wrong value: `assign_task` and `spawn_subagent` both hand ids back.
      const asTask =
        this.deps.db.getTask(continueId) ?? this.deps.db.listTasks({ taskConversationId: continueId, limit: 1 })[0];
      if (asTask) {
        return {
          ok: false,
          message: `没有分身 ${continueId}。这是工单，续用和插话请用 message_task，不要用 spawn_subagent。`,
        };
      }
      const byConversation = this.deps.db.subagentByConversation(continueId);
      if (byConversation) {
        return {
          ok: false,
          message: `continueId 要填分身 runId（sa…），不是会话 id。这个会话对应 #${byConversation.id}。`,
        };
      }
      return { ok: false, message: `没有分身 ${continueId}` };
    }
    if (prev.botId !== bot.id) return { ok: false, message: `分身 #${prev.id} 不属于当前 Bot，不能续用。` };
    // Opening one was the permission; another conversation of the same bot is not enough (D149 §1 rule 6).
    if (prev.parentConversationId !== input.conversationId) {
      return { ok: false, message: `只有开出分身 #${prev.id} 的那个会话能续用或插话。` };
    }
    if (parentWorkOrderIsTerminal(this.deps, input.conversationId)) {
      return { ok: false, message: '这个工单已经结束，不能再续用或插话分身。' };
    }
    // The chain is walked by id, one hop: a row is created with its predecessor, so the newest child is the tip.
    const child = this.deps.db.subagentContinuedBy(prev.id);
    if (child) {
      return { ok: false, message: `分身 #${prev.id} 不是最新一轮（最新是 #${child.id}）。请改用 #${child.id}。` };
    }
    const live = prev.status === 'queued' || prev.status === 'running';
    if (live && !prev.subagentConversationId) {
      return { ok: false, message: `分身 #${prev.id} 的会话还没建好，稍后再试。` };
    }
    const conversation = prev.subagentConversationId
      ? await this.deps.harness().conversation(conversationIdOf(prev.subagentConversationId), ctx)
      : undefined;
    if (!prev.subagentConversationId || !conversation) {
      // A continuation never creates a session to make up for a missing one — that would hide the loss.
      return { ok: false, message: `分身 #${prev.id} 的会话已经不在了，不能续用。` };
    }
    if (live) return this.steerSubagent({ runId: prev.id, conversation, botId: bot.id, text: fullSpec });

    // A new round takes a slot; an interjection does not. So the quota is only consulted here (D149 §1).
    const running = this.deps.db.countRunningSubagents(bot.id);
    if (running >= limit) return { ok: false, message: this.subagentQuotaMessage(bot.id, running, limit) };
    return this.startSubagent({
      conversationId: input.conversationId,
      botId: bot.id,
      runId: newSubagentRunId(),
      title,
      spec: fullSpec,
      timeoutMin,
      continueOf: prev.id,
      round: prev.round + 1,
      reusedConversationId: prev.subagentConversationId,
    });
  }

  private subagentQuotaMessage(botId: string, running: number, limit: number): string {
    return `${botId} 已经有 ${running} 个分身在跑（并发上限 ${limit}）。等一个结束，或先取消一个。`;
  }

  /**
   * Write the row and create the harness task — the half a first round and a continuation share.
   *
   * A continuation reuses `reusedConversationId` instead of asking `createTaskWorkerConversation` for another session:
   * the round runs in the session the previous round left. Its task still hangs on the **parent** conversation with
   * `background: true`, next to the first round's task; the session's owner stays the (now terminal) first task.
   */
  private async startSubagent(input: {
    conversationId: string;
    botId: string;
    runId: string;
    title: string;
    spec: string;
    timeoutMin: number;
    continueOf: string | null;
    round: number;
    reusedConversationId?: string | null;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    const now = Date.now();
    const row: SubagentRun = {
      id: input.runId,
      botId: input.botId,
      parentConversationId: input.conversationId,
      subagentConversationId: input.reusedConversationId ?? null,
      runtimeTaskId: null,
      continueOf: input.continueOf,
      round: input.round,
      title: input.title,
      spec: input.spec,
      status: 'queued',
      progress: '排队中',
      result: '',
      error: '',
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.deps.db.upsertSubagent(row);

    const subagentInput: WorkTaskInput = {
      workId: input.runId,
      kind: 'subagent',
      title: input.title,
      spec: input.spec,
      botId: input.botId,
      parentConversationId: input.conversationId,
      timeoutMin: input.timeoutMin,
      ...(input.reusedConversationId ? { reusedConversationId: input.reusedConversationId } : {}),
    };
    try {
      const runtimeTaskId = await this.deps.harness().commit(async (tx) => {
        const id = await tx.createTask(this.deps.workTask(), subagentInput, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(input.conversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      // 不写 `status`（`queued→running` 是 `open` 里 `apply` 的活），但 `runtime_task_id` 现在就得落：
      // `open` 抛错时行停在 `queued`，没有 harness id 就认不出该 abort 谁（与 `assignTask` 同一条）。
      log.info(`subagent ${input.runId}: runtime task ${runtimeTaskId}`);
      if (!markStarted(this.deps.db.db, input.runId, runtimeTaskId, Date.now())) {
        log.warn(`marking the runtime task ${runtimeTaskId} on ${input.runId} failed: the column was already set`);
      }
    } catch (error) {
      this.failDispatch(input.runId, error instanceof Error ? error.message : String(error));
      return { ok: false, message: `启动分身失败：${error instanceof Error ? error.message : String(error)}` };
    }
    const head = input.continueOf
      ? // 续用一轮的开头是动态拼的（轮次号、父 runId），不在 §1.3 的搬迁表里，留在 TS。
        `已在分身 #${input.continueOf} 的会话里开第 ${input.round} 轮 #${input.runId}（「${input.title}」）。` +
        SUBAGENT_IN_BACKGROUND
      : // 新开一轮的整句在 md 里（#29）：其中「它在后台跑…」那半与插话共用同一份文案。
        // §2.5（D212）之后返回值只有事实，不再跟 SUBAGENT_STOP。
        renderPrompt('events/spawn-result', { run: { id: input.runId, title: input.title } });
    return { ok: true, runId: input.runId, message: head };
  }

  /**
   * Interject into a live subagent session (D149 §1). No row, no task, no `round`: the text joins the round that is
   * already running and the answer comes back through that round's report.
   *
   * `steer` injects at the next tool boundary; `ConversationBusy` means another run owns the session right now, so the
   * text is queued as `followUp` instead and the answer says so. `foldChange` is deliberately not copied from
   * `message_task`: an interjection does not withdraw the previous one.
   */
  private async steerSubagent(input: {
    runId: string;
    conversation: Conversation;
    botId: string;
    text: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    // One token for both attempts: the busy one was never admitted, so the retry must not look like a second message.
    const requestId = subagentSteerRequestId(input.runId, randomUUID());
    const send = (whenBusy: 'steer' | 'followUp') =>
      input.conversation.submit(
        {
          type: 'input',
          content: input.text,
          whenBusy,
          requestId,
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.botId,
              to: input.botId,
              text: input.text,
              direction: 'request',
              taskId: input.runId,
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    let used: 'steer' | 'followUp' = 'steer';
    try {
      await send('steer');
    } catch (error) {
      if (!(error instanceof ConversationBusy)) throw error;
      used = 'followUp';
      await send('followUp');
    }
    const when = used === 'steer' ? '它会在当前工具轮结束后看到。' : '它会在这一轮结束后被处理。';
    const queued = used === 'followUp' ? '分身正忙，已改为排队，不会插进当前工具轮。' : '';
    return {
      ok: true,
      runId: input.runId,
      message: `已插话到分身 #${input.runId}（${used}）。${when}${queued}${SUBAGENT_STOP}`,
    };
  }

  async cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    const run = this.deps.db.getSubagent(input.runId);
    if (!run) return { ok: false, message: `没有分身 ${input.runId}` };
    if (input.fromBotId && input.fromBotId !== run.botId) {
      return { ok: false, message: `分身 #${run.id} 不属于当前 Bot，不能取消。` };
    }
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'timeout') {
      return { ok: false, message: `分身 #${run.id} 已结束（${run.status}）。` };
    }
    if (run.runtimeTaskId) {
      try {
        await this.deps.harness().abortTask(Number(run.runtimeTaskId) as TaskId, ctx);
      } catch (error) {
        log.warn(`aborting subagent ${run.id} failed`, error);
      }
    }
    if (run.subagentConversationId) {
      try {
        const conversation = await this.deps.harness().conversation(conversationIdOf(run.subagentConversationId), ctx);
        // Load-bearing for a continuation round (D149): its harness task does **not** own the session — the first
        // round's (now terminal) task does — so `abortTask` above stops nothing that runs inside it. Only this abort
        // does. Do not remove it when simplifying the cancel path.
        await conversation?.abort(ctx);
      } catch (error) {
        log.warn(`aborting the session of subagent ${run.id} failed`, error);
      }
    }
    const fresh = this.deps.db.getSubagent(run.id) ?? run;
    const reason = (input.reason ?? '').trim();
    this.deps.db.upsertSubagent({
      ...fresh,
      status: 'cancelled',
      progress: reason ? `已取消：${reason}` : '已取消（分身会话已中止）',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    return { ok: true, message: `分身 #${run.id} 已中止。` };
  }

  /**
   * Settle every unfinished task whose **executor** is a bot that is about to be deleted (D119).
   *
   * The work-order session will not finish on its own once the executor is gone. Stop the harness task (it owns
   * that session), settle the row as `failed`, then tell the delegator with the report request id so a late
   * report cannot double-deliver.
   */
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    const rows = this.deps.db.listTasks({ botId: input.botId, status: ['queued', 'running'], limit: 500 });
    let settled = 0;
    for (const row of rows) {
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
        progress: '失败（执行方已删除）',
        error: `执行方 Bot「${input.botName}」已被删除，任务无法继续，已标记失败。`,
        updatedAt: Date.now(),
        completedAt: Date.now(),
      });
      this.deps.events.publish({ type: 'task', data: next });
      settled += 1;
      await this.notifyDelegatorExecutorGone(next, input.botName);
    }
    // Private subagents of the deleted bot have nobody left to read the follow-up. Stop them too.
    for (const run of this.deps.db.listSubagents({ botId: input.botId, status: ['queued', 'running'], limit: 500 })) {
      try {
        await this.cancelSubagent({ runId: run.id, reason: '所属 Bot 已删除' });
      } catch (error) {
        log.warn(`cancelling subagent ${run.id} of the deleted bot failed`, error);
      }
    }
    if (settled > 0) log.warn(`settled ${settled} unfinished task(s) of the deleted bot ${input.botId}`);
    return { settled };
  }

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
          whenBusy: 'followUp',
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
    if (!this.deps.harness()) return result;
    try {
      const inspection = await this.deps.harness().inspect(ctx);
      // v1 has no migrate(). `blocked` is the verdict after the harness tries; a `sleeping` v1 task has not
      // been tried yet (resume waits for the timer) and would otherwise stay `running` and hold the quota.
      const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
      for (const row of this.deps.db.listTasks({ status: ['queued', 'running'], limit: 500 })) {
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
        const found = inspected.get(row.runtimeTaskId);
        if (row.failureReason === TURN_LIMIT_REASON && !found) {
          // A continued round whose resume task is gone while the row still says `running` (D146). Put it back to
          // the failure it came from, keep `failure_reason` so the card still offers 「继续」, and do **not** abort
          // the work-order session: the context in it is exactly what the next round needs.
          const copy = turnLimitCopy(undefined, undefined);
          const next = this.deps.db.upsertTask({
            ...row,
            status: 'failed',
            progress: copy.progress,
            error: copy.error,
            updatedAt: Date.now(),
            completedAt: Date.now(),
          });
          this.deps.events.publish({ type: 'task', data: next });
          result.failed += 1;
          log.warn(`reconciled continued task ${row.id}: its resume task is gone`);
          continue;
        }
        if (found && !staleAssignment(found)) continue;
        const reason = found
          ? '启动对账：任务定义已升级，旧的挂起状态无法继续'
          : '启动对账：任务在运行时侧已不存在';
        this.deps.db.upsertTask({
          ...row,
          status: 'failed',
          progress: '失败（启动对账）',
          error: reason,
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
        result.failed += 1;
        log.warn(`reconciled board task ${row.id}: ${reason}`);
        if (found) {
          try {
            await this.deps.harness().abortTask(Number(row.runtimeTaskId) as TaskId, ctx);
          } catch (error) {
            log.warn(`aborting the stale harness task of ${row.id} failed`, error);
          }
        }
      }
      if (result.skipped > 0) {
        log.warn(`${result.skipped} non-terminal board row(s) have no runtime task id; left untouched`);
      }
    } catch (error) {
      log.warn('board reconciliation failed', error);
    }
    return result;
  }

  /**
   * Same startup pass for `subagent_runs` (D131). A row left `running` after the harness task is gone keeps
   * occupying `countRunningSubagents` until someone cancels it by hand. Rows with no runtime id are skipped:
   * spawn writes the row before `createTask` returns, and a restart cannot tell that window from a dispatch.
   */
  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    const result = { failed: 0, skipped: 0 };
    if (!this.deps.harness()) return result;
    try {
      const inspection = await this.deps.harness().inspect(ctx);
      const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
      for (const run of this.deps.db.listSubagents({ status: ['queued', 'running'], limit: 500 })) {
        if (!run.runtimeTaskId) {
          result.skipped += 1;
          continue;
        }
        const found = inspected.get(run.runtimeTaskId);
        if (found && !staleSubagent(found)) continue;
        const reason = found
          ? '启动对账：分身在运行时侧已无法继续'
          : '启动对账：分身在运行时侧已不存在';
        this.deps.db.upsertSubagent({
          ...run,
          status: 'failed',
          progress: '失败（启动对账）',
          error: reason,
          updatedAt: Date.now(),
          completedAt: Date.now(),
        });
        result.failed += 1;
        log.warn(`reconciled subagent ${run.id}: ${reason}`);
        if (found) {
          try {
            await this.deps.harness().abortTask(Number(run.runtimeTaskId) as TaskId, ctx);
          } catch (error) {
            log.warn(`aborting the stale harness task of subagent ${run.id} failed`, error);
          }
        }
      }
      if (result.skipped > 0) {
        log.warn(`${result.skipped} non-terminal subagent row(s) have no runtime task id; left untouched`);
      }
    } catch (error) {
      log.warn('subagent reconciliation failed', error);
    }
    return result;
  }

  /**
   * 「看板说在跑、但已经没人能推进」的行（G-31）。判据、阈值与理由在 `src/runtime/stale-work.ts` 的文件头。
   *
   * 先查 `bot.db` 的候选（廉价、走 `status` 索引）；**没有候选就不读 harness**——这是常态，也是它敢每轮扫一次
   * 的原因。`inspect()` 失败时返回 `ok:false`：不能说「没有」。
   */
  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    const now = options.now ?? Date.now();
    const minAgeMs = options.minAgeMs ?? STALE_RUNNING_MIN_AGE_MS;
    const limit = options.limit ?? HEALTH_STALE_WORK_ITEMS;
    const candidates = this.deps.db.listStaleRunningCandidates(now - minAgeMs);
    if (candidates.length === 0) {
      return { ok: true, checkedAt: now, minAgeMs, total: 0, truncated: false, items: [] };
    }
    try {
      const inspection = await this.deps.harness().inspect(ctx);
      // 只要 id + 状态；`until` 是 `sleeping` 的唤醒时刻，`reason` 是 `blocked` 的原因（`task_too_old` 之类）。
      const live: HarnessTaskView[] = inspection.tasks.map((task) => {
        const state = task.state;
        return {
          id: String(task.record.id),
          state:
            state.kind === 'sleeping'
              ? { kind: state.kind, until: state.until }
              : state.kind === 'blocked'
                ? { kind: state.kind, reason: state.reason }
                : { kind: state.kind },
        };
      });
      const botNames = new Map(this.deps.store.listBots().map((bot) => [bot.id, bot.name]));
      const classified = classifyStaleRunning({ candidates, live, now, minAgeMs, botNames, limit });
      return {
        ok: true,
        checkedAt: now,
        minAgeMs,
        total: classified.total,
        // 候选行读满了库层上限：可能还有没看到的。
        truncated: classified.truncated || candidates.length >= STALE_RUNNING_LIST_LIMIT,
        items: classified.items,
      };
    } catch (error) {
      log.warn('卡住的行扫描：读 harness 在跑任务失败（这次不能判断）', error);
      return {
        ok: false,
        checkedAt: now,
        minAgeMs,
        total: 0,
        truncated: false,
        items: [],
        error: errorMessage(error),
      };
    }
  }

  async tasks(): Promise<BoardTask[]> {
    return this.deps.db.listTasks({ limit: 500 });
  }
}
