import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationBusy, ConversationIdle } from '@earendil-works/pi-durable';
import type { Conversation } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import { resolveSettings } from '../domain/settings.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type SubagentRun, type ThinkingLevel } from '../domain/types.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { errorMessage } from './errors.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { listAcpAgentsStatus } from './acp-manager.js';
import { resolveAcpBotModelAndThinking } from './acp/protocol-options.js';
import type { ModelManager } from './models.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { effectiveThinkingLevel } from './thread-instructions.js';
import type { BotDb } from '../db.js';
import type { WorkDeps } from './work.js';
import { subagentSteerRequestId } from './work-ids.js';
import { markStarted } from './work-status.js';
import { configuredInt, tryAbortTask } from './work-reconcile.js';
import type { WorkTaskInput } from './work-task.js';
import { neutralizeIdentityPrefixes } from '../security/external-content.js';
import { buildUserChatEntry, buildUserModelText } from './user-message-format.js';
import { submissionStatusOf } from './work/shared.js';
import {
  ASSIGNMENT_SPAWN_REFUSAL,
  SUBAGENT_SPAWN_REFUSAL,
  SWARM_COORDINATOR_SPAWN_REFUSAL,
  SWARM_SPAWN_REFUSAL,
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from './session-kind.js';

const log = createLogger('work');
const ctx: Context = BACKGROUND_CONTEXT;

/** 续用一轮（`continueId`）的返回头：整句在 `prompts/events/spawn-result.md`，这里只留动态那半。 */
const SUBAGENT_IN_BACKGROUND = '它在后台跑，完成后会回到这个会话。';
/**
 * 插话的返回末尾（D149）。**不再**接在 `spawn_subagent` 的返回值上：T-f §2.5（D212）把「说一句然后停」从工具
 * 返回值里删了，那句话只留工具描述（§2.4 的 spawn 句）与 DM 的 system；插话不归 §2.5 管。
 */
const SUBAGENT_STOP = '现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。';

/** Callbacks back into `WorkService` for task creation (kept in `work.ts`) and dispatch failure settlement. */
export interface SubagentHandlers {
  createRuntimeTask(input: WorkTaskInput, parentConversationId: string): Promise<string>;
  failDispatch(workId: string, error: string): void;
}

/** The id a new subagent run gets: `sa` + time + random, the shape `spawn_subagent` has always returned (D131). */
function newSubagentRunId(): string {
  return `sa${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function subagentQuotaMessage(botId: string, running: number, limit: number): string {
  return `${botId} 已经有 ${running} 个分身在跑（并发上限 ${limit}）。等一个结束，或先取消一个。`;
}

/** 校验显式传入的 `thinkingLevel` 字符串；空串按省略处理。 */
function parseRequestedThinkingLevel(
  raw: string | undefined,
): { ok: true; value?: ThinkingLevel } | { ok: false; message: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: true };
  const normalized = trimmed.toLowerCase();
  if (!(THINKING_LEVELS as readonly string[]).includes(normalized)) {
    return {
      ok: false,
      message: `无效的思考等级「${trimmed}」：可选 ${THINKING_LEVELS.join(' / ')}。`,
    };
  }
  return { ok: true, value: normalized as ThinkingLevel };
}

/** 从已配置的模型目录里解析分身指定的 `model`（支持 `provider/modelId` 或唯一裸 id）。 */
function resolveConfiguredSubagentModel(
  models: ModelManager | undefined,
  raw: string,
): { ok: true; model: ModelRef } | { ok: false; message: string } {
  if (!models) {
    return { ok: false, message: `模型目录未就绪，无法指定模型「${raw}」。` };
  }
  const catalog = models.list();
  const exact = catalog.find((m) => `${m.provider}/${m.id}` === raw);
  if (exact) return { ok: true, model: { provider: exact.provider, modelId: exact.id } };

  const byId = catalog.filter((m) => m.id === raw);
  if (byId.length === 1) {
    return { ok: true, model: { provider: byId[0]!.provider, modelId: byId[0]!.id } };
  }
  if (byId.length > 1) {
    const candidates = byId.map((m) => `${m.provider}/${m.id}`).join('、');
    return { ok: false, message: `模型「${raw}」在多个提供商下都存在（${candidates}），请改用 provider/modelId 指定。` };
  }
  if (catalog.length === 0) {
    return { ok: false, message: `当前没有已配置的可用模型，无法指定「${raw}」。` };
  }
  const preview = catalog
    .slice(0, 6)
    .map((m) => `${m.provider}/${m.id}`)
    .join('、');
  const suffix = catalog.length > 6 ? ` 等共 ${catalog.length} 个` : '';
  return { ok: false, message: `模型「${raw}」不在已配置的模型目录里。可用模型：${preview}${suffix}。` };
}

/** 解析本轮分身记录到台账上的模型/思考等级，以及（若有覆写）传给执行会话的值。 */
export function resolveSubagentModelAndThinking(params: {
  models: ModelManager | undefined;
  bot: Parameters<typeof effectiveThinkingLevel>[0] & { acpAgentId?: string; acpModel?: string; acpThinkingLevel?: string };
  rawModel?: string;
  rawThinking?: string;
  inheritedModel?: ModelRef;
  inheritedThinking?: ThinkingLevel;
  customAcpPath?: string;
}):
  | {
      ok: true;
      model?: ModelRef;
      thinkingLevel?: ThinkingLevel;
      contextWindow?: number;
      sessionModel?: ModelRef;
      sessionThinkingLevel?: ThinkingLevel;
    }
  | { ok: false; message: string } {
  const { models, bot, rawModel, rawThinking, inheritedModel, inheritedThinking, customAcpPath } = params;
  if (bot.acpAgentId?.trim()) {
    if ((rawModel ?? '').trim() || (rawThinking ?? '').trim()) {
      return {
        ok: false,
        message:
          '外部 ACP 智能体的分身默认继承当前 Bot 的 ACP 模型与思考等级，暂不支持在 spawn_subagent 中覆写 model 或 thinkingLevel。',
      };
    }
    const agentId = bot.acpAgentId.trim();
    const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === agentId);
    const resolved = resolveAcpBotModelAndThinking(bot, acpStatus);
    return {
      ok: true,
      model: resolved.model,
      ...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
    };
  }
  const thinkingParsed = parseRequestedThinkingLevel(rawThinking);
  if (!thinkingParsed.ok) return thinkingParsed;

  const trimmedModel = (rawModel ?? '').trim();
  let explicitModel: ModelRef | undefined;
  if (trimmedModel) {
    const resolved = resolveConfiguredSubagentModel(models, trimmedModel);
    if (!resolved.ok) return resolved;
    explicitModel = resolved.model;
  }

  const effectiveModel = explicitModel ?? inheritedModel ?? bot.model ?? models?.defaultModelRef();
  const supported = models ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref) : () => [...THINKING_LEVELS];
  const clamp = models
    ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
    : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;

  const thinkingLevel = effectiveThinkingLevel(
    bot,
    effectiveModel,
    supported,
    clamp,
    thinkingParsed.value ?? inheritedThinking,
  );
  const rawContextWindow = effectiveModel ? models?.contextWindow(effectiveModel) : undefined;
  const contextWindow =
    typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
      ? Math.round(rawContextWindow)
      : undefined;
  return {
    ok: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    thinkingLevel,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(explicitModel ? { sessionModel: explicitModel } : {}),
    ...(thinkingParsed.value !== undefined || explicitModel ? { sessionThinkingLevel: thinkingLevel } : {}),
  };
}

/**
 * Write the row and create the harness task — the half a first round and a continuation share.
 *
 * A continuation reuses `reusedConversationId` instead of asking `createTaskWorkerConversation` for another session:
 * the round runs in the session the previous round left. Its task still hangs on the **parent** conversation with
 * `background: true`, next to the first round's task; the session's owner stays the (now terminal) first task.
 */
async function startSubagentRun(
  deps: Pick<WorkDeps, 'db' | 'events'>,
  handlers: SubagentHandlers,
  input: {
    conversationId: string;
    botId: string;
    runId: string;
    title: string;
    spec: string;
    timeoutMin: number;
    continueOf: string | null;
    round: number;
    reusedConversationId?: string | null;
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
    contextWindow?: number;
    sessionModel?: ModelRef;
    sessionThinkingLevel?: ThinkingLevel;
  },
): Promise<{ ok: boolean; message: string; runId?: string }> {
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
    ...(input.model ? { model: input.model } : {}),
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  deps.db.upsertSubagent(row);
  deps.events.publish({ type: 'subagent', data: row });

  const subagentInput: WorkTaskInput = {
    workId: input.runId,
    kind: 'subagent',
    title: input.title,
    spec: input.spec,
    botId: input.botId,
    parentConversationId: input.conversationId,
    timeoutMin: input.timeoutMin,
    ...(input.reusedConversationId ? { reusedConversationId: input.reusedConversationId } : {}),
    ...(input.sessionModel ? { model: input.sessionModel } : {}),
    ...(input.sessionThinkingLevel ? { thinkingLevel: input.sessionThinkingLevel } : {}),
  };
  try {
    const runtimeTaskId = await handlers.createRuntimeTask(subagentInput, input.conversationId);
    // 不写 `status`（`queued→running` 是 `open` 里 `apply` 的活），但 `runtime_task_id` 现在就得落：
    // `open` 抛错时行停在 `queued`，没有 harness id 就认不出该 abort 谁（与 `assignTask` 同一条）。
    log.info(`subagent ${input.runId}: runtime task ${runtimeTaskId}`);
    if (!markStarted(deps.db.db, input.runId, runtimeTaskId, Date.now())) {
      log.warn(`marking the runtime task ${runtimeTaskId} on ${input.runId} failed: the column was already set`);
    }
  } catch (error) {
    const msg = errorMessage(error);
    handlers.failDispatch(input.runId, msg);
    return { ok: false, message: `启动分身失败：${msg}` };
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
 * `interrupt` (the default) aborts the current turn and puts the text at the head of the queue; `steer` injects at
 * the next tool boundary; `followUp` queues behind the current turn. `foldChange` is deliberately not copied from
 * `message_task`: an interjection does not withdraw the previous one.
 */
export async function steerSubagentRun(input: {
  runId: string;
  conversationId?: string;
  conversation: Conversation;
  botId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
  source?: 'bot' | 'user';
  interruptQueueItem?: WorkDeps['interruptQueueItem'];
  acp?: {
    conversationId: string;
    bot: BotConfig;
    hasActiveRun: (conversationId: string) => boolean;
    deliver: NonNullable<WorkDeps['deliverAcpSubagentMessage']>;
  };
}): Promise<{ ok: boolean; message: string; runId?: string }> {
  // One token for both attempts: the busy one was never admitted, so the retry must not look like a second message.
  const requestId = subagentSteerRequestId(input.runId, randomUUID());
  const requestedMode: 'steer' | 'followUp' | 'interrupt' =
    input.mode === 'steer' || input.mode === 'followUp' || input.mode === 'interrupt' ? input.mode : 'interrupt';
  const idleRefusal = (): { ok: boolean; message: string } => ({
    ok: false,
    message:
      input.source === 'user'
        ? `分身 #${input.runId} 当前未在执行或已结束，这次没有追加。`
        : `分身 #${input.runId} 正在收尾或已结束，这次没有插进这轮；请稍等回执后再用 continueId 接着做。`,
  });
  const isUser = input.source === 'user';
  const modelContent = isUser ? buildUserModelText(input.text) : neutralizeIdentityPrefixes(input.text);
  const entry = isUser
    ? buildUserChatEntry(input.text)
    : {
        kind: 'app.bot-message' as const,
        data: {
          from: input.botId,
          to: input.botId,
          text: input.text,
          direction: 'request',
          taskId: input.runId,
          at: Date.now(),
        },
      };
  if (input.acp) {
    if (!input.acp.hasActiveRun(input.acp.conversationId)) {
      return idleRefusal();
    }
    const delivery = await input.acp.deliver({
      conversation: input.conversation,
      conversationId: input.acp.conversationId,
      bot: input.acp.bot,
      modelPrompt: modelContent,
      displayText: input.text,
      mode: requestedMode,
      fromBotId: input.botId,
      origin: isUser ? 'user' : 'bot',
      deferredEntry: { ...entry, requestId },
    });
    if (delivery === 'cancelled') {
      return {
        ok: false,
        runId: input.runId,
        message: isUser
          ? `分身 #${input.runId} 的当前回合已重置或中止，这次追加已取消。`
          : `分身 #${input.runId} 的当前回合已重置或中止，这次插话已取消。`,
      };
    }
    const steered = requestedMode === 'steer' && delivery === 'steered';
    const label = requestedMode === 'interrupt' ? 'interrupt' : steered ? 'steer' : 'followUp';
    const when =
      requestedMode === 'interrupt'
        ? '已打断它当前这一轮，立即处理。'
        : steered
          ? '已实时注入当前执行轮，无需打断重来。'
          : requestedMode === 'steer'
            ? '外部 ACP 智能体不支持回合中干预，已改为排队，会在这一轮结束后被处理。'
            : '它会在这一轮结束后被处理。';
    if (isUser) {
      return {
        ok: true,
        runId: input.runId,
        message: `已向分身 #${input.runId} 追加指示（${label}）。${when}`,
      };
    }
    return {
      ok: true,
      runId: input.runId,
      message: `已插话到分身 #${input.runId}（${label}）。${when}${SUBAGENT_STOP}`,
    };
  }
  const send = (whenBusy: 'steer' | 'followUp') =>
    input.conversation.submit(
      {
        type: 'input',
        // D233：进模型上下文的那份把伪造的身份前缀中和掉（用户插话走 <event kind="user_message"> 信封）；界面显示的 entry 原文不变。
        content: modelContent,
        whenBusy,
        whenIdle: 'reject',
        requestId,
        entry,
      },
      ctx,
    );
  let used: 'steer' | 'followUp' | 'interrupt' = requestedMode;
  let interrupted = false;
  let immediate = false;
  try {
    if (requestedMode === 'followUp') {
      await send('followUp');
    } else if (requestedMode === 'interrupt') {
      const submission = await send('followUp');
      const status = await submissionStatusOf(submission, ctx);
      if (status === 'queued') {
        const conversationId =
          input.conversationId ??
          (typeof (input.conversation as { id?: unknown }).id === 'number'
            ? String((input.conversation as { id: number }).id)
            : '');
        interrupted = input.interruptQueueItem
          ? await input.interruptQueueItem(conversationId, String(submission.id))
          : false;
        used = interrupted ? 'interrupt' : 'followUp';
      } else {
        immediate = true;
        used = 'interrupt';
      }
    } else {
      try {
        await send('steer');
      } catch (error) {
        if (!(error instanceof ConversationBusy)) throw error;
        used = 'followUp';
        await send('followUp');
      }
    }
  } catch (error) {
    if (error instanceof ConversationIdle) return idleRefusal();
    throw error;
  }
  const when =
    used === 'interrupt'
      ? interrupted
        ? '已打断它当前这一轮，立即处理。'
        : immediate
          ? '它当前空闲，已立即开始处理。'
          : '它会在这一轮结束后被处理。'
      : used === 'steer'
        ? '它会在当前工具轮结束后看到。'
        : '它会在这一轮结束后被处理。';
  const queued =
    used === 'followUp' && requestedMode === 'steer' ? '分身正忙，已改为排队，不会插进当前工具轮。' : '';
  if (input.source === 'user') {
    return {
      ok: true,
      runId: input.runId,
      message: `已向分身 #${input.runId} 追加指示（${used}）。${when}${queued}`,
    };
  }
  return {
    ok: true,
    runId: input.runId,
    message: `已插话到分身 #${input.runId}（${used}）。${when}${queued}${SUBAGENT_STOP}`,
  };
}

/**
 * Append a follow-up/steer instruction directly into a live subagent session from the console UI (HTTP path).
 *
 * Unlike `spawnSubagentRun(continueId)`, this does not require calling from the parent session's model turn,
 * and rejects queued/terminal runs rather than jumping ahead of the main spec or launching an orphan run.
 */
export async function messageSubagentRun(
  deps: Pick<WorkDeps, 'db' | 'harness' | 'threads' | 'refreshBeforeDispatch'> &
    Partial<Pick<WorkDeps, 'store' | 'hasActiveAcpRun' | 'deliverAcpSubagentMessage' | 'interruptQueueItem'>>,
  input: { runId: string; text: string; mode?: 'steer' | 'followUp' | 'interrupt' },
): Promise<{ ok: boolean; message: string; runId?: string }> {
  const run = deps.db.getSubagent(input.runId);
  if (!run) return { ok: false, message: `没有分身 ${input.runId}` };
  const text = input.text.trim();
  if (!text) return { ok: false, message: '内容不能为空' };
  if (run.status === 'queued') {
    return { ok: false, message: `分身 #${run.id} 还在排队等待启动，请等开始执行后再追加指示。` };
  }
  if (run.status !== 'running') {
    return { ok: false, message: `分身 #${run.id} 已结束（${run.status}），不可再追加指示。` };
  }
  if (parentWorkOrderIsTerminal(deps, run.parentConversationId)) {
    return { ok: false, message: '所属任务已经结束，不能再追加指示。' };
  }
  if (!run.subagentConversationId) {
    return { ok: false, message: `分身 #${run.id} 的会话还没建好，稍后再试。` };
  }
  const conversation = await deps.harness().conversation(conversationIdOf(run.subagentConversationId), ctx);
  if (!conversation) return { ok: false, message: '分身会话不存在' };
  await deps.threads.ensureAgentChange(run.subagentConversationId);
  await deps.refreshBeforeDispatch(run.subagentConversationId);

  // Re-check status after async setup so a subagent that finished/cancelled in the meantime does not receive a stray steer.
  const latest = deps.db.getSubagent(input.runId);
  if (!latest) return { ok: false, message: `没有分身 ${input.runId}` };
  if (latest.status === 'queued') {
    return { ok: false, message: `分身 #${latest.id} 还在排队等待启动，请等开始执行后再追加指示。` };
  }
  if (latest.status !== 'running') {
    return { ok: false, message: `分身 #${latest.id} 已结束（${latest.status}），不可再追加指示。` };
  }
  if (parentWorkOrderIsTerminal(deps, latest.parentConversationId)) {
    return { ok: false, message: '所属任务已经结束，不能再追加指示。' };
  }
  const bot = deps.store?.getBot(latest.botId);
  const acp =
    bot?.acpAgentId?.trim() && latest.subagentConversationId && deps.hasActiveAcpRun && deps.deliverAcpSubagentMessage
      ? {
          conversationId: latest.subagentConversationId,
          bot,
          hasActiveRun: deps.hasActiveAcpRun,
          deliver: deps.deliverAcpSubagentMessage,
        }
      : undefined;
  return steerSubagentRun({
    runId: latest.id,
    conversationId: latest.subagentConversationId ?? run.subagentConversationId ?? '',
    conversation,
    botId: latest.botId,
    text,
    mode: input.mode,
    source: 'user',
    ...(deps.interruptQueueItem ? { interruptQueueItem: deps.interruptQueueItem } : {}),
    ...(acp ? { acp } : {}),
  });
}

/**
 * Open a private subagent of the bot speaking in `conversationId` (D131), or — with `continueId` — continue one this
 * conversation already opened (D149).
 *
 * Allowed from a dm only (D260). Refused from a work-order session, a subagent session (`sa…`), and a cron
 * worker (`sched:`): the work-order or subagent must finish the work itself; a subagent must not fan out further;
 * a cron worker has no parent window to report to.
 * The count is separate from board tasks and uses the same `runtime.concurrency` number.
 *
 * `continueId` has two meanings, chosen by the tip's status and never by the caller (D149 §1): a **finished** run
 * starts another round in the same session (new row, `continue_of` / `round`, new harness task, takes a slot); a
 * **live** run is steered instead (no row, no task, no slot). Refusals are ordered and return before anything is
 * written: spec → caller session → the run exists → owned by this bot → opened by this conversation → parent work
 * order not terminal → tip of its chain → session still there.
 */
export async function spawnSubagentRun(
  deps: Pick<WorkDeps, 'db' | 'harness' | 'whoIs' | 'models' | 'events' | 'interruptQueueItem'> &
    Partial<Pick<WorkDeps, 'hasActiveAcpRun' | 'deliverAcpSubagentMessage'>>,
  handlers: SubagentHandlers,
  input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    model?: string;
    thinkingLevel?: string;
  },
): Promise<{ ok: boolean; message: string; runId?: string }> {
  const spec = input.spec.trim();
  if (!spec) return { ok: false, message: 'spec 不能为空：写清目标、已经做了什么、还剩什么、相关文件路径。' };
  const { bot, thread } = await deps.whoIs(input.conversationId);
  const taskId = thread?.taskId ?? '';
  if (isRoutineWorkerSession({ taskId })) {
    return {
      ok: false,
      message:
        '定时任务的执行会话里不能开分身。执行类的活在这一轮做完能做的；做不完的、要修的，写进 routine_complete 的 summary（notify: true）交给主对话。',
    };
  }
  if (isAssignmentSession({ taskId })) {
    return { ok: false, message: ASSIGNMENT_SPAWN_REFUSAL };
  }
  if (isSubagentSession({ taskId })) {
    return { ok: false, message: SUBAGENT_SPAWN_REFUSAL };
  }
  if (isSwarmMemberSession({ taskId })) {
    return { ok: false, message: SWARM_SPAWN_REFUSAL };
  }
  if (isSwarmCoordinatorSession({ taskId })) {
    return { ok: false, message: SWARM_COORDINATOR_SPAWN_REFUSAL };
  }

  const settings = resolveSettings(bot.id).values;
  const limit = configuredInt(settings, 'runtime.concurrency', 2, 1);
  const title = (input.title ?? '').trim() || spec.split('\n')[0]!.slice(0, 40);
  const done = (input.done ?? '').trim();
  const fullSpec = done ? `${spec}\n\n完成标准：${done}` : spec;
  const timeoutMin = configuredInt(settings, 'runtime.taskTimeoutMin', DEFAULTS.taskTimeoutMin, 1);
  const continueId = (input.continueId ?? '').trim();
  if (!continueId) {
    const resolved = resolveSubagentModelAndThinking({
      models: deps.models,
      bot,
      rawModel: input.model,
      rawThinking: input.thinkingLevel,
    });
    if (!resolved.ok) return resolved;
    const running = deps.db.countRunningSubagents(bot.id);
    if (running >= limit) return { ok: false, message: subagentQuotaMessage(bot.id, running, limit) };
    return startSubagentRun(deps, handlers, {
      conversationId: input.conversationId,
      botId: bot.id,
      runId: newSubagentRunId(),
      title,
      spec: fullSpec,
      timeoutMin,
      continueOf: null,
      round: 1,
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel,
      contextWindow: resolved.contextWindow,
      sessionModel: resolved.sessionModel,
      sessionThinkingLevel: resolved.sessionThinkingLevel,
    });
  }

  const prev = deps.db.getSubagent(continueId);
  if (!prev) {
    // A work-order id is the most likely wrong value: `assign_task` and `spawn_subagent` both hand ids back.
    const asTask = deps.db.getTask(continueId) ?? deps.db.listTasks({ taskConversationId: continueId, limit: 1 })[0];
    if (asTask) {
      return {
        ok: false,
        message: `没有分身 ${continueId}。这是任务，续用和插话请用 message_task，不要用 spawn_subagent。`,
      };
    }
    const byConversation = deps.db.subagentByConversation(continueId);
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
  if (parentWorkOrderIsTerminal(deps, input.conversationId)) {
    return { ok: false, message: '这个任务已经结束，不能再续用或插话分身。' };
  }
  // The chain is walked by id, one hop: a row is created with its predecessor, so the newest child is the tip.
  const child = deps.db.subagentContinuedBy(prev.id);
  if (child) {
    return { ok: false, message: `分身 #${prev.id} 不是最新一轮（最新是 #${child.id}）。请改用 #${child.id}。` };
  }
  if (prev.status === 'queued') {
    return { ok: false, message: `分身 #${prev.id} 还在排队等待启动，请等开始运行后再插话。` };
  }
  const live = prev.status === 'running';
  if (live && !prev.subagentConversationId) {
    return { ok: false, message: `分身 #${prev.id} 的会话还没建好，稍后再试。` };
  }
  const conversation = prev.subagentConversationId
    ? await deps.harness().conversation(conversationIdOf(prev.subagentConversationId), ctx)
    : undefined;
  if (!prev.subagentConversationId || !conversation) {
    // A continuation never creates a session to make up for a missing one — that would hide the loss.
    return { ok: false, message: `分身 #${prev.id} 的会话已经不在了，不能续用。` };
  }
  if (live) {
    if ((input.model ?? '').trim() || (input.thinkingLevel ?? '').trim()) {
      return {
        ok: false,
        message: `分身 #${prev.id} 正在运行中，插话不能更换 model 或 thinkingLevel；如需指定请省略这两个参数，或等本轮结束后继续。`,
      };
    }
    const acp =
      bot.acpAgentId?.trim() && prev.subagentConversationId && deps.hasActiveAcpRun && deps.deliverAcpSubagentMessage
        ? {
            conversationId: prev.subagentConversationId,
            bot,
            hasActiveRun: deps.hasActiveAcpRun,
            deliver: deps.deliverAcpSubagentMessage,
          }
        : undefined;
    return steerSubagentRun({
      runId: prev.id,
      conversationId: prev.subagentConversationId,
      conversation,
      botId: bot.id,
      text: fullSpec,
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      interruptQueueItem: deps.interruptQueueItem,
      ...(acp ? { acp } : {}),
    });
  }

  const resolved = resolveSubagentModelAndThinking({
    models: deps.models,
    bot,
    rawModel: input.model,
    rawThinking: input.thinkingLevel,
    inheritedModel: prev.model,
    inheritedThinking: prev.thinkingLevel,
  });
  if (!resolved.ok) return resolved;

  // A new round takes a slot; an interjection does not. So the quota is only consulted here (D149 §1).
  const running = deps.db.countRunningSubagents(bot.id);
  if (running >= limit) return { ok: false, message: subagentQuotaMessage(bot.id, running, limit) };
  return startSubagentRun(deps, handlers, {
    conversationId: input.conversationId,
    botId: bot.id,
    runId: newSubagentRunId(),
    title,
    spec: fullSpec,
    timeoutMin,
    continueOf: prev.id,
    round: prev.round + 1,
    reusedConversationId: prev.subagentConversationId,
    model: resolved.model,
    thinkingLevel: resolved.thinkingLevel,
    contextWindow: resolved.contextWindow,
    sessionModel: resolved.sessionModel,
    sessionThinkingLevel: resolved.sessionThinkingLevel,
  });
}

/** Abort a live subagent run (including its session for continuation rounds) and mark the row cancelled. */
export async function cancelSubagentRun(
  deps:
    | (Pick<WorkDeps, 'db' | 'harness'> &
        Partial<Pick<WorkDeps, 'events' | 'abortAcpConversation' | 'stopBackgroundJobsForConversation'>>),
  input: { runId: string; reason?: string; fromBotId?: string },
  onBackgroundJobsStopped?: (jobs: import('./work-stop-all.js').StopAllBackgroundJob[]) => void,
): Promise<{ ok: boolean; message: string }> {
  const run = deps.db.getSubagent(input.runId);
  if (!run) return { ok: false, message: `没有分身 ${input.runId}` };
  if (input.fromBotId && input.fromBotId !== run.botId) {
    return { ok: false, message: `分身 #${run.id} 不属于当前 Bot，不能取消。` };
  }
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'timeout') {
    return { ok: false, message: `分身 #${run.id} 已结束（${run.status}）。` };
  }
  const harness = deps.harness();
  if (run.runtimeTaskId) {
    await tryAbortTask(harness, run.runtimeTaskId, `subagent ${run.id}`);
  }
  if (run.subagentConversationId) {
    try {
      await deps.abortAcpConversation?.(run.subagentConversationId);
      const conversation = await harness.conversation(conversationIdOf(run.subagentConversationId), ctx);
      // Load-bearing for a continuation round (D149): its harness task does **not** own the session — the first
      // round's (now terminal) task does — so `abortTask` above stops nothing that runs inside it. Only this abort
      // does. Do not remove it when simplifying the cancel path.
      await conversation?.abort(ctx);
    } catch (error) {
      log.warn(`aborting the session of subagent ${run.id} failed`, error);
    }
  }
  const reason = (input.reason ?? '').trim();
  if (run.subagentConversationId) {
    const bgReason = reason ? `分身已取消：${reason}` : '分身已取消';
    const bgStopped = (await deps.stopBackgroundJobsForConversation?.(run.subagentConversationId, bgReason)) ?? [];
    if (bgStopped.length > 0) onBackgroundJobsStopped?.(bgStopped);
  }
  const fresh = deps.db.getSubagent(run.id) ?? run;
  const saved = deps.db.upsertSubagent({
    ...fresh,
    status: 'cancelled',
    progress: reason ? `已取消：${reason}` : '已取消（分身会话已中止）',
    updatedAt: Date.now(),
    completedAt: Date.now(),
  });
  deps.events?.publish({ type: 'subagent', data: saved });
  return { ok: true, message: `分身 #${run.id} 已中止。` };
}

/**
 * 确保分身运行行状态为 running 且 progress 为「执行中」（D243 / #365 / #370）。
 *
 * 路径：`app.work` 的 `run` 与 `drain` 相位入口。
 * - 只在 status 为 queued 或 progress 为空 /「排队中」时校正；
 * - 若 progress 已经由后续步骤写入了更具体的人话（如「第 2 轮」），保持原样不覆盖；
 * - 幂等：重复进入（重启恢复、drain 后再进 run）零写入；
 * - 若 status 仍停在 queued，拉回到 running；
 * - 写入走既有的 `db.upsertSubagent`，不写裸 SQL。
 */
export function ensureSubagentRunning(
  db: Pick<BotDb, 'getSubagent' | 'upsertSubagent'>,
  runId: string,
  runtimeTaskId?: string | number,
  subagentConversationId?: string,
): boolean {
  const row = db.getSubagent(runId);
  if (!row) return false;
  if (row.status !== 'queued' && row.status !== 'running') return false;
  const needsStatus = row.status !== 'running';
  const needsProgress = !row.progress || row.progress === '排队中';
  const needsCid = !row.subagentConversationId && Boolean(subagentConversationId);
  const needsTaskId = !row.runtimeTaskId && Boolean(runtimeTaskId);
  if (needsStatus || needsProgress || needsCid || needsTaskId) {
    db.upsertSubagent({
      ...row,
      status: 'running',
      progress: needsProgress ? '执行中' : row.progress,
      subagentConversationId: row.subagentConversationId || (subagentConversationId ?? null),
      runtimeTaskId: row.runtimeTaskId || (runtimeTaskId ? String(runtimeTaskId) : null),
      updatedAt: Date.now(),
    });
    return true;
  }
  return false;
}
