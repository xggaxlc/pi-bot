import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context, JsonValue } from '@earendil-works/chord';
import { InboxDoc } from '@earendil-works/pi-durable';
import type {
  Conversation,
  ConversationId,
  ConversationView,
  Cursor,
  EntryRecord,
  Harness,
  SubmissionId,
  TaskId,
  Tx,
} from '@earendil-works/pi-durable';
import { ATTACHMENT_GUIDE_TEXT, ATTACHMENT_NOTE_MARK, displayMessage, modelContent, storeAttachments } from '../attachments.js';
import type { IncomingFile, UserContent } from '../attachments.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BoardTask, BotConfig } from '../domain/types.js';
import { executionConversationId } from '../domain/types.js';
import { formatPromptClock } from '../domain/cron.js';
import { resolveInstanceTimezone } from '../domain/settings.js';
import { createLogger, runWithLogContext } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { AppThread } from './docs.js';
import type { ThreadDoc } from './docs.js';
import { isUnknownConversation } from './delete-cascade.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { countsAsUnread, QUEUED_FILE_LINE } from './live-view.js';
import type { createLiveView } from './live-view.js';
import type { LiveStateView, ThreadAttachment, ThreadEntry, ThreadListener } from './live-view.js';
import type { DmActivity } from './events.js';
import type { ModelManager } from './models.js';
import { NoModelConfiguredError } from './models.js';
import { threadIndexRows } from './thread-index.js';
import { TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
import type { HistoryPage, ThreadQuery, TopicsResult } from './thread-query.js';
import type { ThreadService, ThreadSummary } from './threads.js';
import { isHandoffRequest } from './work-ids.js';

const log = createLogger('conversation');
const ctx: Context = BACKGROUND_CONTEXT;

/** 未读徽标的扫描粒度与页数上限：新到旧翻页，凑够 `limit` 条「有效回复」就停（见 `dmActivities`）。 */
const UNREAD_SCAN_PAGE = 100;
const UNREAD_SCAN_PAGES = 2;

/**
 * One input waiting in a conversation's queue, snapshotted before an abort so it can be put back afterwards
 * (D118). `requestId` is what tells a hand-off (closed by the abort) from a message (replayed).
 */
export interface QueuedInput {
  id: string;
  mode: 'steer' | 'followUp';
  content: UserContent;
  entry?: { kind: string; data?: unknown };
  requestId?: string;
}

/**
 * `conversation-service.ts` 的依赖（C1-i 第二刀）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` 由 `start()` 装上，所以这两个走取值函数（与 `WorkService` /
 * `UploadsService` 同一种写法）。剩下四个函数字段是**还没搬**（或按规格留在 `Platform`）的协作者：
 *
 * - `enqueueDmDistill`：记忆蒸馏那半边（`Platform` 的 `resetThread` 本来只是它的一个调用方）；
 * - `releaseApprovals`：审批（规格 §5 明确留在 `Platform`），`abort` 时要把等审批的提示拒掉；
 * - `queuedHandoffs` / `markInterruptedHandoffs`：协作那半边（第三刀），`abort` 前后要认出「只是排队中的派发」；
 * - `subscriptions`：订阅表**仍归 `Platform`**（`stop()` 关停时按原顺序扫一遍，`test/subscribe.test.ts` 也直接摸它），
 *   本服务只负责往里写。
 */
export interface ConversationServiceDeps {
  db: BotDb;
  store: DomainStore;
  models: ModelManager;
  harness: () => Harness;
  threads: ThreadService;
  live: ReturnType<typeof createLiveView>;
  threadQuery: ThreadQuery;
  subscriptions: Map<string, { listeners: Set<ThreadListener>; seen: Set<string>; stop: () => void }>;
  enqueueDmDistill: (conversationId: string, reason: 'compact' | 'reset') => Promise<void>;
  releaseApprovals: (conversationId: string) => void;
  queuedHandoffs: (conversationId: string) => Promise<Array<{ row: BoardTask; submissionId: number }>>;
  markInterruptedHandoffs: (pending: Array<{ row: BoardTask; submissionId: number }>) => Promise<BoardTask[]>;
  /**
   * R-07（D198）：一条**算未读**的 entry 落到了这个会话上。平台据此推 `activity`，前端就不用轮询
   * `/api/unread`。只在追加时叫，回填/续读历史不会（`subscribe` 的 seed 段不经过这里）。
   */
  onUnreadAppended: (conversationId: string) => void;
}

/** 会话侧的一切：归属、建会话、发消息、队列、transcript 与订阅（C1-i 第二刀，纯搬移）。 */
export class ConversationService {
  constructor(private readonly deps: ConversationServiceDeps) {}

  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    const thread = await this.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
    let botId = thread?.botId ?? '';
    if (!botId) {
      // P-b（D178）：索引那一条改走主键点查，不再为了一个 botId 快照整份索引。
      const indexed = await this.deps.threads.thread(conversationId);
      botId = indexed?.botId ?? '';
      if (!botId) {
        // Fallback: resolve the conversation through the board, then private subagents, then cron runs. Three
        // indexed lookups instead of reading a page of each table and scanning it in JS (D136).
        const task = this.deps.db.taskByConversation(conversationId);
        if (task?.toBotId) {
          botId = task.toBotId;
        } else {
          const subagent = this.deps.db.subagentByConversation(conversationId);
          if (subagent?.botId) {
            botId = subagent.botId;
          } else {
            const matchingRun = this.deps.db.scheduledRunByWorkerConversation(conversationId);
            if (matchingRun?.botId) botId = matchingRun.botId;
          }
        }
      }
    }
    const bot = this.deps.store.getBot(botId);
    if (!bot) throw new Error(`会话 ${conversationId} 不属于任何已知 Bot`);
    return { bot, thread };
  }

  async initThread(tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
    await this.deps.threads.applyThread(tx, conversationId, init);
  }

  async ensureDmThread(botId: string): Promise<Conversation> {
    return this.deps.threads.ensureDmThread(botId);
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
  async createTaskWorkerConversation(input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    /** Open a new conversation even though this task already owns one (`fresh: true`, D54). */
    fresh?: boolean;
  }): Promise<{ conversationId: string; created: boolean }> {
    if (!(await this.deps.harness().getTask(input.runtimeTaskId, ctx))) {
      throw new Error(`任务 ${String(input.runtimeTaskId)} 不存在：worker 会话的 owner 必须是 harness 任务 id`);
    }
    const bot = this.deps.store.requireBot(input.botId);

    // A replay after a crash must find the child it already created; a deliberate `fresh` round must not.
    const existing = input.fresh
      ? undefined
      : await this.deps.harness().commit(
          async (tx) => (await tx.scanConversations({ ownerTaskId: input.runtimeTaskId }, 1)).items[0]?.id,
          ctx,
        );
    if (existing !== undefined) return { conversationId: conversationKey(existing), created: false };

    let written: ThreadSummary | undefined;
    const conversation = await this.deps.harness().createConversation(
      {
        ownership: { kind: 'task', taskId: input.runtimeTaskId },
        init: async (tx, id) => {
          written = await this.deps.threads.applyThread(tx, id, {
            botId: bot.id,
            kind: 'task',
            title: input.title,
            // The board id, not the harness id: this is what the prompt renders as 「任务 #x」.
            taskId: input.boardTaskId,
            depth: input.depth,
          });
        },
      },
      ctx,
    );
    // 文档提交成功之后才写表（P-b）：两步之间崩溃，下一次启动的 `reconcileThreadIndex()` 用文档补回。
    if (written) this.deps.threads.recordThread(written);
    return { conversationId: conversationKey(conversation.id), created: true };
  }

  /**
   * Threads the UI lists: **dms only**. A task's worker conversation (P1) stays in the index — the task detail reads
   * it and `botIdOf()` resolves through it — but it must never appear as a window in the sidebar (D53).
   */
  async listThreads(botId?: string) {
    // P-b（D178）：`WHERE kind = 'dm'` 在 SQL 里（不是快照后 JS 过滤）：不带 `botId` 时也只返回 DM，那 310 条
    // task 线程不会再一次被推进响应。
    return threadIndexRows(this.deps.db.db, botId ? { kind: 'dm', botId } : { kind: 'dm' });
  }

  /**
   * The one thread behind `GET /api/threads/:id`. Primary-key point query instead of "list every thread, then find":
   * the route used to `listThreads()` the whole index just to name one window.
   *
   * **dms only**, because that is exactly what the route got before (`listThreads()` filters `kind === 'dm'`): a task's
   * worker conversation must stay out of the sidebar (D53), and the field has always been `undefined` for it.
   */
  async thread(conversationId: string) {
    const row = await this.deps.threads.thread(conversationId);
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
  async dmActivities(limit = 30): Promise<DmActivity[]> {
    const threads = (await this.listThreads()).filter((thread) => !thread.archived);
    return await Promise.all(threads.map((thread) => this.dmActivity(thread.conversationId, thread.botId, limit)));
  }

  /**
   * One bot's unread row (R-07 / D198): the same row `/api/unread` returns, and the row an `activity` event
   * carries, so a client can drop it into its own map and recompute exactly like a poll would have.
   *
   * `botId` comes from the caller — the event path already knows it, so this never enumerates the whole index.
   */
  async dmActivity(conversationId: string, botId: string, limit = 30): Promise<DmActivity> {
    const activity: DmActivity = { botId, conversationId, latestSeq: 0, recentSeqs: [] };
    try {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return activity;
      const seqs: number[] = [];
      let cursor: Cursor | undefined;
      for (let page = 0; page < UNREAD_SCAN_PAGES && seqs.length < limit; page += 1) {
        const chunk = await conversation.entries({ order: 'descending' }, UNREAD_SCAN_PAGE, cursor, ctx);
        for (const record of chunk.items) {
          if (!countsAsUnread(this.deps.live.toThreadEntry(record))) continue;
          seqs.push(Number(record.id));
          if (seqs.length >= limit) break;
        }
        cursor = chunk.next;
        if (!cursor) break;
      }
      activity.recentSeqs = seqs;
      activity.latestSeq = seqs[0] ?? 0;
    } catch (error) {
      // One unreadable conversation must not take the whole sidebar down: the others still get badges.
      log.warn(`reading recent entries of ${conversationId} for unread badges failed`, error);
    }
    return activity;
  }

  async archiveThread(conversationId: string, archived: boolean): Promise<void> {
    await this.deps.threads.markArchived(conversationId, archived);
  }

  /**
   * Start a new context. The memory snapshot is refreshed in the same step, because a reset is one
   * of the moments where the prompt changes anyway (design §4.1) — so refreshing costs no cache hit.
   */
  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    // M-e: while the transcript still exists, distil what this dm is worth keeping (enqueued, not awaited).
    await this.deps.enqueueDmDistill(conversationId, 'reset');
    await this.deps.threads.refreshMemory(conversationId);
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
    await conversation.reset(handoff?.trim() ? handoff : undefined, ctx);
  }

  // ---------------------------------------------------------------- inputs
  /** Submit user input and return immediately; the answer arrives through events. */
  async sendUserMessage(input: {
    botId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    threadId?: string;
    files?: IncomingFile[];
  }): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    // R-15（D205）：这次发送写出的每一行日志都带 `botId`；会话要到下面才解析出来，所以先开一层只带 botId 的
    // 作用域，拿到 conversationId 之后再套一层（内层与外层**合并**）。`threadId` 由调用方给时外层就已经两个都有。
    return await runWithLogContext({ botId: input.botId, conversationId: input.threadId }, async () => {
      // Refuse **before** creating a DM or submitting anything (G-14, D152): a data directory with no provider
      // configured used to accept the message and fail later inside the run with an English provider error, which
      // is neither actionable nor visible at send time. `bot.model` still wins, so a bot pinned to a catalog id with
      // no `models.json` keeps working exactly as before.
      const bot = this.deps.store.getBot(input.botId);
      if (bot && !bot.model && !this.deps.models.defaultModelRef()) throw new NoModelConfiguredError();
      const conversation = input.threadId
        ? await this.deps.harness().conversation(conversationIdOf(input.threadId), ctx)
        : await this.deps.threads.ensureDmThread(input.botId);
      if (!conversation) throw new Error(`会话不存在: ${input.threadId}`);
      const conversationId = conversationKey(conversation.id);
      return await runWithLogContext({ conversationId }, async () => {
        this.subscribe(conversationId);
        // A dm handed out by `ensureDmThread` already synced; a thread opened by id did not.
        if (input.threadId) await this.deps.threads.ensureAgentChange(conversationId);
        // No memory refresh here on purpose (D47). The snapshot is what the provider's prompt cache keys on, so
        // re-freezing it on every user message threw that cache away for nothing: a memory the bot just wrote is
        // already visible to it in the tool result. Re-freezing happens at the moments the prompt changes anyway
        // (reset, compaction, a settings/persona change, the user editing memory) and before a dispatch (D37).

        // Interrupt stops the current run, then sends this text as a normal follow-up. Abort also
        // drops anything still queued, so those items are put back behind the new message.
        // A tool waiting on approval never goes idle, so those prompts are declined as abort starts.
        const prepared = await this.prepareUserInput(input.botId, input.text, input.files ?? []);

        if (input.mode === 'interrupt') {
          // Stop the run and recover whatever the abort dropped (D118). The new text goes first, the recovered
          // items behind it, in their original order.
          const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId);
          const submission = await conversation.submit(
            {
              type: 'input',
              content: prepared.content,
              whenBusy: 'followUp',
              entry: { kind: 'app.chat', data: prepared.entry },
            },
            ctx,
          );
          await this.requeueWithdrawn(conversation, withdrawn, ctx);
          await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
          return { conversationId, submissionId: String(submission.id), interruptedTasks: interrupted.length };
        }

        const submission = await conversation.submit(
          {
            type: 'input',
            content: prepared.content,
            whenBusy: input.mode ?? 'followUp',
            entry: { kind: 'app.chat', data: prepared.entry },
          },
          ctx,
        );
        return { conversationId, submissionId: String(submission.id), interruptedTasks: 0 };
      });
    });
  }

  /** The queued inputs abort is about to drop, including image parts a text-only copy would lose. */
  private async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const watch = await conversation.watch(ctx);
    let items: Array<{ id?: number; mode?: string; content?: UserContent; entry?: { kind: string; data?: unknown } }>;
    try {
      const inbox = watch.value.docs['pi.inbox'] as { items?: typeof items } | undefined;
      items = inbox?.items ?? [];
    } finally {
      await watch.stop();
    }
    // The request id lives on the submission, not on the inbox item (an inbox item is `{ id, mode, content,
    // entry }`), so one inspection maps every queued item. Only the caller decides what it means.
    const inspection = await this.deps.harness().inspect(ctx);
    const requestIdOf = new Map(inspection.submissions.map((submission) => [String(submission.id), submission.requestId]));
    return items
      .filter((item) => item && item.content !== undefined && item.id !== undefined)
      .map((item) => ({
        id: String(item.id),
        mode: item.mode === 'steer' ? 'steer' as const : 'followUp' as const,
        content: item.content as UserContent,
        entry: item.entry,
        requestId: requestIdOf.get(String(item.id)),
      }));
  }

  /**
   * Which of the snapshotted items the abort actually dropped: `unanswered` with reason `aborted`.
   *
   * Ground truth per item instead of a `live.running` guess, so nothing is replayed twice: an item still `queued`
   * was never withdrawn and must stay where it is.
   */
  private async withdrawnQueuedItems<T extends { id: string }>(items: T[]): Promise<T[]> {
    const dropped: T[] = [];
    for (const item of items) {
      // `Harness.submission(id)` hands back an awaitable handle (`Tx` has no by-id read; it only has the
      // request-key lookup). A conversation's inbox is short, so one call per item is fine.
      const handle = await this.deps.harness().submission(Number(item.id) as SubmissionId, ctx);
      const record = await handle?.status(ctx);
      if (record?.type === 'input' && record.status === 'unanswered' && record.reason === 'aborted') dropped.push(item);
    }
    return dropped;
  }

  private async prepareUserInput(botId: string, text: string, files: IncomingFile[]): Promise<{ content: UserContent; entry: JsonValue }> {
    const saved = await storeAttachments(botId, files);
    // 当前时间放在**这条 user 消息的开头**，不进 system 前缀：写进历史后这一段就不再变，缓存只多一条消息；
    // 放进 system 则每分钟都换一次前缀，整段缓存全部失效。
    const modelText = text.startsWith('[来自系统真实用户本人]')
      ? text
      : `${renderPrompt('events/user-prefix', { message: formatPromptClock(Date.now(), resolveInstanceTimezone()) })}\n${text}`;
    const built = modelContent(modelText, saved);
    const attachments: ThreadAttachment[] = saved.map((file) => ({
      name: file.name,
      kind: file.kind,
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(file.storedName)}`,
    }));
    // `at` is the transcript's own clock: storage keeps no timestamp, so the writer has to record one.
    const entry: { [key: string]: JsonValue } = { author: 'user', text: displayMessage(text, saved), at: Date.now() };
    if (attachments.length > 0) {
      entry.attachments = attachments.map((file) => ({ name: file.name, kind: file.kind, url: file.url }));
    }
    return { content: built.content, entry };
  }

  /**
   * Stop the conversation and put back everything the abort dropped that still has to arrive (D118).
   *
   * `Conversation.abort()` withdraws **every** queued input, not just the running round, so an abort that only
   * calls it silently eats queued messages — a finished task's reply, a `message_task` instruction, a
   * `send_message`, the user's own text. Both abort entry points (`sendUserMessage` interrupt mode and the stop
   * button's `abortThread`) go through here, and each replays the result with `requeueWithdrawn`. A queued
   * hand-off is the one exception: it is closed by `markInterruptedHandoffs` (D42), never replayed as text.
   *
   * Nothing is dropped when the conversation is idle: a stop button pressed on an idle dm must not withdraw
   * whatever the queue happens to hold.
   *
   * @returns `withdrawn` in queue order, so the caller decides what goes back first (the interrupting text does).
   */
  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    const live = await this.liveState(conversationId);
    // Snapshot whatever is queued; which items were actually dropped is read back after the abort, per item.
    const queued = options.queued ?? (await this.snapshotQueuedInputs(conversationId));
    // Which hand-offs are only *queued* has to be recorded before the abort: afterwards a withdrawn queued
    // hand-off and an aborted in-flight one both read `unanswered` / `aborted`.
    const pendingHandoffs = await this.deps.queuedHandoffs(conversationId);
    const stopping = live.running ? conversation.abort(ctx) : Promise.resolve();
    // A tool waiting on approval never goes idle, so those prompts are declined as the abort starts.
    if (live.running) this.deps.releaseApprovals(conversationId);
    await stopping;
    const interrupted = await this.deps.markInterruptedHandoffs(pendingHandoffs);
    return { interrupted, withdrawn: await this.withdrawnQueuedItems(queued) };
  }

  /**
   * Put withdrawn queued inputs back in the order given, keeping images, mode and the entry that carries their
   * author/text. Hand-offs are skipped by design: their board row already says "撤回，任务未执行" (D42).
   *
   * `progress` (停全部) counts how many user messages made it back and whether one of them failed halfway: the
   * withdrawn list only exists in memory, so the caller has to be told rather than left guessing (§4). Without it
   * the behaviour is unchanged — an error propagates, as it always did.
   */
  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    for (const item of items) {
      if (isHandoffRequest(item.requestId)) continue;
      if (isEmptyContent(item.content)) continue;
      await conversation.submit(
        {
          type: 'input',
          content: item.content,
          whenBusy: item.mode,
          entry: {
            kind: item.entry?.kind ?? 'app.chat',
            data: (item.entry?.data ?? { author: 'user' }) as JsonValue,
          },
        },
        context,
      );
      if (progress && (item.entry?.kind ?? 'app.chat') === 'app.chat') progress.requeuedUserMessages += 1;
    }
  }

  /**
   * Whether `conversationId` is this bot's **dm** — the only entry point 「全部停止」 accepts (C1-c). A pure read:
   * `ensureDmThread` would create an empty dm just to answer "no", and nothing is written before validation.
   */
  async isBotDm(botId: string, conversationId: string): Promise<boolean> {
    if (!conversationId) return false;
    const threads = await this.listThreads(botId);
    return threads.some((thread) => thread.conversationId === conversationId);
  }

  /** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
  async queuedUserMessageCount(conversationId: string): Promise<number> {
    const queued = await this.snapshotQueuedInputs(conversationId);
    return queued.filter((item) => (item.entry?.kind ?? 'app.chat') === 'app.chat').length;
  }

  /** A display-only `app.note` — the same shape `noteInterruptedHandoffs` uses: visible in the chat, never an input. */
  async writeSystemNote(conversation: Conversation, text: string): Promise<void> {
    await conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
  }

  async abortThread(conversationId: string): Promise<void> {
    // R-15（D205）：停这一轮写出的日志带会话；`botId` 由线程缓存顺手带上（没有就不写空串）。
    return await runWithLogContext({ conversationId, botId: this.deps.threads.botIdOf(conversationId) }, async () => {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return;
      // The stop button stops the current round only. Queued hand-offs are closed (D42) and every other queued
      // message is put back — a stop must not swallow a reply the user is waiting for (D118).
      const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId);
      await this.requeueWithdrawn(conversation, withdrawn, ctx);
      await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
    });
  }

  /**
   * Say in the conversation itself that an abort dropped queued hand-offs — visible where the user is looking,
   * and to the model on its next turn. An interrupt must never remove work silently.
   */
  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    if (interrupted.length === 0) return;
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.note',
          data: {
            text: `用户打断：${interrupted.length} 个排队中的派发已被撤回，任务未执行（需要的话请重新派发）：${interrupted
              .map((task) => `#${task.id}「${task.title}」`)
              .join('、')}`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      context,
    );
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((i: any) => String(i.id) === String(submissionId));
        if (item && 'mode' in item) {
          item.mode = 'steer';
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }

  /**
   * Interrupt the current in-flight run and move this queued item to be executed immediately,
   * keeping all other queued inputs in their original order behind it.
   */
  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) return false;

    const queued = await this.snapshotQueuedInputs(conversationId);
    const target = queued.find((item) => String(item.id) === String(submissionId));
    if (!target) return false;

    // Same abort + recovery as every other stop path (D118): the queue snapshot above is reused so the target
    // is found in the same id space that gets withdrawn.
    const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId, { queued });

    const targetWithdrawn = withdrawn.find((item) => String(item.id) === String(submissionId));
    if (!targetWithdrawn) {
      // Target was not withdrawn (e.g. already placed or completed): put the others back where they were.
      await this.requeueWithdrawn(conversation, withdrawn, ctx);
      await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
      return false;
    }

    // Submit target item first so it executes immediately as a followUp
    await conversation.submit(
      {
        type: 'input',
        content: targetWithdrawn.content,
        whenBusy: 'followUp',
        entry: {
          kind: targetWithdrawn.entry?.kind ?? 'app.chat',
          data: (targetWithdrawn.entry?.data ?? { author: 'user' }) as JsonValue,
        },
      },
      ctx,
    );

    // Replay remaining withdrawn items behind the target
    await this.requeueWithdrawn(
      conversation,
      withdrawn.filter((item) => String(item.id) !== String(submissionId)),
      ctx,
    );

    await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
    return true;
  }

  /** Rewrite a queued input that has not been placed yet. Placed entries stay immutable. */
  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean> {
    const next = text.trim();
    if (!next) return false;
    const cid = conversationIdOf(conversationId);
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((entry: { id: unknown }) => String(entry.id) === String(submissionId));
        if (!item || !('content' in item)) return false;

        const shouldKeep = (name: string, storedName: string, url?: string): boolean => {
          if (options?.removeImageNames && options.removeImageNames.includes(name)) {
            return false;
          }
          if (options?.removeImageUrls) {
            const match = options.removeImageUrls.some(
              (u) =>
                (url && u === url) ||
                (storedName && (u.includes(encodeURIComponent(storedName)) || u.includes(storedName))),
            );
            if (match) return false;
          }
          if (options?.keepImageUrls) {
            const match = options.keepImageUrls.some(
              (u) =>
                (url && u === url) ||
                (storedName && (u.includes(encodeURIComponent(storedName)) || u.includes(storedName))),
            );
            if (!match) return false;
          }
          return true;
        };

        const data = (item.entry?.data ?? undefined) as
          | { text?: string; attachments?: ThreadAttachment[] }
          | undefined;

        if (Array.isArray(item.content)) {
          let current = '';
          for (const part of item.content) {
            if (part?.type === 'text' && typeof part.text === 'string') {
              current = part.text;
              break;
            }
          }
          const imageParts = item.content.filter(
            (part: any) => part?.type === 'image',
          ) as Array<{ type: 'image'; data: string; mimeType: string }>;

          const at = current.indexOf(ATTACHMENT_NOTE_MARK);
          if (at >= 0) {
            const noteSection = current.slice(at);
            const lines = noteSection.split('\n');
            const keptLines: string[] = [];
            const keptImageParts: Array<{ type: 'image'; data: string; mimeType: string }> = [];
            const remainingFiles: Array<{ name: string; kind: 'image' | 'text' | 'file' }> = [];
            let imgIdx = 0;

            for (const line of lines) {
              const match = QUEUED_FILE_LINE.exec(line.trim());
              if (!match) continue;
              const kind = match[1];
              const name = (match[2] ?? '').trim();
              const filePath = (match[5] ?? '').trim();
              const storedName = path.basename(filePath);

              if (kind === '图片') {
                const imgPart = imageParts[imgIdx++];
                if (shouldKeep(name, storedName)) {
                  keptLines.push(line);
                  if (imgPart) keptImageParts.push(imgPart);
                  remainingFiles.push({ name, kind: 'image' });
                }
              } else {
                keptLines.push(line);
                remainingFiles.push({ name, kind: 'file' });
              }
            }

            if (remainingFiles.length > 0) {
              const display = displayMessage(next, remainingFiles);
              const rewritten = `${display}${ATTACHMENT_NOTE_MARK}${ATTACHMENT_GUIDE_TEXT}\n${keptLines.join('\n')}`;
              item.content = keptImageParts.length > 0 ? [{ type: 'text', text: rewritten }, ...keptImageParts] : rewritten;
              if (data && typeof data === 'object') {
                data.text = display;
                if (data.attachments) {
                  data.attachments = data.attachments.filter((att) => {
                    if (att.kind !== 'image') return true;
                    const stored = path.basename(att.url);
                    return shouldKeep(att.name, stored, att.url);
                  });
                  if (data.attachments.length === 0) delete data.attachments;
                }
              }
            } else {
              item.content = next;
              if (data && typeof data === 'object') {
                data.text = next;
                if (data.attachments) delete data.attachments;
              }
            }
          } else {
            let imgIdx = 0;
            const keptImageParts: Array<{ type: 'image'; data: string; mimeType: string }> = [];
            for (const imgPart of imageParts) {
              const att = data?.attachments?.[imgIdx++];
              const name = att?.name ?? '';
              const stored = att?.url ? path.basename(att.url) : '';
              if (shouldKeep(name, stored, att?.url)) {
                keptImageParts.push(imgPart);
              }
            }
            item.content = keptImageParts.length > 0 ? [{ type: 'text', text: next }, ...keptImageParts] : next;
            if (data && typeof data === 'object') {
              data.text = next;
              if (data.attachments) {
                data.attachments = data.attachments.filter((att) => {
                  if (att.kind !== 'image') return true;
                  const stored = path.basename(att.url);
                  return shouldKeep(att.name, stored, att.url);
                });
                if (data.attachments.length === 0) delete data.attachments;
              }
            }
          }
        } else if (typeof item.content === 'string') {
          item.content = keepAttachmentNote(item.content, next);
          if (data && typeof data === 'object') data.text = next;
        } else {
          return false;
        }
        return true;
      }, ctx)) ?? false
    );
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await this.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const idx = inbox.items.findIndex((i: any) => String(i.id) === String(submissionId));
        if (idx >= 0) {
          inbox.items.splice(idx, 1);
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }

  // ------------------------------------------------------------- transcript
  /**
   * The active context only. A reset or a compaction moves the head, so earlier entries stay in
   * storage and in the recall index, but they are not this topic anymore.
   */
  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return this.deps.threadQuery.transcript(conversationId, limit);
  }

  /**
   * The **current topic's** messages, for the chat window.
   *
   * Reads the raw history (`entries()`), not `context()`: `context()` is the segment the *model* sees, so a
   * compaction would make everything before it disappear from the screen. Compaction is not a topic boundary
   * — the user still wants to read what they and the bot said (D39); only `pi.reset` starts a new topic, so
   * the window begins at the last reset entry and includes it (it renders as the divider).
   *
   * `truncated` says the topic is longer than `limit`: the newest `limit` entries are returned and the caller
   * must tell the user that the older ones are not shown (never truncate silently). This limit does not
   * contradict D25's "no scrolling across topics": topics are still separate, only long ones are windowed.
   */
  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean }> {
    return this.deps.threadQuery.transcriptWindow(conversationId, limit);
  }

  /**
   * The current topic of the conversation a work order or a private subagent actually ran in (D131).
   *
   * A dedicated session has no reset, so the topic is the whole session. A historical row whose
   * `taskConversationId` was backfilled from the dm shows that dm's current topic. Subagent ids are
   * resolved the same way when they are not board rows.
   */
  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    const board = this.deps.db.getTask(boardTaskId);
    if (board) {
      const target = executionConversationId(board) || conversationId;
      return this.transcript(target, limit);
    }
    const run = this.deps.db.getSubagent(boardTaskId);
    if (run?.subagentConversationId) return this.transcript(run.subagentConversationId, limit);
    return this.transcript(conversationId, limit);
  }

  /**
   * One page of the **raw** history, for the topic read-back view (PRD §14.6 M5). `transcript()` reads
   * `context()`, so a reset or a compaction moves the head and hides everything before it; this reads
   * `conversation.entries()`, which walks the whole committed history, so the entries a reset hid are
   * still reachable.
   *
   * It is a display-only view: what it returns has no bearing on what the model sees, and nothing here
   * writes. Changed visibility here never changes the active context.
   *
   * Scanning: no cursor and no `around` reads backwards from the newest entry (first page); a cursor
   * continues in the direction it was issued for (`order` rides in the cursor); `around` scans forward
   * from that entry, so the page starts at it — the reader lands on the first entry of a topic and reads
   * on, instead of being shown the tail of the topic before it.
   */
  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return this.deps.threadQuery.historyPage(conversationId, options);
  }

  /**
   * Split the raw history into topics at `pi.reset` boundaries (PRD §14.6 / §14.5 M5, D25/D27).
   *
   * Raw history, not `context()`: a reset is exactly what ends a topic, so the view that lists topics has
   * to see what the context no longer does. Read-only; nothing here changes what the model sees.
   *
   * Rules (D27):
   * - a reset entry **starts** the segment it opens — it is that segment's first entry, never the tail of
   *   the previous one;
   * - a segment holding nothing but resets is merged into the newer one it directly precedes, so
   *   consecutive resets do not produce empty topics;
   * - the segment before the first reset is returned too (`index` 1);
   * - the scan reads **newest first** and stops at `TOPIC_MAX_RECORDS`: what falls off is the oldest
   *   history, never the tail the user is looking at, so `isCurrent` stays correct when `truncated`.
   */
  async topics(conversationId: string, maxRecords = TOPIC_MAX_RECORDS): Promise<TopicsResult> {
    return this.deps.threadQuery.topics(conversationId, maxRecords);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) {
      return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
    }
    // R-17 段 2（D204）：被「连同对话一起删」清掉的会话，本进程缓存里可能还有记录（见
    // `isUnknownConversation`），`watch` 会抛 `Unknown conversation` —— 那是「没有这条会话」，给空状态；
    // 别的错误照旧抛。
    try {
      const watch = await conversation.watch(ctx);
      const state = this.liveFrom(watch.value);
      await watch.stop();
      return state;
    } catch (error) {
      if (!isUnknownConversation(error)) throw error;
      return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
    }
  }

  /** Detach from a conversation's view, stopping its watch and clearing subscriptions. */
  unsubscribe(conversationId: string): void {
    const existing = this.deps.subscriptions.get(conversationId);
    if (existing) {
      existing.stop();
    }
  }

  /** Attach to a conversation's view: entry appends, live state, and the recall index. */
  subscribe(conversationId: string, listener?: ThreadListener): () => void {
    const existing = this.deps.subscriptions.get(conversationId);
    if (existing) {
      if (listener) existing.listeners.add(listener);
      return () => {
        existing.listeners.delete(listener!);
      };
    }

    const listeners = new Set<ThreadListener>();
    if (listener) listeners.add(listener);
    const seen = new Set<string>();
    let stopped = false;
    let watchHandle: { stop: () => Promise<unknown> } | undefined;

    const subscription = {
      listeners,
      seen,
      stop: () => {
        stopped = true;
        void watchHandle?.stop();
        this.deps.subscriptions.delete(conversationId);
      },
    };
    this.deps.subscriptions.set(conversationId, subscription);

    // Opening a subscription awaits storage; a rejection here used to be an unhandled rejection (which ends
    // the process on Node >= 15) and left the entry in `subscriptions` with no watch, so every later
    // `subscribe()` for that conversation returned a zombie. Fail loudly, clean up, and let the next call retry.
    void (async () => {
      try {
        const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
        if (!conversation) {
          if (this.deps.subscriptions.get(conversationId) === subscription) this.deps.subscriptions.delete(conversationId);
          return;
        }
        // Seed the seen set and the index with what is already there.
        const page = await conversation.entries({ order: 'descending' }, 200, undefined, ctx);
        for (const record of page.items) {
          seen.add(String(record.id));
          this.indexEntry(conversationId, record);
        }
        const watch = await conversation.watch(ctx, { min: 50, max: 200 });
        watchHandle = watch;
        if (stopped) {
          void watch.stop();
          return;
        }
        const fresh = this.liveFrom(watch.value);
        for (const target of listeners) target.onLive(fresh);

        watch.start(async (call) => {
          if (call.kind !== 'value') return;
          // A throwing listener or index write must not escape as an unhandled rejection of the watch callback.
          try {
            const appended: ThreadEntry[] = [];
            for (const record of call.value.entries) {
              const id = String(record.id);
              if (seen.has(id)) continue;
              seen.add(id);
              this.indexEntry(conversationId, record);
              const entry = this.deps.live.toThreadEntry(record);
              if (entry) appended.push(entry);
            }
            if (appended.length > 0) {
              for (const target of listeners) target.onEntries(appended);
              // R-07（D198）：侧栏未读只跟「算未读」的那几条有关。哪只会话有侧栏行由平台判断（dm 才有）。
              if (appended.some((entry) => countsAsUnread(entry))) this.deps.onUnreadAppended(conversationId);
            }
            const live = this.liveFrom(call.value);
            for (const target of listeners) target.onLive(live);
          } catch (error) {
            log.warn(`thread subscription callback failed for ${conversationId}`, error);
          }
        });
      } catch (error) {
        log.warn(`thread subscription failed for ${conversationId}`, error);
        // Only drop the entry this attempt created: a later `subscribe()` may already have replaced it.
        if (this.deps.subscriptions.get(conversationId) === subscription) this.deps.subscriptions.delete(conversationId);
        try {
          await watchHandle?.stop();
        } catch (stopError) {
          log.warn('stopping a failed subscription failed', stopError);
        }
        watchHandle = undefined;
      }
    })();

    return () => {
      listeners.delete(listener!);
      if (listeners.size === 0) subscription.stop();
    };
  }

  private liveFrom(view: ConversationView): LiveStateView {
    return this.deps.live.liveFrom(view);
  }

  private indexEntry(conversationId: string, record: EntryRecord): void {
    this.deps.live.indexEntry(conversationId, record);
  }
}

function isEmptyContent(content: UserContent): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  return content.length === 0;
}

/** The bubble shows the short text. The path note after the mark stays for the model. */
function keepAttachmentNote(current: string, next: string): string {
  const at = current.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return next;
  return `${next}${current.slice(at)}`;
}
