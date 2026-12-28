import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { ConversationBusy } from '@earendil-works/pi-durable';
import type { Conversation, Submission } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../../config.js';
import { isResumableFailureReason } from '../../contracts/work.js';
import { DEFAULT_BOT_CONCURRENCY, resolveSettings } from '../../domain/settings.js';
import { renderPrompt } from '../../prompts/render.js';
import { buildUserChatEntry, buildUserModelText, withInterjectionNote } from '../user-message-format.js';
import { foldChange, type FoldedChange } from '../change-fold.js';
import { errorMessage } from '../errors.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { PROVIDER_ERROR_REASON, TURN_LIMIT_REASON } from '../turn-limit.js';
import { changeRequestId, taskContinueRequestId } from '../work-ids.js';
import { configuredInt, revertContinueRow } from '../work-reconcile.js';
import { applyWorkStatus, markStarted } from '../work-status.js';
import { withdrawAssignmentHandoff } from '../work-stop-all.js';
import type { WorkTaskInput } from '../work-task.js';
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import {
  ASSIGNMENT_MESSAGE_TASK_REFUSAL,
  SUBAGENT_MESSAGE_TASK_REFUSAL,
  SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL,
  SWARM_MESSAGE_TASK_REFUSAL,
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../session-kind.js';
import { log, ctx, positiveNumberSetting, submissionStatusOf } from './shared.js';
import { ROUTINE_MESSAGE_TASK_REFUSAL, TERMINAL_TASK_STATUSES } from './types.js';
import type { WorkServiceState } from './internal.js';
import { isTaskParty } from './task-party.js';

export async function messageTask(state: WorkServiceState, input: {
  taskId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
  fromBotId: string;
  /** The calling session, when the call comes from a tool. Absent for the UI / HTTP path (a person). */
  fromConversationId?: string;
  /** 区分人工控制台插话与 Bot 调工具追加要求；默认按 Bot 处理以兼容现有调用方。 */
  source?: 'bot' | 'user';
}): Promise<{ ok: boolean; message: string }> {
  const requestedMode: 'steer' | 'followUp' | 'interrupt' =
    input.mode === 'steer' || input.mode === 'followUp' || input.mode === 'interrupt' ? input.mode : 'interrupt';
  // D231 (supplements D230): a routine worker session (`sched:`) neither steers a task nor resumes one stopped at
  // the tool-round cap — either starts work that outlives the run. Same gate as `assignTask`, checked before the
  // task is even looked up, so nothing is written. The DM a routine wakes is not `sched:` and is unaffected.
  if (input.fromConversationId) {
    const { thread: fromThread } = await state.deps.whoIs(input.fromConversationId);
    if (isRoutineWorkerSession(fromThread)) {
      return { ok: false, message: ROUTINE_MESSAGE_TASK_REFUSAL };
    }
    if (isAssignmentSession(fromThread)) {
      return { ok: false, message: ASSIGNMENT_MESSAGE_TASK_REFUSAL };
    }
    if (isSubagentSession(fromThread)) {
      return { ok: false, message: SUBAGENT_MESSAGE_TASK_REFUSAL };
    }
    if (isSwarmMemberSession(fromThread)) {
      return { ok: false, message: SWARM_MESSAGE_TASK_REFUSAL };
    }
    if (isSwarmCoordinatorSession(fromThread)) {
      return { ok: false, message: SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL };
    }
  }
  const task = state.deps.db.getTask(input.taskId);
  if (!task) {
    const asSubagent =
      state.deps.db.getSubagent(input.taskId) ?? state.deps.db.subagentByConversation(input.taskId);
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
  // 与 cancel_task 同一条当事人校验：派单方 / 执行方 / 人工控制台之外一律按「没有任务」拒绝，
  // 不泄漏任务是否存在，也不让第三方 Bot 往别人的工单里插话或借终态「继续」拉起任务。
  if (!isTaskParty(task, input)) {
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
      const resumed = await continueTask(state, { taskId: task.id, fromBotId: input.fromBotId });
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
  const conversation = await state.deps.harness().conversation(conversationIdOf(execConversation), ctx);
  if (!conversation) return { ok: false, message: '任务会话不存在' };
  await state.deps.threads.ensureAgentChange(execConversation);
  const isUser = input.source === 'user';
  const text = isUser
    ? buildUserModelText(input.text)
    : renderPrompt('events/append', { task: { id: task.id }, text: neutralizeIdentityPrefixes(input.text) });

  const executor = state.deps.store.getBot(task.toBotId);
  if (executor?.acpAgentId?.trim()) {
    const mode = requestedMode;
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
    let delivery: 'steered' | 'queued' | 'interrupted' | 'cancelled' | void = undefined;
    if (state.deps.deliverAcpTaskMessage) {
      delivery = await state.deps.deliverAcpTaskMessage({
        conversation,
        conversationId: execConversation,
        bot: executor,
        modelPrompt: withInterjectionNote(text, '任务'),
        displayText: input.text,
        mode,
        fromBotId: input.fromBotId,
        origin: isUser ? 'user' : 'bot',
        deferredEntry: { ...acpEntry, requestId: reqId },
      });
      if (delivery === 'cancelled') {
        return {
          ok: false,
          message: `任务 #${task.id} 的当前回合已重置或清空，这次插话已取消，未排队到新回合。`,
        };
      }
    } else {
      await conversation.submit(
        { type: 'write', requestId: reqId, entry: acpEntry },
        ctx,
      );
    }
    const effectiveMode =
      mode === 'interrupt'
        ? 'interrupt'
        : mode === 'steer' && delivery === 'steered'
          ? 'steer'
          : 'followUp';
    const modeNote =
      mode === 'interrupt'
        ? '已打断它当前这一轮，立即处理。'
        : effectiveMode === 'steer'
          ? '已直接注入当前回合（steer）。'
          : mode === 'steer'
            ? '当前外部 ACP 智能体不支持回合中干预或当前未在执行回合，已改为排队，会在这一轮结束后被处理。'
            : '';
    return {
      ok: true,
      message: `已投递到任务 #${task.id} 的任务会话（${effectiveMode}）。${modeNote}`,
    };
  }

  const interruptRequested = requestedMode === 'interrupt';
  const mode: 'steer' | 'followUp' = requestedMode === 'steer' ? 'steer' : 'followUp';
  let handoff: 'aborted' | 'already_placed' | 'settled' | 'not_found' = 'not_found';
  if (interruptRequested) {
    handoff = await withdrawAssignmentHandoff(state.deps, execConversation, task.id, true);
  } else {
    await state.deps.refreshBeforeDispatch(execConversation);
  }

  const token = randomUUID();
  const change = await admitChange(state, conversation, execConversation, input, token, mode, ctx, text);
  recordPendingChange(state, task.id, token);

  const interruptRound = interruptRequested && handoff !== 'aborted';
  let interrupted = false;
  let immediate = false;
  if (interruptRound) {
    const status = await submissionStatusOf(change.submission, ctx);
    if (status === 'queued') {
      interrupted = await state.deps.interruptQueueItem(execConversation, String(change.submission.id));
    } else if (status === 'placed' || status === 'done' || status === undefined) {
      immediate = true;
    }
  }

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
  const deliveredMode: 'steer' | 'followUp' | 'interrupt' = interruptRound
    ? interrupted || immediate
      ? 'interrupt'
      : 'followUp'
    : change.used;
  const when = interruptRound
    ? interrupted
      ? '已打断它当前这一轮，立即处理。'
      : immediate
        ? '它当前空闲，已立即开始处理。'
        : '它会在这一轮结束后被处理。'
    : change.used === 'steer'
      ? '它会在当前工具轮结束后看到。'
      : '它会在这一轮结束后被处理。';
  return {
    ok: true,
    message: [`已投递到任务 #${task.id} 的任务会话（${deliveredMode}）。`, withdrawnHandoff, previous, when]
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
export async function continueTask(state: WorkServiceState, input: {
  taskId: string;
  fromBotId?: string;
}): Promise<{ ok: boolean; message: string; already?: boolean; round?: number }> {
  const task = state.deps.db.getTask(input.taskId);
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
  const runningCount = state.deps.db.countRunning(task.toBotId);
  const limit = configuredInt(settings, 'runtime.concurrency', DEFAULT_BOT_CONCURRENCY, 1);
  if (runningCount >= limit) {
    return {
      ok: false,
      message: `${task.toBotId} 已经有 ${runningCount} 个任务在跑（并发上限 ${limit}）。等空出并发槽位后再点继续，或先取消一个。`,
    };
  }
  // 抢占只有这一处写口：`apply(failed→running)`（CAS + `continue:<round>` 事件同一个 SAVEPOINT）。
  const claim = applyWorkStatus(state.deps.db.db, { workId: task.id, from: 'failed', to: 'running', now: Date.now() });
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
  const running = state.deps.db.getTask(task.id) ?? task;
  state.deps.events.publish({ type: 'task', data: running });

  const session = running.taskConversationId;
  const dm = running.conversationId;
  if (!session || !dm) {
    revertContinueRow(state.deps, running);
    return { ok: false, message: `任务 #${task.id} 没有任务会话，无法继续。` };
  }
  const conversationId = conversationIdOf(session);
  const requestId = taskContinueRequestId(task.id, round);
  let admitted = false;
  try {
    const conversation = await state.deps.harness().conversation(conversationId, ctx);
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
    admitted = await state.deps.harness()
      .commit(async (tx) => (await tx.submissionByRequest(conversationId, requestId)) !== undefined, ctx)
      .catch(() => false);
  }
  if (!admitted) {
    revertContinueRow(state.deps, running);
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
    const runtimeTaskId = await state.deps.harness().commit(async (tx) => {
      const id = await tx.createTask(state.deps.workTask(), resumeInput, {
        // Same shape as the original dispatch: the wall clock restarts here, and the run may outlive the
        // delegator's window (D131).
        ownership: { kind: 'conversation' },
        conversationId: conversationIdOf(running.fromConversationId || running.conversationId || ''),
        background: true,
      });
      return String(id);
    }, ctx);
    // `runtime_task_id` 在 `failed→running` 那一格被清空，这里补回来：只写这一列，不改 `status`、不写事件。
    if (!markStarted(state.deps.db.db, running.id, runtimeTaskId, Date.now())) {
      log.warn(`marking the resume task ${runtimeTaskId} on ${running.id} failed: the column was already set`);
    }
    const next = state.deps.db.getTask(running.id) ?? running;
    state.deps.events.publish({ type: 'task', data: next });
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
      const conv = await state.deps.harness().conversation(conversationId, ctx);
      await conv?.abort(ctx);
    } catch (abortError) {
      log.warn(`aborting continued session ${session} after createTask failure failed`, abortError);
    }
    revertContinueRow(state.deps, running);
    return { ok: false, message: `任务 #${task.id} 的继续没建起来：${errorMessage(error)}` };
  }
}

export async function admitChange(state: WorkServiceState,
  conversation: Conversation,
  execConversation: string,
  input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
  token: string,
  mode: 'steer' | 'followUp',
  context: Context,
  content?: string,
): Promise<FoldedChange> {
  const conversationId = conversationIdOf(execConversation);
  const previousToken = state.deps.db.pendingChange(input.taskId);
  const previousId = previousToken
    ? await state.deps.harness().commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, changeRequestId(input.taskId, previousToken));
        // 已经被用户从队列撤回（unanswered）的上一版不再当成待折叠或已执行过的前版。
        return record && record.status !== 'unanswered' ? record.id : undefined;
      }, ctx)
    : undefined;
  return foldChange({
    hasPrevious: previousId !== undefined,
    submit: () =>
      admitTaskMessage(state, conversation, input, mode, context, {
        requestId: changeRequestId(input.taskId, token),
        ...(content === undefined ? {} : { content }),
      }),
    abortPrevious: () =>
      previousId !== undefined
        ? state.deps.harness().abortSubmission(previousId, context, conversationId)
        : Promise.resolve('not_found' as const),
  });
}

export async function admitTaskMessage(state: WorkServiceState,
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
            to: state.deps.db.getTask(input.taskId)?.toBotId ?? '',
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

export function recordPendingChange(state: WorkServiceState, taskId: string, token: string): void {
  const board = state.deps.db.getTask(taskId);
  if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
  state.deps.db.setPendingChange(taskId, token);
  const next = state.deps.db.getTask(taskId);
  if (next) state.deps.events.publish({ type: 'task', data: next });
}
