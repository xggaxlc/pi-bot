import { AgentDoc, type Conversation, type ConversationId, type Cursor, type EntryRecord, type TaskId, type Tx } from '@earendil-works/pi-durable';
import type { BoardTask, BotConfig, ModelRef, ThinkingLevel } from '../../domain/types.js';
import { AppThread, AppTodos } from '../../domain/docs.js';
import type { ThreadDoc } from '../../domain/docs.js';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import { countsAsUnread } from '../live-view.js';
import type { DmActivity } from '../events.js';
import type { QueuedInput } from '../conversation-queue.js';
import { threadIndexRows } from '../../db/thread-index.js';
import type { ThreadSummary } from '../threads.js';
import type { ThreadEntry, TodoItemView } from '../../contracts/thread.js';
import { applyTodoUpdate, normalizeTodoItems } from '../todos.js';
import type { TodoUpdateAction } from '../todos.js';
import { log, ctx } from './shared.js';
import type { ConversationServiceState } from './internal.js';
import { abortWithQueueRecovery, noteInterruptedHandoffs, requeueWithdrawn } from './queue-recovery.js';
import { liveState } from './transcript.js';

/** 未读徽标的扫描粒度与页数上限：新到旧翻页，凑够 `limit` 条「有效回复」就停（见 `dmActivities`）。 */
const UNREAD_SCAN_PAGE = 100;
const UNREAD_SCAN_PAGES = 2;
const FUTURE_TIMESTAMP_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/**
 * 提取条目活动时间戳：
 * 1. 优先用 `entry.ts`（`app.*` 条目由写手写入 `record.data.at`）；
 * 2. 原生模型回复 `pi.assistant` 不写 `data.at`，回退读取 `record.model[0].timestamp`（叠加有限正数 `durationMs`）。
 */
function entryActivityTimestamp(record: EntryRecord, entry: ThreadEntry): number {
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.round(entry.ts);
  }
  const maxAllowed = Date.now() + FUTURE_TIMESTAMP_TOLERANCE_MS;
  const rawTs = (record as { model?: ReadonlyArray<{ timestamp?: unknown }> }).model?.[0]?.timestamp;
  if (typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0 || rawTs > maxAllowed) {
    return 0;
  }
  const durationMs = entry.telemetry?.durationMs;
  if (
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    durationMs > 0 &&
    rawTs + durationMs <= maxAllowed
  ) {
    return Math.round(rawTs + durationMs);
  }
  return Math.round(rawTs);
}

export async function whoIs(state: ConversationServiceState, conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
  const thread = await state.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
  let botId = thread?.botId ?? '';
  if (!botId) {
    // P-b（D178）：索引那一条改走主键点查，不再为了一个 botId 快照整份索引。
    const indexed = await state.deps.threads.thread(conversationId);
    botId = indexed?.botId ?? '';
    if (!botId) {
      // Fallback: resolve the conversation through the board, then private subagents, then cron runs. Three
      // indexed lookups instead of reading a page of each table and scanning it in JS (D136).
      const task = state.deps.db.taskByConversation(conversationId);
      if (task?.toBotId) {
        botId = task.toBotId;
      } else {
        const subagent = state.deps.db.subagentByConversation(conversationId);
        if (subagent?.botId) {
          botId = subagent.botId;
        } else {
          const matchingRun = state.deps.db.scheduledRunByWorkerConversation(conversationId);
          if (matchingRun?.botId) botId = matchingRun.botId;
        }
      }
    }
  }
  const bot = state.deps.store.getBot(botId);
  if (!bot) throw new Error(`会话 ${conversationId} 不属于任何已知 Bot`);
  return { bot, thread };
}

export async function initThread(state: ConversationServiceState, tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
  await state.deps.threads.applyThread(tx, conversationId, init);
}

export async function ensureDmThread(state: ConversationServiceState, botId: string): Promise<Conversation> {
  return state.deps.threads.ensureDmThread(botId);
}

/**
 * The conversation a task runs in (P1, D53): owned by the harness task, created through `applyThread` so the doc,
 * the index, the agent config and the memory snapshot arrive together.
 *
 * Two safeguards, both about the owner edge being the one thing that cannot be repaired later:
 * - the harness task must exist before the conversation is created (an owner that does not exist makes a
 *   conversation nothing can abort, wait on or find again);
 * - a replay finds the existing child by `ownerTaskId` instead of creating a second one — `open` may rerun after a
 *   crash at any point.
 */
export async function createTaskWorkerConversation(state: ConversationServiceState, input: {
  botId: string;
  boardTaskId: string;
  title: string;
  depth: number;
  runtimeTaskId: TaskId;
  /** Open a new conversation even though this task already owns one (`fresh: true`, D54). */
  fresh?: boolean;
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
}): Promise<{ conversationId: string; created: boolean }> {
  if (!(await state.deps.harness().getTask(input.runtimeTaskId, ctx))) {
    throw new Error(`任务 ${String(input.runtimeTaskId)} 不存在：执行会话的 owner 必须是 harness 任务 id`);
  }
  const bot = state.deps.store.requireBot(input.botId);

  // A replay after a crash must find the child it already created; a deliberate `fresh` round must not.
  const existing = input.fresh
    ? undefined
    : await state.deps.harness().commit(
        async (tx) => (await tx.scanConversations({ ownerTaskId: input.runtimeTaskId }, 1)).items[0]?.id,
        ctx,
      );
  if (existing !== undefined) return { conversationId: conversationKey(existing), created: false };

  let written: ThreadSummary | undefined;
  const conversation = await state.deps.harness().createConversation(
    {
      ownership: { kind: 'task', taskId: input.runtimeTaskId },
      init: async (tx, id) => {
        written = await state.deps.threads.applyThread(tx, id, {
          botId: bot.id,
          kind: 'task',
          title: input.title,
          // The board id, not the harness id: this is what the prompt renders as 「任务 #x」.
          taskId: input.boardTaskId,
          depth: input.depth,
          model: input.model,
          modelName: input.modelName,
          thinkingLevel: input.thinkingLevel,
        });
      },
    },
    ctx,
  );
  // 文档提交成功之后才写表（P-b）：两步之间崩溃，下一次启动的 `reconcileThreadIndex()` 用文档补回。
  if (written) state.deps.threads.recordThread(written);
  return { conversationId: conversationKey(conversation.id), created: true };
}

/**
 * Threads the UI lists: **dms only**. A task's worker conversation (P1) stays in the index — the task detail reads
 * it and `botIdOf()` resolves through it — but it must never appear as a window in the sidebar (D53).
 */
export async function listThreads(state: ConversationServiceState, botId?: string) {
  // P-b（D178）：`WHERE kind = 'dm'` 在 SQL 里（不是快照后 JS 过滤）：不带 `botId` 时也只返回 DM，那 310 条
  // task 线程不会再一次被推进响应。
  return threadIndexRows(state.deps.db.db, botId ? { kind: 'dm', botId } : { kind: 'dm' });
}

/**
 * The one thread behind `GET /api/threads/:id`. Primary-key point query instead of "list every thread, then find":
 * the route used to `listThreads()` the whole index just to name one window.
 *
 * **dms only**, because that is exactly what the route got before (`listThreads()` filters `kind === 'dm'`): a task's
 * worker conversation must stay out of the sidebar (D53), and the field has always been `undefined` for it.
 */
export async function thread(state: ConversationServiceState, conversationId: string) {
  const row = await state.deps.threads.thread(conversationId);
  return row?.kind === 'dm' ? row : undefined;
}

/**
 * Entry seqs a sidebar unread badge needs, per bot: the newest `limit` entries a reader would actually see as a
 * Bot reply, newest first. The watermark lives in the browser (localStorage), so this stays a pure read.
 *
 * Only `countsAsUnread()` qualifies — an assistant turn with real text, a cross-bot message, a scheduled-task
 * report. User messages, tool calls/results, thinking-only turns, task cards and reset/compaction dividers are
 * skipped: counting raw entries made one tool-heavy answer look like thirty unread messages.
 *
 * The scan runs newest-first and keeps paging past the tool noise (up to `UNREAD_SCAN_PAGES`) until it has
 * `limit` replies. A single answer can leave dozens of thinking/tool entries in its wake, so a fixed
 * "newest N entries" window would count almost nothing.
 */
export async function dmActivities(state: ConversationServiceState, limit = 30): Promise<DmActivity[]> {
  const threads = (await listThreads(state, )).filter((thread) => !thread.archived);
  return await Promise.all(threads.map((thread) => dmActivity(state, thread.conversationId, thread.botId, limit)));
}

/**
 * One bot's unread row (R-07 / D198): the same row `/api/unread` returns, and the row an `activity` event
 * carries, so a client can drop it into its own map and recompute exactly like a poll would have.
 *
 * `botId` comes from the caller — the event path already knows it, so this never enumerates the whole index.
 */
export async function dmActivity(state: ConversationServiceState, conversationId: string, botId: string, limit = 30): Promise<DmActivity> {
  const activity: DmActivity = { botId, conversationId, latestSeq: 0, recentSeqs: [] };
  try {
    const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return activity;
    const seqs: number[] = [];
    let latestAt = 0;
    let cursor: Cursor | undefined;
    for (let page = 0; page < UNREAD_SCAN_PAGES && seqs.length < limit; page += 1) {
      const chunk = await conversation.entries({ order: 'descending' }, UNREAD_SCAN_PAGE, cursor, ctx);
      for (const record of chunk.items) {
        const entry = state.deps.live.toThreadEntry(record);
        if (entry && latestAt === 0 && (entry.role === 'user' || countsAsUnread(entry))) {
          const ts = entryActivityTimestamp(record, entry);
          if (ts > 0) latestAt = ts;
        }
        if (!countsAsUnread(entry)) continue;
        seqs.push(Number(record.id));
        if (seqs.length >= limit) break;
      }
      cursor = chunk.next;
      if (!cursor) break;
    }
    activity.recentSeqs = seqs;
    activity.latestSeq = seqs[0] ?? 0;
    if (latestAt > 0) activity.latestAt = latestAt;
  } catch (error) {
    // One unreadable conversation must not take the whole sidebar down: the others still get badges.
    log.warn(`reading recent entries of ${conversationId} for unread badges failed`, error);
  }
  return activity;
}

export async function archiveThread(state: ConversationServiceState, conversationId: string, archived: boolean): Promise<void> {
  await state.deps.threads.markArchived(conversationId, archived);
}

/**
 * Start a new context. The memory snapshot is refreshed in the same step, because a reset is one
 * of the moments where the prompt changes anyway — so refreshing costs no cache hit.
 */
export async function resetThread(state: ConversationServiceState, conversationId: string, handoff?: string): Promise<void> {
  const botId = state.deps.threads.botIdOf(conversationId);
  const bot = botId ? state.deps.store.getBot(botId) : undefined;
  if (bot?.acpAgentId) {
    await state.acpDirect.resetSession(conversationId, bot);
    state.deps.live.clearConversationUsage(conversationId);
  }
  // M-e: while the transcript still exists, distil what this dm is worth keeping (enqueued, not awaited).
  await state.deps.enqueueDmDistill(conversationId, 'reset');
  await state.deps.threads.refreshMemory(conversationId);
  const cid = conversationIdOf(conversationId);
  const conversation = await state.deps.harness().conversation(cid, ctx);
  if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
  // 正跑着开新话题必须先停、再清：否则排队的 reset 要等这一轮结束才落，这一轮的 tool_search
  // 返回后 endToolRound 会先 addTools 把延迟工具写回、再应用 reset，清掉的 add 会被写回来。
  // abort 路径不走 addTools（只补 aborted 结果并 endRun），停掉后会话立刻空闲，reset 本身也能立刻落上。
  // 压缩不走这里：同一任务的压缩场景由 tool-search 扩展在压缩落地后的第一次请求前清（只清压缩开始前已载入的，见 deferred-tool-clear），这里只管新话题。
  // 只在 live.running 时停——空闲时走 abort 的恢复路径还会 releaseApprovals / 标 handoff，新话题不该碰。
  // ACP 的 resetSession 自己已经会 abort，这里不重复套一层。
  // 被 abort 撤下来的排队消息先攥在手里，等 reset 落上、add 清完再放回（见下面 commit 之后）：
  // 它们进的就是新话题，和原来 reset 写在前、排队用户消息落在新话题一致；先放回会把会话重新跑
  // 起来，reset 又变回排队，刚才那个洞就还在。
  let interrupted: BoardTask[] = [];
  let withdrawn: QueuedInput[] = [];
  if (!bot?.acpAgentId && (await liveState(state, conversationId)).running) {
    ({ interrupted, withdrawn } = await abortWithQueueRecovery(state, conversation, conversationId));
  }
  await conversation.reset(handoff?.trim() ? handoff : undefined, ctx);
  // 新话题开始时清空上一话题残留的待办清单，并让 commit observer 实时通知前端隐藏面板。
  await state.deps.harness().commit(async (tx) => {
    const doc = await tx.doc(AppTodos, cid);
    if (Array.isArray(doc.items) && doc.items.length > 0) {
      doc.items = [];
    }
    // 新话题同时清掉上一话题里 tool_search 载入的延迟工具：它们只写在 modelTools.add 里，
    // 常驻工具不在这份名单里、本来就会随新话题继续提供。同一任务内的压缩不走这里，
    // 由 tool-search 扩展在压缩落地后的第一次请求前清掉压缩开始前已载入的名字。
    const agent = await tx.doc(AgentDoc, cid);
    const modelTools = agent.modelTools;
    if (modelTools && !Array.isArray(modelTools) && Array.isArray(modelTools.add) && modelTools.add.length > 0) {
      agent.modelTools = modelTools.remove?.length ? { remove: [...modelTools.remove], add: [] } : { add: [] };
    }
  }, ctx);
  // reset 已落上、add 已清完，这时才把撤下来的排队消息放回去（顺序见上面停这一轮的注释）。
  if (withdrawn.length > 0 || interrupted.length > 0) {
    await requeueWithdrawn(state, conversation, withdrawn, ctx);
    await noteInterruptedHandoffs(state, conversation, interrupted, ctx);
  }
  state.deps.onConversationReset?.(conversationId);
}

/**
 * 供前端待办面板直接切换、删除或清空当前会话待办。
 */
export async function updateTodos(
  state: ConversationServiceState,
  conversationId: string,
  input: { action: TodoUpdateAction; id?: string },
): Promise<{ ok: true; todos: TodoItemView[] } | { ok: false; status: 404 | 400; code: string; message: string }> {
  const cid = conversationIdOf(conversationId);
  const conversation = await state.deps.harness().conversation(cid, ctx);
  if (!conversation) {
    return { ok: false, status: 404, code: 'conversation_not_found', message: `会话不存在: ${conversationId}` };
  }
  const result = await state.deps.harness().commit(async (tx) => {
    const doc = await tx.doc(AppTodos, cid);
    const current = normalizeTodoItems(doc.items);
    const res = applyTodoUpdate(current, { action: input.action, id: input.id });
    if (res.ok === false) return res;
    if (res.changed) {
      doc.items = res.items;
    }
    return res;
  }, ctx);

  if (result.ok === false) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_todo_update',
      message: result.error.replace(/^Error:\s*/, ''),
    };
  }

  return { ok: true, todos: result.items as TodoItemView[] };
}
