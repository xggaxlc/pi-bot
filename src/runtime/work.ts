import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy } from '@earendil-works/pi-durable';
import type { Conversation, Harness, Submission } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import { isResumableFailureReason } from '../contracts/work.js';
import type { BotDb, TaskQuery } from '../db.js';
import { resolveSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import { THINKING_LEVELS, type BoardTask, type BotConfig, type ModelRef, type SubagentRun, type TaskStatus, type ThinkingLevel } from '../domain/types.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { buildUserChatEntry, buildUserModelText } from './user-message-format.js';
import { foldChange, type FoldedChange } from './change-fold.js';
import type { ThreadDoc } from '../domain/docs.js';
import type { EventBus } from './events.js';
import { errorMessage } from './errors.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { ModelManager } from './models.js';
import type { StaleRunningReport } from './stale-work.js';
import { effectiveThinkingLevel } from './thread-instructions.js';
import type { ThreadService } from './threads.js';
import { PROVIDER_ERROR_REASON, TURN_LIMIT_REASON, UNKNOWN_REASON, failureCopy } from './turn-limit.js';
import { changeRequestId, taskContinueRequestId } from './work-ids.js';
import { setWorkItemProgress } from './work-items-mutate.js';
import {
  configuredInt,
  queryStaleRunningWork,
  reconcileBoardTaskRows,
  reconcileSubagentRunRows,
  revertContinueRow,
  settleTasksOfDeletedBotRuns,
} from './work-reconcile.js';
import { applyWorkStatus, markStarted, type WorkStatusTransition } from './work-status.js';
import {
  cancelBoardTask,
  listInitiatedWork,
  stopAllMessage,
  stopInitiatedWork,
  toStopAllSubagent,
  toStopAllTask,
  withdrawAssignmentHandoff,
  type StopAllFailure,
  type StopAllInbound,
  type StopAllInitiated,
  type StopAllKept,
  type StopAllLeft,
  type StopAllPreview,
  type StopAllResult,
  type StopAllRoutine,
  type StopAllSubagent,
  type StopAllTask,
} from './work-stop-all.js';
import { cancelSubagentRun, messageSubagentRun, spawnSubagentRun, steerSubagentRun } from './work-subagent.js';
import type { WorkTask, WorkTaskInput } from './work-task.js';
import { taskCardModelMessage } from './task-card-context.js';
import { neutralizeIdentityPrefixes } from '../security/external-content.js';
import {
  ASSIGNMENT_ASSIGN_REFUSAL,
  ASSIGNMENT_MESSAGE_TASK_REFUSAL,
  SUBAGENT_ASSIGN_REFUSAL,
  SUBAGENT_MESSAGE_TASK_REFUSAL,
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
} from './session-kind.js';

export type {
  StopAllFailure,
  StopAllInbound,
  StopAllInitiated,
  StopAllKept,
  StopAllLeft,
  StopAllPreview,
  StopAllResult,
  StopAllRoutine,
  StopAllSubagent,
  StopAllTask,
};
export { stopAllMessage, toStopAllSubagent, toStopAllTask };

const log = createLogger('work');
const ctx: Context = BACKGROUND_CONTEXT;

/** `assign_task` from a routine worker session (D230): model-visible, so glossary terms only (D228). */
export const ROUTINE_ASSIGN_REFUSAL =
  '定时任务的执行会话里不能派任务。执行类的活在这一轮做完能做的；做不完的、要修的、需要别的 Bot 接手的，写进 routine_complete 的 summary（notify: true）交给主对话。';

/**
 * `message_task` from a routine worker session (D231, supplements D230): steering a task or resuming one stopped at
 * the tool-round cap would start work that outlives the run, the same reason `assign_task` is refused.
 */
export const ROUTINE_MESSAGE_TASK_REFUSAL =
  '定时任务的执行会话里不能给已有任务补话，也不能让停住的任务继续。这一轮做完能做的；要追加要求或要它接着跑的，写进 routine_complete 的 summary（notify: true）交给主对话。';

export const TERMINAL_TASK_STATUSES: readonly BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

/** Read a strictly positive numeric bot setting without flooring (preserves fractional test timeouts). */
function positiveNumberSetting(values: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = Number(values[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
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
  models?: ModelManager;
  threads: ThreadService;
  /** Late-bound: the harness only exists after `Platform.start()`. */
  harness(): Harness;
  /**
   * `app.work`（G4b-wire 起工单首轮 / 续跑 / 分身都跑在它上面）。同样是 `start()` 里建出来的，晚绑定。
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
  deliverAcpTaskMessage?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    origin?: 'user' | 'bot';
    deferredEntry?: { kind: string; data: JsonValue; requestId?: string };
  }) => Promise<void> | void;
  abortAcpConversation?: (conversationId: string) => Promise<void>;
  hasActiveAcpRun?: (conversationId: string) => boolean;
  deliverAcpSubagentMessage?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    mode: 'steer' | 'followUp';
    fromBotId: string;
    origin?: 'user' | 'bot';
    deferredEntry?: { kind: string; data: JsonValue; requestId?: string };
  }) => Promise<void> | void;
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

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    fromTool?: boolean;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    const { bot: fromBot, thread: fromThread } = await this.deps.whoIs(input.fromConversationId);
    // D230 (supersedes D121's allowance): a routine run's worker session (`sched:` — the main run and the `watch`
    // check alike) never dispatches. Both routine kinds (D227) must finish inside their own slot; a child task
    // would outlive the run and overlap the next trigger. Same gate and same wording as `spawnSubagentRun`.
    // Refused before anything is written. Rows an older version dispatched from a routine already carry the DM as
    // `fromConversationId`, so their receipts still land there without any routing here.
    if (isRoutineWorkerSession(fromThread)) {
      return { ok: false, message: ROUTINE_ASSIGN_REFUSAL };
    }
    // D260: a work-order session and a subagent session must finish the work themselves.
    // Refused before anything is written — no board row, no child session, no concurrency slot.
    if (isAssignmentSession(fromThread)) {
      return { ok: false, message: ASSIGNMENT_ASSIGN_REFUSAL };
    }
    if (isSubagentSession(fromThread)) {
      return { ok: false, message: SUBAGENT_ASSIGN_REFUSAL };
    }
    const target = this.deps.store.getBot(input.toBotId);
    if (!target) {
      const candidates = this.deps.store.listBots().map((bot) => bot.id);
      return { ok: false, message: `未知 Bot「${input.toBotId}」。可用：${candidates.join(', ')}` };
    }
    if (target.id === fromBot.id) return { ok: false, message: '不能把任务派给自己。' };
    if (!input.title.trim() || !input.spec.trim()) return { ok: false, message: 'title 和 spec 不能为空。' };

    const settings = resolveSettings(target.id).values;
    const depth = this.dispatchDepth(input.fromConversationId);
    const maxDepth = configuredInt(
      settings,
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
    const limit = configuredInt(settings, 'runtime.concurrency', 2, 1);
    if (running >= limit) {
      return { ok: false, message: `${target.id} 已经有 ${running} 个任务在跑（并发上限 ${limit}）。稍后再派，或先取消一个。` };
    }

    const fromConversationId = input.fromConversationId;
    const taskId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const now = Date.now();
    const isAcpTarget = Boolean(target.acpAgentId?.trim());
    const models = this.deps.models;
    const effectiveModel = isAcpTarget ? undefined : (target.model ?? models?.defaultModelRef());
    const supported = models
      ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref)
      : () => [...THINKING_LEVELS];
    const clamp = models
      ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
      : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;
    const thinkingLevel = isAcpTarget ? undefined : effectiveThinkingLevel(target, effectiveModel, supported, clamp);
    const rawContextWindow = !isAcpTarget && effectiveModel ? models?.contextWindow(effectiveModel) : undefined;
    const contextWindow =
      typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
        ? Math.round(rawContextWindow)
        : undefined;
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
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.deps.db.upsertTask(board);
    this.deps.events.publish({ type: 'task', data: board });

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
      timeoutMin: positiveNumberSetting(settings, 'runtime.taskTimeoutMin', DEFAULTS.taskTimeoutMin),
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
      const msg = errorMessage(error);
      this.failDispatch(taskId, msg);
      return { ok: false, message: `派发失败：${msg}` };
    }

    const delegator = await this.deps.harness().conversation(conversationIdOf(fromConversationId), ctx);
    const cardAt = Date.now();
    const cardStatus = this.deps.db.getTask(taskId)?.status ?? 'queued';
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
            status: cardStatus,
            direction: 'outbound',
            at: cardAt,
          },
          ...(input.fromTool !== true
            ? {
                model: taskCardModelMessage({
                  direction: 'outbound',
                  taskId,
                  title: input.title,
                  peerBotId: target.id,
                  peerBotName: target.name,
                  status: cardStatus,
                  at: cardAt,
                }),
              }
            : {}),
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
    /** The calling session, when the call comes from a tool. Absent for the UI / HTTP path (a person). */
    fromConversationId?: string;
    /** 区分人工控制台插话与 Bot 调工具追加要求；默认按 Bot 处理以兼容现有调用方。 */
    source?: 'bot' | 'user';
  }): Promise<{ ok: boolean; message: string }> {
    // D231 (supplements D230): a routine worker session (`sched:`) neither steers a task nor resumes one stopped at
    // the tool-round cap — either starts work that outlives the run. Same gate as `assignTask`, checked before the
    // task is even looked up, so nothing is written. The DM a routine wakes is not `sched:` and is unaffected.
    if (input.fromConversationId) {
      const { thread: fromThread } = await this.deps.whoIs(input.fromConversationId);
      if (isRoutineWorkerSession(fromThread)) {
        return { ok: false, message: ROUTINE_MESSAGE_TASK_REFUSAL };
      }
      if (isAssignmentSession(fromThread)) {
        return { ok: false, message: ASSIGNMENT_MESSAGE_TASK_REFUSAL };
      }
      if (isSubagentSession(fromThread)) {
        return { ok: false, message: SUBAGENT_MESSAGE_TASK_REFUSAL };
      }
    }
    const task = this.deps.db.getTask(input.taskId);
    if (!task) {
      const asSubagent =
        this.deps.db.getSubagent(input.taskId) ?? this.deps.db.subagentByConversation(input.taskId);
      if (asSubagent) {
        const sameOwner =
          asSubagent.botId === input.fromBotId &&
          (!input.fromConversationId || asSubagent.parentConversationId === input.fromConversationId);
        if (sameOwner) {
          return {
            ok: false,
            message: `没有任务 ${input.taskId}。这是当前会话开出的私有分身（#${asSubagent.id}），向运行中分身追加说明或对已结束（完成/失败/超时/取消）分身拉起接着做请改用 spawn_subagent 并传 continueId="${asSubagent.id}"，不要用 message_task。`,
          };
        }
        return {
          ok: false,
          message: `没有任务 ${input.taskId}。这是属于其他 Bot 或其他会话的私有分身（#${asSubagent.id}），不能从当前会话追加或插话。`,
        };
      }
      return { ok: false, message: `没有任务 ${input.taskId}` };
    }
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (TERMINAL_TASK_STATUSES.includes(task.status)) {
      // The one terminal state that can be resumed in place by *this tool* (D146): stopped at the tool-round cap,
      // context intact. `provider_error` is resumable too (D263), but not from here: it has no text to act on, so a
      // `message_task` on it would silently drop the body — the UI's 「重试」 button (same `/continue` route) is its
      // only entry. The tool name stays `message_task` (D133) and the allowlist is exactly this column. Mode and text
      // are ignored on purpose: a continue starts no user message, so the text must not be submitted as an `input`.
      if (task.status === 'failed' && task.failureReason === TURN_LIMIT_REASON) {
        const resumed = await this.continueTask({ taskId: task.id, fromBotId: input.fromBotId });
        if (!resumed.ok) return { ok: false, message: resumed.message };
        return {
          ok: true,
          message: `${resumed.message}这次没有把你的正文送进会话（「继续」是从工具结果接着跑，不是新指令）；要追加要求，等它回到 running 再发。`,
        };
      }
      // 供应商报错也不是「只能重派」：卡片上有「重试」（D263），但这条工具不递正文，所以只能指路——
      // 留一句「请新建任务」会把用户推回「重派一条新工单、上一轮上下文作废」的老路。
      if (task.status === 'failed' && task.failureReason === PROVIDER_ERROR_REASON) {
        return {
          ok: false,
          message: `任务 #${task.id} 是供应商报错停住的，请在卡片上点「重试」（这条工具不递正文）。`,
        };
      }
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），如需继续请新建任务。` };
    }
    // The work-order session is the bot's own working context for this task (D131). Steering it is not
    // reaching into a private subagent — those are a different table and have no address.
    const execConversation = task.taskConversationId;
    if (!execConversation) {
      return { ok: false, message: `任务 #${task.id} 的任务会话还没建好，稍后再试。` };
    }
    const conversation = await this.deps.harness().conversation(conversationIdOf(execConversation), ctx);
    if (!conversation) return { ok: false, message: '任务会话不存在' };
    await this.deps.threads.ensureAgentChange(execConversation);
    const isUser = input.source === 'user';
    const text = isUser
      ? buildUserModelText(input.text)
      : renderPrompt('events/append', { task: { id: task.id }, text: neutralizeIdentityPrefixes(input.text) });

    const executor = this.deps.store.getBot(task.toBotId);
    if (executor?.acpAgentId?.trim()) {
      const mode = input.mode === 'followUp' ? 'followUp' : input.mode === 'interrupt' ? 'interrupt' : 'steer';
      const reqId = changeRequestId(task.id, randomUUID());
      const acpEntry = isUser
        ? buildUserChatEntry(input.text)
        : {
            kind: 'app.bot-message' as const,
            data: {
              from: input.fromBotId,
              to: task.toBotId,
              text: input.text,
              direction: 'request',
              taskId: task.id,
              at: Date.now(),
            },
          };
      if (this.deps.deliverAcpTaskMessage) {
        await this.deps.deliverAcpTaskMessage({
          conversation,
          conversationId: execConversation,
          bot: executor,
          modelPrompt: text,
          displayText: input.text,
          mode,
          fromBotId: input.fromBotId,
          origin: isUser ? 'user' : 'bot',
          deferredEntry: { ...acpEntry, requestId: reqId },
        });
      } else {
        await conversation.submit(
          { type: 'write', requestId: reqId, entry: acpEntry },
          ctx,
        );
      }
      const effectiveMode = mode === 'interrupt' ? 'interrupt' : 'followUp';
      const steerNote =
        mode === 'steer' ? '外部 ACP 智能体不支持回合中干预，已改为排队，会在这一轮结束后被处理。' : '';
      return {
        ok: true,
        message: `已投递到任务 #${task.id} 的任务会话（${effectiveMode}）。${steerNote}`,
      };
    }

    let mode: 'steer' | 'followUp' = input.mode === 'followUp' ? 'followUp' : 'steer';
    let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
    if (input.mode === 'interrupt') {
      handoff = await withdrawAssignmentHandoff(this.deps, execConversation, task.id, true);
      mode = handoff === 'aborted' ? 'followUp' : 'steer';
    } else {
      await this.deps.refreshBeforeDispatch(execConversation);
    }

    const token = randomUUID();
    const change = await this.admitChange(conversation, execConversation, input, token, mode, ctx, text);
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
      message: [`已投递到任务 #${task.id} 的任务会话（${change.used}）。`, withdrawnHandoff, previous, when]
        .filter(Boolean)
        .join(''),
    };
  }

  /**
   * Resume a work order that stopped at its tool-round cap or on a provider error, in the same session (D146 / D263).
   *
   * Three steps, and the order matters:
   * 1. `apply(failed→running)` — one CAS flips `failed` + a resumable reason (`turn_limit` / `provider_error`) to
   *    `running`, bumps `resume_round`, clears `completed_at` / `runtime_task_id`, and writes the single
   *    `continue:<round>` event. 0 rows means "already continuing" or "not this kind of failure", and **that** is what
   *    makes a double click open one round, not the front-end. (G4b-wire 之前另有一个旧占位函数，已删：两个都调会把
   *    `resume_round` 加两次，`task-continue:<id>:<round>` 和 `continue:<round>` 就对不上了。)
   * 2. `submit({ type:'continue' })` — no user message, so the run resumes on the tool results it stopped on
   *    (`harness/types.d.ts` `SubmissionDraft` `type:'continue'`). Valid for **both** reasons: the session already holds
   *    the failed round's tool results, and `provider_error` leaves exactly the same thing behind (a run that produced
   *    no text). The request id is the round, so the base hands back the first submission for a repeat (`D42`).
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
    if (task.status === 'running') {
      return {
        ok: true,
        already: true,
        round: Number(task.resumeRound ?? 0),
        message: '已经在继续这一轮。',
      };
    }
    if (task.status !== 'failed' || !isResumableFailureReason(task.failureReason)) {
      return { ok: false, message: `任务 #${task.id} 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。` };
    }
    const settings = resolveSettings(task.toBotId).values;
    const runningCount = this.deps.db.countRunning(task.toBotId);
    const limit = configuredInt(settings, 'runtime.concurrency', 2, 1);
    if (runningCount >= limit) {
      return {
        ok: false,
        message: `${task.toBotId} 已经有 ${runningCount} 个任务在跑（并发上限 ${limit}）。等空出并发槽位后再点继续，或先取消一个。`,
      };
    }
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
      return { ok: false, message: `任务 #${task.id} 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。` };
    }
    const round = Number(claim.row?.resume_round ?? 0);
    const running = this.deps.db.getTask(task.id) ?? task;
    this.deps.events.publish({ type: 'task', data: running });

    const session = running.taskConversationId;
    const dm = running.conversationId;
    if (!session || !dm) {
      revertContinueRow(this.deps, running);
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
      revertContinueRow(this.deps, running);
      return { ok: false, message: `任务 #${task.id} 的任务会话不在或正忙，这次没有继续；原因还在，可以再点一次。` };
    }

    const timeoutMin = positiveNumberSetting(
      resolveSettings(running.toBotId).values,
      'runtime.taskTimeoutMin',
      DEFAULTS.taskTimeoutMin,
    );
    // 续跑轮的 input（§1.5 第二张表）：同一行再起一轮，`initial` 直接从 `run` 起。
    const resumeInput: WorkTaskInput = {
      workId: running.id,
      kind: 'assignment',
      resume: true,
      round,
      title: running.title,
      fromBotId: running.fromBotId,
      executorBotId: running.toBotId,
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
      // `provider_error` 是「恢复后再试一次」，不能说成「从工具结果接着跑」（D263 §2.3 的文案表）。`turn_limit`
      // 这句一字不改：它是 D146 的原文案，测试与卡片都按它钉的。
      const retrying = task.failureReason === PROVIDER_ERROR_REASON;
      return {
        ok: true,
        round,
        message: retrying
          ? `任务 #${task.id} 重试中（第 ${round} 轮）：从原任务会话接着跑，不是重派。`
          : `任务 #${task.id} 继续中（第 ${round} 轮）：从它停下的工具结果接着跑，不是重派。`,
      };
    } catch (error) {
      log.warn(`creating the resume task for ${task.id} (round ${round}) failed`, error);
      try {
        const conv = await this.deps.harness().conversation(conversationId, ctx);
        await conv?.abort(ctx);
      } catch (abortError) {
        log.warn(`aborting continued session ${session} after createTask failure failed`, abortError);
      }
      revertContinueRow(this.deps, running);
      return { ok: false, message: `任务 #${task.id} 的继续没建起来：${errorMessage(error)}` };
    }
  }

  private async admitChange(
    conversation: Conversation,
    execConversation: string,
    input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
    token: string,
    mode: 'steer' | 'followUp',
    context: Context,
    content?: string,
  ): Promise<FoldedChange> {
    const conversationId = conversationIdOf(execConversation);
    const previousToken = this.deps.db.pendingChange(input.taskId);
    const previousId = previousToken
      ? await this.deps.harness().commit(async (tx) => {
          const record = await tx.submissionByRequest(conversationId, changeRequestId(input.taskId, previousToken));
          // 已经被用户从队列撤回（unanswered）的上一版不再当成待折叠或已执行过的前版。
          return record && record.status !== 'unanswered' ? record.id : undefined;
        }, ctx)
      : undefined;
    return foldChange({
      hasPrevious: previousId !== undefined,
      submit: () =>
        this.admitTaskMessage(conversation, input, mode, context, {
          requestId: changeRequestId(input.taskId, token),
          ...(content === undefined ? {} : { content }),
        }),
      abortPrevious: () =>
        previousId !== undefined
          ? this.deps.harness().abortSubmission(previousId, context, conversationId)
          : Promise.resolve('not_found' as const),
    });
  }

  private async admitTaskMessage(
    conversation: Conversation,
    input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
    mode: 'steer' | 'followUp',
    context: Context,
    options: { requestId?: string; content?: string } = {},
  ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }> {
    const content = options.content ?? input.text;
    const entry =
      input.source === 'user'
        ? buildUserChatEntry(input.text)
        : {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: this.deps.db.getTask(input.taskId)?.toBotId ?? '',
              text: input.text,
              direction: 'request',
              taskId: input.taskId,
              at: Date.now(),
            },
          };
    const send = (whenBusy: 'steer' | 'followUp') =>
      conversation.submit(
        {
          type: 'input',
          content,
          whenBusy,
          ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
          entry,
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

  private stopHandlers() {
    return {
      cancelTask: (arg: { taskId: string; reason: string; fromBotId: string }, seen: Set<string>) =>
        this.cancelTask(arg, seen),
      cancelSubagent: (arg: { runId: string; reason?: string; fromBotId?: string }) => this.cancelSubagent(arg),
    };
  }

  async cancelTask(
    input: { taskId: string; reason: string; fromBotId: string },
    seen: Set<string> = new Set(),
  ): Promise<{ ok: boolean; message: string }> {
    return cancelBoardTask(this.deps, this.stopHandlers(), input, seen);
  }

  listInitiated(botId: string, conversationId: string): StopAllInitiated {
    return listInitiatedWork(this.deps, botId, conversationId);
  }

  async stopInitiated(input: {
    botId: string;
    reason: string;
    tasks: BoardTask[];
    subagents: SubagentRun[];
    seen: Set<string>;
    seenSubagents: Set<string>;
  }): Promise<{ failed: StopAllFailure[] }> {
    return stopInitiatedWork(this.stopHandlers(), input);
  }

  /**
   * Persist a board row mutation, broadcast the task event, and (for lifecycle changes) notify the sidebar.
   * R-07（D198）：影响到的侧栏行 = 执行方（它那一行在跑）+ 派单方（它等回执 / 等你处理）。
   */
  private publishTaskUpdate(task: BoardTask, notify = false): BoardTask {
    const next = this.deps.db.upsertTask(task);
    this.deps.events.publish({ type: 'task', data: next });
    if (notify) this.deps.noteActivity([next.toBotId, next.fromBotId]);
    return next;
  }

  updateTaskProgress(taskId: string, progress: string): void {
    const task = this.deps.db.getTask(taskId);
    if (!task) return;
    this.publishTaskUpdate({ ...task, progress, updatedAt: Date.now() });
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
   * 派发没建起任务：行还停在 `queued`（`open` 没进来过）就 `queued→failed`；`open` 抢先把它翻成 `running`
   * 就再试 `running→failed`（与 `work-task.ts` 的 `failOpen` 同一条）。行已是别的终态则不动。
   */
  private failDispatch(taskId: string, error: string): void {
    const base: Omit<WorkStatusTransition, 'from'> = {
      workId: taskId,
      to: 'failed',
      now: Date.now(),
      error,
      failureReason: UNKNOWN_REASON,
    };
    const outcome = applyWorkStatus(this.deps.db.db, { ...base, from: 'queued' });
    if (!outcome.applied && outcome.rejection?.status === 'running') {
      applyWorkStatus(this.deps.db.db, { ...base, from: 'running' });
    }
    const task = this.deps.db.getTask(taskId);
    if (task) {
      this.deps.events.publish({ type: 'task', data: task });
      return;
    }
    const subagent = this.deps.db.getSubagent(taskId);
    if (subagent) this.deps.events.publish({ type: 'subagent', data: subagent });
  }

  markInterrupted(taskId: string): BoardTask | undefined {
    const task = this.deps.db.getTask(taskId);
    if (!task) return undefined;
    const now = Date.now();
    return this.publishTaskUpdate({
      ...task,
      status: 'failed',
      progress: '用户打断：派发已被撤回，任务未执行',
      error: '用户打断：排队中的派发被撤回，任务没有执行；需要的话请重新派发。',
      updatedAt: now,
      completedAt: now,
    });
  }

  /** `open` finished: record the executor dm and the work-order session. */
  markRunning(taskId: string, input: { conversationId: string; taskConversationId?: string }): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    this.publishTaskUpdate(
      {
        ...board,
        conversationId: input.conversationId,
        taskConversationId: input.taskConversationId || board.taskConversationId,
        updatedAt: Date.now(),
      },
      true,
    );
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
    if (!existing || TERMINAL_TASK_STATUSES.includes(existing.status)) return;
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
    const now = Date.now();
    this.publishTaskUpdate(
      {
        ...existing,
        status: input.status,
        result: input.answer,
        progress,
        error,
        failureReason: input.status === 'failed' ? input.failureReason || UNKNOWN_REASON : '',
        completedAt: now,
        updatedAt: now,
        runtimeTaskId: input.runtimeTaskId,
      },
      true,
    );
  }

  /** The `abort` phase. A row `cancelTask` already annotated keeps its progress. */
  markCancelled(taskId: string): void {
    const board = this.deps.db.getTask(taskId);
    if (!board) return;
    if (TERMINAL_TASK_STATUSES.includes(board.status) && board.status !== 'cancelled') return;
    const specific = board.status === 'cancelled' && board.progress.trim() !== '';
    const now = Date.now();
    this.publishTaskUpdate(
      {
        ...board,
        status: 'cancelled',
        progress: specific ? board.progress : '已取消',
        updatedAt: now,
        completedAt: now,
      },
      true,
    );
  }

  markFailed(taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void {
    const board = this.deps.db.getTask(taskId);
    if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
    const now = Date.now();
    this.publishTaskUpdate(
      {
        ...board,
        status: 'failed',
        progress: `失败（${phase} 阶段）`,
        error: errorMessage(error),
        updatedAt: now,
        completedAt: now,
      },
      true,
    );
  }

  /** Kept for direct unit-test coverage of the `ConversationBusy` fallback (`test/subagent-continue.test.ts`). */
  private steerSubagent(input: {
    runId: string;
    conversation: Conversation;
    botId: string;
    text: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return steerSubagentRun(input);
  }

  async spawnSubagent(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
    model?: string;
    thinkingLevel?: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return spawnSubagentRun(
      this.deps,
      {
        createRuntimeTask: (subagentInput, parentConversationId) =>
          this.deps.harness().commit(async (tx) => {
            const id = await tx.createTask(this.deps.workTask(), subagentInput, {
              ownership: { kind: 'conversation' },
              conversationId: conversationIdOf(parentConversationId),
              background: true,
            });
            return String(id);
          }, ctx),
        failDispatch: (workId, error) => this.failDispatch(workId, error),
      },
      input,
    );
  }

  async cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    return cancelSubagentRun(this.deps, input);
  }

  async messageSubagent(input: {
    runId: string;
    text: string;
    mode?: 'steer' | 'followUp';
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return messageSubagentRun(this.deps, input);
  }

  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    return settleTasksOfDeletedBotRuns(this.deps, (arg) => this.cancelSubagent(arg), input);
  }

  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    return reconcileBoardTaskRows(this.deps);
  }

  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    return reconcileSubagentRunRows(this.deps);
  }

  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    return queryStaleRunningWork(this.deps, options);
  }

  async tasks(filter?: TaskQuery): Promise<BoardTask[]> {
    return this.deps.db.listTasks({ ...filter, limit: filter?.limit ?? 500 });
  }
}
