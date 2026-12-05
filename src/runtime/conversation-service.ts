import fs from 'node:fs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type {
  Conversation,
  ConversationId,
  ConversationView,
  Cursor,
  EntryRecord,
  Harness,
  LiveState,
  TaskId,
  Tx,
} from '@earendil-works/pi-durable';
import {
  AttachmentError,
  MAX_ATTACHMENTS,
  commitStagedUploads,
  displayMessage,
  modelContent,
  resolveExistingAttachments,
  storeAttachments,
} from '../media/inbound-attachments.js';
import type { ExistingAttachmentRef, IncomingFile, SavedAttachment, UserContent } from '../media/inbound-attachments.js';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import {
  THINKING_LEVELS,
  type BoardTask,
  type BotConfig,
  type ModelRef,
  type ThinkingLevel,
} from '../domain/types.js';
import { executionConversationId } from '../domain/types.js';
import { buildUserModelText } from './user-message-format.js';
import { expandAcpSlashCommandWithMeta } from '../domain/acp-config.js';
import { expandSkillCommandWithMeta, parseSkillCommand } from '../domain/skills.js';
import { skillIndexCache } from '../domain/skills-cache.js';
import { createLogger, runWithLogContext } from '../log.js';
import type { MemoryStore } from '../memory/store.js';
import {
  AcpDirectChatRunner,
  type AcpSavedAttachment,
  type AcpSystemInput,
  type AcpWorkerTurnInput,
  type AcpWorkerTurnOutcome,
} from './acp-direct-chat.js';
import type { PluginServices } from './services.js';
import { replyContext } from './message-reply.js';
import { pendingQueueEditView, readQueueEditDraft } from './queue-edit-draft.js';
import { visibleAttachments } from '../media/uploads-gc.js';
import { ConversationQueue } from './conversation-queue.js';
import type { QueueImageFilterOptions, QueuedInput, WithdrawPredicate } from './conversation-queue.js';
import { AppThread, AppTodos } from '../domain/docs.js';
import type { ThreadDoc, TodosDoc } from '../domain/docs.js';
import { isUnknownConversation } from './delete-cascade.js';
import { conversationIdOf, conversationKey, entryIdOf } from '../domain/conversation-id.js';
import { countsAsUnread, lastEntryUsage, parkedOnSleepingTool, promptTokensOf } from './live-view.js';
import type { createLiveView } from './live-view.js';
import type { IndexEntryOutcome, LiveStateView, ThreadAttachment, ThreadEntry, ThreadListener } from './live-view.js';
import type { DmActivity } from './events.js';
import type { ModelManager } from './models.js';
import { NoModelConfiguredError } from './models.js';
import { threadIndexRows } from '../db/thread-index.js';
import { TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
import type { HistoryPage, ThreadQuery, TopicsPageResult, TopicsResult, TranscriptPage } from './thread-query.js';
import type { ThreadService, ThreadSummary } from './threads.js';
import type {
  BeginEditQueueItemResult,
  MessageReply,
  PendingQueueEditView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  TodoItemView,
} from '../contracts/thread.js';
import { applyTodoUpdate, normalizeTodoItems, type TodoUpdateAction } from './todos.js';

export type { QueuedInput };

export class InvalidMessageReplyError extends Error {
  constructor() {
    super('只能回复当前会话中已完成的 Bot 消息');
  }
}

/**
 * `threadId` 属于另一只 Bot：会话是 Bot 作用域的，拿 B 的会话给 A 发消息等于让它在那里跑一段（并借用那里的工具身份）。
 * 路由把这一条映射成 400。
 */
export class ThreadBotMismatchError extends Error {
  constructor() {
    super('这个会话不属于该 Bot，不能在这里发消息');
  }
}

const log = createLogger('conversation');
const ctx: Context = BACKGROUND_CONTEXT;

/** 未读徽标的扫描粒度与页数上限：新到旧翻页，凑够 `limit` 条「有效回复」就停（见 `dmActivities`）。 */
const UNREAD_SCAN_PAGE = 100;
const UNREAD_SCAN_PAGES = 2;
/** One boot-seed page: the first seed reads the newest page, later seeds page up from the watermark. */
const SEED_PAGE_SIZE = 200;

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
export interface ThreadSubscription {
  listeners: Set<ThreadListener>;
  seen: Set<string>;
  pinned: boolean;
  onTodosChanged?: (todosDoc: TodosDoc | undefined) => void;
  onCommitEntry?: (record: EntryRecord) => void;
  stop: () => void;
}

export interface ConversationServiceDeps {
  db: BotDb;
  store: DomainStore;
  models: ModelManager;
  memory?: MemoryStore;
  services?: () => PluginServices | undefined;
  harness: () => Harness;
  threads: ThreadService;
  live: ReturnType<typeof createLiveView>;
  threadQuery: ThreadQuery;
  subscriptions: Map<string, ThreadSubscription>;
  enqueueDmDistill: (conversationId: string, reason: 'compact' | 'reset') => Promise<void>;
  releaseApprovals: (conversationId: string) => void;
  queuedHandoffs: (conversationId: string) => Promise<Array<{ row: BoardTask; submissionId: number }>>;
  markInterruptedHandoffs: (pending: Array<{ row: BoardTask; submissionId: number }>) => Promise<BoardTask[]>;
  /** 停止 → 恢复被撤回的排队回执（D258）：由 `ReceiptOutbox.recoverWithdrawn` 接管。 */
  recoverWithdrawnReceipt?: (requestId: string) => Promise<'handled' | 'not_receipt'>;
  /** 撤回意图（#512-1）：abort 之前先把「这条排队回执即将被撤回」写进账本。 */
  markWithdrawnReceipt?: (requestId: string) => void;
  /** abort 之后把没成真的意图撤掉。 */
  clearWithdrawnReceipt?: (requestId: string) => void;
  /**
   * R-07（D198）：一条**算未读**的 entry 落到了这个会话上。平台据此推 `activity`，前端就不用轮询
   * `/api/unread`。只在追加时叫，回填/续读历史不会（`subscribe` 的 seed 段不经过这里）。
   */
  onUnreadAppended: (conversationId: string) => void;
  /** 会话 `live.running` 发生切换或订阅关闭时通知平台，用于实时同步非当前活跃 Bot 的运行状态。 */
  onLiveRunningChange?: (conversationId: string, botId: string | undefined, running: boolean, waitingForUser?: boolean) => void;
  /** Called after `pi.reset` to clear per-conversation extension reminders & conversation-scoped state. */
  onConversationReset?: (conversationId: string) => void;
  /** Called when an entry commit carries prompt token usage for a conversation. */
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
  /** Called when `pi.agent` changes for a conversation (e.g. fallback model or reconfigure). */
  onConversationAgentConfig?: (
    conversationId: string,
    config: { model?: ModelRef; thinkingLevel?: ThinkingLevel },
  ) => void;
}

/** 会话侧的一切：归属、建会话、发消息、队列、transcript 与订阅（C1-i 第二刀，纯搬移）。 */
export { buildUserModelText };

export class ConversationService {
  private commitObserverDetach: (() => void) | undefined;
  private readonly observedRunning = new Map<string, 'running' | 'waiting'>();

  /**
   * P-b: Global persistent commit observer attached once at boot (detached on stop).
   * Drives recall indexing, unread activity notifications, `bot_status` (`pi.live.run`),
   * and subscribed `app.todos` / cold-start entry delivery without pinning per-thread `watch()` handles.
   */
  startCommitObserver(): void {
    if (this.commitObserverDetach) return;
    try {
      const handle = this.deps.harness().observeCommits({
        advance: (publication) => {
          // Pass 1: learn `app.thread.botId` before handling `pi.live` or `entry` in the same commit
          // (`CommitPublication.changes` has unspecified order). Every handler is guarded because an
          // uncaught throw inside `observeCommits.advance` detaches the global observer permanently.
          for (const change of publication.changes) {
            try {
              if (
                change.type === 'document' &&
                change.kind === 'change' &&
                change.record?.kind === 'app.thread' &&
                change.conversationId !== undefined
              ) {
                const botId = (change.value as { botId?: unknown }).botId;
                if (typeof botId === 'string' && botId) {
                  this.deps.live.rememberBot(conversationKey(change.conversationId), botId);
                }
              }
            } catch (error) {
              log.warn('commit observer thread pass failed', error);
            }
          }

          // Pass 2: process `app.todos`, `pi.live`, and appended entries across all conversations.
          for (const change of publication.changes) {
            try {
              if (change.type === 'document' && change.conversationId !== undefined) {
                const cid = conversationKey(change.conversationId);
                if (change.record?.kind === 'app.todos') {
                  const sub = this.deps.subscriptions.get(cid);
                  if (sub?.onTodosChanged) {
                    const todosDoc = change.kind === 'change' ? (change.value as unknown as TodosDoc) : undefined;
                    sub.onTodosChanged(todosDoc);
                  }
                } else if (change.record?.kind === 'pi.live') {
                  const liveVal = change.kind === 'change' ? (change.value as LiveState | undefined) : undefined;
                  const run = liveVal?.run;
                  const botId = this.deps.live.peekBotId(cid);
                  const prev = this.observedRunning.get(cid);
                  if (run) {
                    const waitingOnTool = parkedOnSleepingTool(liveVal);
                    const next = run.afterRun || waitingOnTool ? 'waiting' : 'running';
                    if (botId && prev !== next) {
                      this.observedRunning.set(cid, next);
                      this.deps.onLiveRunningChange?.(cid, botId, true, next === 'waiting');
                    }
                  } else if (prev) {
                    this.observedRunning.delete(cid);
                    this.deps.onLiveRunningChange?.(cid, botId, false);
                  }
                } else if (change.record?.kind === 'pi.agent' && change.kind === 'change') {
                  const agentVal = change.value as { model?: unknown; thinkingLevel?: unknown } | undefined;
                  const rawModel = agentVal?.model as { provider?: unknown; modelId?: unknown } | undefined;
                  const model: ModelRef | undefined =
                    rawModel &&
                    typeof rawModel === 'object' &&
                    typeof rawModel.provider === 'string' &&
                    rawModel.provider &&
                    typeof rawModel.modelId === 'string' &&
                    rawModel.modelId
                      ? { provider: rawModel.provider, modelId: rawModel.modelId }
                      : undefined;
                  const rawThinking = agentVal?.thinkingLevel;
                  const thinkingLevel: ThinkingLevel | undefined =
                    typeof rawThinking === 'string' && (THINKING_LEVELS as readonly string[]).includes(rawThinking)
                      ? (rawThinking as ThinkingLevel)
                      : undefined;
                  if (model || thinkingLevel) {
                    this.deps.onConversationAgentConfig?.(cid, { model, thinkingLevel });
                  }
                }
                continue;
              }
              if (change.type === 'entry') {
                const record = change.value;
                const cid = conversationKey(record.conversationId);
                this.indexEntry(cid, record);
                const tokens = promptTokensOf(lastEntryUsage([record]));
                if (tokens > 0) {
                  this.deps.onConversationContextTokens?.(cid, tokens);
                }
                const entry = this.deps.live.toThreadEntry(record);
                if (entry && countsAsUnread(entry)) {
                  this.deps.onUnreadAppended(cid);
                }
                const sub = this.deps.subscriptions.get(cid);
                if (sub?.onCommitEntry) {
                  sub.onCommitEntry(record);
                }
              }
            } catch (error) {
              log.warn('commit observer change failed', error);
            }
          }
        },
        end: () => {
          this.commitObserverDetach = undefined;
          this.observedRunning.clear();
        },
      });
      this.commitObserverDetach = handle.detach;
    } catch (error) {
      log.warn('failed to observe commits', error);
    }
  }

  stopCommitObserver(): void {
    this.commitObserverDetach?.();
    this.commitObserverDetach = undefined;
    this.observedRunning.clear();
  }

  /**
   * One-shot recall index seeding for a single conversation (used at boot by `reindexThreads()`).
   * Reads only entries newer than the persisted `recallSeedHead` watermark (or the newest page on first seed)
   * without opening a persistent `conversation.watch()` handle.
   */
  async seedThreadIndex(
    conversationId: string,
    memoryDb: {
      indexedEntries(conversationId: string): ReadonlySet<string>;
      recallSeedHead(conversationId: string): number | undefined;
      setRecallSeedHead(conversationId: string, entryId: number): void;
    },
  ): Promise<'scanned' | 'skipped'> {
    try {
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return 'skipped';
      const seedHead = memoryDb.recallSeedHead(conversationId);
      // First seed: the newest page is what recall should start with, older history is out of scope on purpose.
      // After that: page **ascending** from the watermark. A descending page only ever sees the newest entries
      // above the head, so a backlog larger than one page would advance the head over entries that were never
      // even looked at — the P3 hole (`queued === 0` on the newest page used to skip everything older in between).
      const page =
        seedHead !== undefined
          ? await conversation.entries(
              { order: 'ascending', minEntryId: entryIdOf(String(seedHead + 1)) },
              SEED_PAGE_SIZE,
              undefined,
              ctx,
            )
          : await conversation.entries({ order: 'descending' }, SEED_PAGE_SIZE, undefined, ctx);
      if (page.items.length === 0) {
        if (seedHead === undefined) memoryDb.setRecallSeedHead(conversationId, 0);
        return seedHead !== undefined ? 'skipped' : 'scanned';
      }
      const alreadyIndexed = memoryDb.indexedEntries(conversationId);
      let queued = 0;
      let newestId = Number.NEGATIVE_INFINITY;
      for (const record of page.items) {
        const id = Number(record.id);
        if (Number.isSafeInteger(id) && id > newestId) newestId = id;
        if (alreadyIndexed.has(String(record.id))) continue;
        if (this.indexEntry(conversationId, record) === 'queued') queued += 1;
      }
      // Advance the watermark only when every indexable entry up to the newest one in this page is already
      // persisted in `chunks`, so a crash before `memoryIndexQueue` flushes never causes missing recall chunks on
      // the next boot. `'skipped'` entries (blank / card) can never produce a chunk, so they must not hold it back
      // — that is exactly why `indexEntry` reports them as `'skipped'` instead of a bare `false` (P2-2).
      if (queued === 0 && Number.isSafeInteger(newestId) && newestId >= 0) {
        memoryDb.setRecallSeedHead(conversationId, newestId);
      }
      return 'scanned';
    } catch (error) {
      if (!isUnknownConversation(error)) {
        log.warn(`seeding recall index failed for ${conversationId}`, error);
      }
      return 'skipped';
    }
  }

  private readonly queue: ConversationQueue;
  private readonly acpDirect: AcpDirectChatRunner;

  constructor(private readonly deps: ConversationServiceDeps) {
    this.queue = new ConversationQueue({
      harness: deps.harness,
      liveState: (conversationId) => this.liveState(conversationId),
      releaseApprovals: deps.releaseApprovals,
      queuedHandoffs: deps.queuedHandoffs,
      markInterruptedHandoffs: deps.markInterruptedHandoffs,
      ...(deps.recoverWithdrawnReceipt === undefined
        ? {}
        : { recoverWithdrawnReceipt: deps.recoverWithdrawnReceipt }),
      ...(deps.markWithdrawnReceipt === undefined ? {} : { markWithdrawnReceipt: deps.markWithdrawnReceipt }),
      ...(deps.clearWithdrawnReceipt === undefined ? {} : { clearWithdrawnReceipt: deps.clearWithdrawnReceipt }),
    });
    this.acpDirect = new AcpDirectChatRunner({
      harness: deps.harness,
      store: deps.store,
      memory: deps.memory,
      services: deps.services,
      onConversationContextTokens: deps.onConversationContextTokens,
      onLiveUpdate: (cid, botId, live) => {
        this.deps.onLiveRunningChange?.(cid, botId, live.running, false);
        const sub = this.deps.subscriptions.get(cid);
        if (sub) {
          for (const target of sub.listeners) {
            try {
              target.onLive(live);
            } catch (error) {
              log.warn(`ACP direct live listener failed for ${cid}`, error);
            }
          }
        }
      },
    });
  }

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
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }> {
    if (!(await this.deps.harness().getTask(input.runtimeTaskId, ctx))) {
      throw new Error(`任务 ${String(input.runtimeTaskId)} 不存在：执行会话的 owner 必须是 harness 任务 id`);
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
            model: input.model,
            thinkingLevel: input.thinkingLevel,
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
    const botId = this.deps.threads.botIdOf(conversationId);
    const bot = botId ? this.deps.store.getBot(botId) : undefined;
    if (bot?.acpAgentId) {
      await this.acpDirect.resetSession(conversationId, bot);
      this.deps.live.clearConversationUsage(conversationId);
    } else {
      // M-e: while the transcript still exists, distil what this dm is worth keeping (enqueued, not awaited).
      await this.deps.enqueueDmDistill(conversationId, 'reset');
    }
    await this.deps.threads.refreshMemory(conversationId);
    const cid = conversationIdOf(conversationId);
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
    await conversation.reset(handoff?.trim() ? handoff : undefined, ctx);
    // 新话题开始时清空上一话题残留的待办清单，并让 commit observer 实时通知前端隐藏面板。
    await this.deps.harness().commit(async (tx) => {
      const doc = await tx.doc(AppTodos, cid);
      if (Array.isArray(doc.items) && doc.items.length > 0) {
        doc.items = [];
      }
    }, ctx);
    this.deps.onConversationReset?.(conversationId);
  }

  /**
   * 供前端待办面板直接切换、删除或清空当前会话待办。
   */
  async updateTodos(
    conversationId: string,
    input: { action: TodoUpdateAction; id?: string },
  ): Promise<{ ok: true; todos: TodoItemView[] } | { ok: false; status: 404 | 400; code: string; message: string }> {
    const cid = conversationIdOf(conversationId);
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) {
      return { ok: false, status: 404, code: 'conversation_not_found', message: `会话不存在: ${conversationId}` };
    }
    const result = await this.deps.harness().commit(async (tx) => {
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

  // ---------------------------------------------------------------- inputs
  /** Submit user input and return immediately; the answer arrives through events. */
  async sendUserMessage(input: {
    botId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    threadId?: string;
    files?: IncomingFile[];
    stagedUploads?: string[];
    existingAttachments?: ExistingAttachmentRef[];
    replyToEntryId?: string;
  }): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    // R-15（D205）：这次发送写出的每一行日志都带 `botId`；会话要到下面才解析出来，所以先开一层只带 botId 的
    // 作用域，拿到 conversationId 之后再套一层（内层与外层**合并**）。`threadId` 由调用方给时外层就已经两个都有。
    return await runWithLogContext({ botId: input.botId, conversationId: input.threadId }, async () => {
      // Refuse **before** creating a DM or submitting anything (G-14, D152): a data directory with no provider
      // configured used to accept the message and fail later inside the run with an English provider error, which
      // is neither actionable nor visible at send time. `bot.model` still wins, so a bot pinned to a catalog id with
      // no `models.json` keeps working exactly as before.
      const bot = this.deps.store.getBot(input.botId);
      const isAcpDirect = Boolean(bot?.acpAgentId);
      if (bot && !isAcpDirect && !bot.model && !this.deps.models.defaultModelRef()) throw new NoModelConfiguredError();
      // P0：`threadId` 必须属于这只 Bot。以前只校验了回复目标，于是拿别人的 threadId 也能把一句话投进别人的会话
      // （ACP 会话里连工具身份都是那个会话的），前端不改也能做到。
      if (input.threadId !== undefined) {
        const owner = await this.deps.threads.thread(input.threadId);
        if (!owner || owner.botId !== input.botId) throw new ThreadBotMismatchError();
      }
      if (input.replyToEntryId !== undefined && (!input.threadId || (await this.thread(input.threadId))?.botId !== input.botId)) {
        throw new InvalidMessageReplyError();
      }
      const conversation = input.threadId
        ? await this.deps.harness().conversation(conversationIdOf(input.threadId), ctx)
        : await this.deps.threads.ensureDmThread(input.botId);
      if (!conversation) throw new Error(`会话不存在: ${input.threadId}`);
      const conversationId = conversationKey(conversation.id);
      return await runWithLogContext({ conversationId }, async () => {
        let reply: MessageReply | undefined;
        if (input.replyToEntryId !== undefined) {
          const history = await this.deps.threadQuery.historyPage(conversationId, { limit: 1, around: input.replyToEntryId });
          const target = history.ok ? history.page.entries[0] : undefined;
          if (!target?.replyable || target.id !== input.replyToEntryId) throw new InvalidMessageReplyError();
          reply = { entryId: target.id, preview: target.text.trim().slice(0, 2000) };
        }
        this.deps.live.rememberBot(conversationId, input.botId);
        this.startCommitObserver();
        // A dm handed out by `ensureDmThread` already synced; a thread opened by id did not.
        if (input.threadId) await this.deps.threads.ensureAgentChange(conversationId);
        if (!isAcpDirect) {
          // Check the effective thread model, not a mutable global selection or only bot.model.
          await this.deps.models.assertSubscriptionAvailable((await conversation.agent(ctx)).model);
        }
        // No memory refresh here on purpose (D47). The snapshot is what the provider's prompt cache keys on, so
        // re-freezing it on every user message threw that cache away for nothing: a memory the bot just wrote is
        // already visible to it in the tool result. Re-freezing happens at the moments the prompt changes anyway
        // (reset, compaction, a settings/persona change, the user editing memory) and before a dispatch (D37).

        // Interrupt stops the current run, then sends this text as a normal follow-up. Abort also
        // drops anything still queued, so those items are put back behind the new message.
        // A tool waiting on approval never goes idle, so those prompts are declined as abort starts.
        const prepared = await this.prepareUserInput(
          input.botId,
          input.text,
          input.files ?? [],
          reply,
          input.stagedUploads ?? [],
          { skipModelExpansion: isAcpDirect, existingAttachments: input.existingAttachments },
        );

        if (isAcpDirect && bot) {
          return await this.acpDirect.sendMessage({
            ...this.buildAcpDirectSendInput(conversation, conversationId, bot, input.text, prepared, reply),
            mode: input.mode,
          });
        }

        if (input.mode === 'interrupt') {
          // Stop the run and recover whatever the abort dropped (D118). The new text goes first, the recovered
          // items behind it, in their original order.
          return await this.queue.runWithRecovery(conversationId, async () => {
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
          });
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

  private buildAcpDirectSendInput(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    text: string,
    prepared: {
      entry: JsonValue;
      saved: SavedAttachment[];
      savedPaths: string[];
      attachments: ThreadAttachment[];
    },
    reply?: MessageReply,
  ) {
    const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
    const savedAttachments: AcpSavedAttachment[] = prepared.saved.map((file, idx) => {
      const att = prepared.attachments[idx]!;
      let inlineImage: { data: string; mimeType: string } | undefined;
      if (file.kind === 'image' && file.bytes <= MAX_INLINE_IMAGE_BYTES) {
        try {
          const data = file.data ?? fs.readFileSync(file.path).toString('base64');
          inlineImage = { data, mimeType: file.mime || 'image/png' };
        } catch (err) {
          log.warn(`reading uploaded image ${file.path} for ACP failed:`, err);
        }
      }
      return {
        name: file.name,
        kind: file.kind,
        path: file.path,
        storedName: file.storedName,
        url: att.url,
        ...(inlineImage ? { inlineImage } : {}),
      };
    });
    const images = savedAttachments.flatMap((att) => (att.inlineImage ? [att.inlineImage] : []));
    const attachmentsNote =
      prepared.savedPaths.length > 0
        ? `\n\n附件本地路径：\n${prepared.savedPaths.map((filePath) => `- ${filePath}`).join('\n')}`
        : '';
    const modelPrompt = `${reply ? replyContext(reply) : ''}${text.trim()}${attachmentsNote}`;
    return {
      conversation,
      conversationId,
      bot,
      displayEntry: prepared.entry,
      modelPrompt,
      displayText: displayMessage(text, prepared.saved),
      ...(reply ? { reply } : {}),
      savedAttachments,
      attachments: prepared.attachments,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  private async prepareUserInput(
    botId: string,
    text: string,
    files: IncomingFile[],
    reply?: MessageReply,
    stagedUploads: readonly string[] = [],
    options: { skipModelExpansion?: boolean; existingAttachments?: readonly ExistingAttachmentRef[] } = {},
  ): Promise<{
    content: UserContent;
    entry: JsonValue;
    saved: SavedAttachment[];
    savedPaths: string[];
    attachments: ThreadAttachment[];
  }> {
    const existingRefs = options.existingAttachments ?? [];
    if (existingRefs.length + files.length + stagedUploads.length > MAX_ATTACHMENTS) {
      throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
    }
    const savedExisting = existingRefs.length > 0 ? resolveExistingAttachments(botId, existingRefs) : [];
    const existingBytes = savedExisting.reduce((sum, item) => sum + item.bytes, 0);
    const savedDirect = files.length > 0 ? await storeAttachments(botId, files) : [];
    const directBytes = savedDirect.reduce((sum, item) => sum + item.bytes, 0);
    let savedStaged: SavedAttachment[] = [];
    try {
      savedStaged =
        stagedUploads.length > 0
          ? await commitStagedUploads(botId, stagedUploads, {
              extraCount: savedExisting.length + savedDirect.length,
              extraBytes: existingBytes + directBytes,
            })
          : [];
    } catch (error) {
      for (const item of savedDirect) {
        fs.rmSync(item.path, { force: true });
      }
      throw error;
    }
    const saved = [...savedExisting, ...savedDirect, ...savedStaged];
    let expandedText = text;
    let slashCommand: { kind: 'skill' | 'acp'; name: string; label?: string; raw: string } | undefined;
    if (!options.skipModelExpansion) {
      // `/skill:<name> ...` 与 `/<acpAgentId> ...` 在发给模型前展开；聊天记录里仍保留用户原始输入，
      // 同时写入结构化 `slashCommand` 供视图层剥离指令前缀并以徽章展示。
      // 先判前缀再取索引：`indexFor` 会 readdir + 逐条目 stat（几毫秒同步扫盘），普通消息不该付这个钱。
      const result = parseSkillCommand(text)
        ? expandSkillCommandWithMeta(skillIndexCache.indexFor(botId), text)
        : expandAcpSlashCommandWithMeta(text);
      expandedText = result.expanded;
      slashCommand = result.slashCommand;
    }
    // 当前时间放在**这条 user 消息的开头**，不进 system 前缀：写进历史后这一段就不再变，缓存只多一条消息；
    // 放进 system 则每分钟都换一次前缀，整段缓存全部失效。
    const modelText = `${reply ? replyContext(reply) : ''}${buildUserModelText(expandedText)}`;
    const built = modelContent(modelText, saved);
    const attachments: ThreadAttachment[] = saved.map((file) => ({
      name: file.name,
      kind: file.kind,
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(file.storedName)}`,
    }));
    // `at` is the transcript's own clock: storage keeps no timestamp, so the writer has to record one.
    const entry: { [key: string]: JsonValue } = { author: 'user', text: displayMessage(text, saved), at: Date.now() };
    if (slashCommand) entry.slashCommand = { ...slashCommand };
    if (reply) entry.reply = { ...reply };
    if (attachments.length > 0) {
      entry.attachments = attachments.map((file) => ({ name: file.name, kind: file.kind, url: file.url }));
    }
    return {
      content: built.content,
      entry,
      saved,
      savedPaths: saved.map((item) => item.path),
      attachments,
    };
  }

  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    if (this.acpDirect.hasActiveRun(conversationId)) {
      await this.acpDirect.abort(conversationId);
      return { interrupted: [], withdrawn: [] };
    }
    return this.queue.abortWithQueueRecovery(conversation, conversationId, options);
  }

  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    return this.queue.requeueWithdrawn(conversation, items, context, progress);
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
    return this.acpDirect.queuedUserMessageCount(conversationId) + (await this.queue.queuedUserMessageCount(conversationId));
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
      if (this.acpDirect.hasActiveRun(conversationId)) {
        await this.acpDirect.abort(conversationId);
        return;
      }
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return;
      // The stop button stops the current round only. Queued hand-offs are closed (D42) and every other queued
      // message is put back — a stop must not swallow a reply the user is waiting for (D118).
      await this.queue.runWithRecovery(conversationId, async () => {
        const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId);
        await this.requeueWithdrawn(conversation, withdrawn, ctx);
        await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
      });
    });
  }

  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    return this.queue.noteInterruptedHandoffs(conversation, interrupted, context);
  }

  isInterruptingQueue(conversationId: string): boolean {
    return this.queue.isInterrupting(conversationId);
  }

  isRecovering(conversationId: string): boolean {
    return this.queue.isRecovering(conversationId);
  }

  deliverAcpBotMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
    this.acpDirect.enqueueSystemInput({ ...input, origin: 'bot', sessionKind: 'dm' });
  }

  deliverAcpReceipt(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
  }

  deliverAcpTaskMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): void {
    this.acpDirect.enqueueSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'assignment' });
  }

  deliverAcpSubagentMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): void {
    this.acpDirect.enqueueSystemInput({ ...input, origin: input.origin ?? 'bot', sessionKind: 'subagent' });
  }

  deliverAcpRoutineWake(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    this.acpDirect.enqueueSystemInput({ ...input, mode: 'followUp', origin: 'system', sessionKind: 'dm' });
  }

  async runAcpWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    return await this.acpDirect.runWorkerTurn(input);
  }

  async abortAcpIfActive(conversationId: string): Promise<void> {
    if (this.acpDirect.hasActiveRun(conversationId)) {
      await this.acpDirect.abort(conversationId);
    }
  }

  hasActiveAcpRun(conversationId: string): boolean {
    return this.acpDirect.hasActiveRun(conversationId);
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    return this.queue.runWithRecovery(conversationId, fn);
  }

  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    return this.queue.snapshotQueuedInputs(conversationId);
  }

  async promoteThenSubmit(
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) {
      await submitPriority();
      return;
    }
    await this.queue.promoteThenSubmit(conversation, conversationId, submitPriority, options);
  }

  async promoteExistingSubmission(
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    await this.queue.promoteExistingSubmission(conversation, conversationId, submissionId, options);
  }

  private isAcpQueueId(conversationId: string, submissionId: string): boolean {
    return submissionId.startsWith('acp-') || this.acpDirect.hasQueueItem(conversationId, submissionId);
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    if (this.isAcpQueueId(conversationId, submissionId)) {
      return this.acpDirect.steerQueueItem(conversationId, submissionId);
    }
    return this.queue.steerQueueItem(conversationId, submissionId);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    if (this.isAcpQueueId(conversationId, submissionId)) {
      return await this.acpDirect.interruptQueueItem(conversationId, submissionId);
    }
    return this.queue.interruptQueueItem(conversationId, submissionId);
  }

  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): Promise<boolean> {
    if (this.isAcpQueueId(conversationId, submissionId)) {
      return this.acpDirect.editQueueItem(conversationId, submissionId, text, options);
    }
    return this.queue.editQueueItem(conversationId, submissionId, text, options);
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    if (this.isAcpQueueId(conversationId, submissionId)) {
      return this.acpDirect.beginEditQueueItem(conversationId, submissionId);
    }
    const botId =
      this.deps.threads.botIdOf(conversationId) ||
      (await this.thread(conversationId))?.botId ||
      '';
    return await this.queue.beginEditQueueItem(conversationId, submissionId, botId);
  }

  async reinsertQueueItem(input: {
    conversationId: string;
    text: string;
    mode?: 'steer' | 'followUp';
    existingAttachments?: ExistingAttachmentRef[];
    stagedUploads?: string[];
    replyToEntryId?: string;
    anchor?: QueuedEditAnchor;
    onlyIfBusy?: boolean;
  }): Promise<ReinsertQueueItemResult> {
    const owner = await this.thread(input.conversationId);
    if (!owner) throw new Error(`会话不存在: ${input.conversationId}`);
    const botId = owner.botId;
    const bot = this.deps.store.getBot(botId);
    if (!bot) throw new Error(`Bot 不存在: ${botId}`);
    const isAcpDirect = Boolean(bot.acpAgentId);
    if (!isAcpDirect && !bot.model && !this.deps.models.defaultModelRef()) {
      throw new NoModelConfiguredError();
    }

    const conversation = await this.deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
    if (!conversation) throw new Error(`会话不存在: ${input.conversationId}`);

    return await runWithLogContext({ botId, conversationId: input.conversationId }, async () => {
      let reply: MessageReply | undefined;
      if (input.replyToEntryId !== undefined) {
        const history = await this.deps.threadQuery.historyPage(input.conversationId, {
          limit: 1,
          around: input.replyToEntryId,
        });
        const target = history.ok ? history.page.entries[0] : undefined;
        if (!target?.replyable || target.id !== input.replyToEntryId) throw new InvalidMessageReplyError();
        reply = { entryId: target.id, preview: target.text.trim().slice(0, 2000) };
      }
      this.deps.live.rememberBot(input.conversationId, botId);
      this.startCommitObserver();
      await this.deps.threads.ensureAgentChange(input.conversationId);
      if (!isAcpDirect) {
        await this.deps.models.assertSubscriptionAvailable((await conversation.agent(ctx)).model);
      }

      const prepared = await this.prepareUserInput(
        botId,
        input.text,
        [],
        reply,
        input.stagedUploads ?? [],
        { skipModelExpansion: isAcpDirect, existingAttachments: input.existingAttachments },
      );

      if (isAcpDirect) {
        const result = await this.acpDirect.reinsertEditedMessage({
          ...this.buildAcpDirectSendInput(conversation, input.conversationId, bot, input.text, prepared, reply),
          anchor: input.anchor,
          onlyIfBusy: input.onlyIfBusy,
        });
        // 消息已经回到队列（或已开跑）：留底到此为止（N1）。只在拒绝时保留，等用户决定保留/放弃。
        if (result.state !== 'idle_rejected') await this.clearQueueEditDraft(input.conversationId);
        return result;
      }

      return await this.queue.reinsertQueueItem(
        conversation,
        input.conversationId,
        {
          content: prepared.content,
          entry: prepared.entry,
          mode: input.mode ?? 'followUp',
        },
        {
          anchor: input.anchor,
          onlyIfBusy: input.onlyIfBusy,
        },
      );
    });
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    if (this.isAcpQueueId(conversationId, submissionId)) {
      return this.acpDirect.cancelQueueItem(conversationId, submissionId);
    }
    return this.queue.cancelQueueItem(conversationId, submissionId);
  }

  /**
   * 用户明确「不再放回队列」（保留在输入框 / 放弃）时清掉编辑留底（N1）。
   * 不清的话下次打开会话会把这条消息再恢复一次，跟用户已经决定的事打架。
   */
  async clearQueueEditDraft(conversationId: string): Promise<boolean> {
    return await this.queue.discardQueueEditDraft(conversationId);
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
    options?: { sliceBySeq?: boolean },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null }> {
    return this.deps.threadQuery.transcriptWindow(conversationId, limit, options);
  }

  /**
   * The current topic of the conversation a work order or a private subagent actually ran in (D131).
   *
   * A dedicated session has no reset, so the topic is the whole session. A historical row whose
   * `taskConversationId` was backfilled from the dm shows that dm's current topic. Subagent ids are
   * resolved the same way when they are not board rows.
   */
  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    return this.transcript(this.taskConversationId(conversationId, boardTaskId), limit);
  }

  /**
   * The conversation a work order or a private subagent actually ran in (D131).
   *
   * Same resolution as {@link transcriptForTask}, split out because the console reads one execution through three
   * different views (first page, older pages, the Spec entry) and all three have to look at the **same**
   * conversation: the work session, else the subagent's own session, else the executor's dm.
   */
  taskConversationId(conversationId: string, boardTaskId: string): string {
    const board = this.deps.db.getTask(boardTaskId);
    if (board) return executionConversationId(board) || conversationId;
    const run = this.deps.db.getSubagent(boardTaskId);
    return run?.subagentConversationId || conversationId;
  }

  /** One page of a task's execution trace, toward older steps (the console's "load earlier"). */
  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    return this.deps.threadQuery.transcriptPage(conversationId, options);
  }

  /**
   * 当前话题的**稳定标识**（话题起点那条 `pi.reset` 的 seq，`0` = 会话没重置过，`null` = 未知）。
   *
   * 执行控制台的两个读口（首屏 / 更早一页）都带上它：`entries` 窗口只有 200 条，重置分隔线滑出窗口之后，
   * 客户端拿不到任何「换了话题」的证据（#485）。见 `ThreadQuery.topicStartSeq`。
   */
  async topicStartSeq(conversationId: string): Promise<number | null> {
    return await this.deps.threadQuery.topicStartSeq(conversationId);
  }

  /** The first instruction an execution received, read independently of any window (the Spec card). */
  /**
   * The first instruction an execution received, read independently of any window (the Spec card).
   *
   * `requestedConversationId` is what the caller asked for (the dm the card lives in); `specEntry` compares it with
   * the conversation actually resolved to decide whether a missing own instruction may fall back to the topic's
   * oldest one (see `ThreadQuery.specEntry`).
   */
  async specEntry(conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null> {
    return this.deps.threadQuery.specEntry(conversationId, boardTaskId, requestedConversationId);
  }

  /** Cursor for the page **older** than `entryId`; `null` when nothing is older. */
  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    return this.deps.threadQuery.cursorBefore(conversationId, entryId);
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
  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    return this.deps.threadQuery.topics(conversationId, maxRecords);
  }

  /** Newest-first page of {@link topics} — the sidebar's read (see `ThreadQuery.topicsPage`). */
  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    return this.deps.threadQuery.topicsPage(conversationId, options);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    // 编辑中的排队消息（N1）对 Pi 与 ACP 两种会话都是同一份留底：它是「重新打开会话 → 回填输入框」的唯一来源。
    const pendingQueueEdit = await this.pendingQueueEditOf(conversationId);
    const acpLive = this.acpDirect.getLiveState(conversationId);
    if (acpLive) return { ...acpLive, ...(pendingQueueEdit ? { pendingQueueEdit } : {}) };
    const cid = conversationIdOf(conversationId);
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) {
      return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
    }
    // R-17 段 2（D204）：被「连同对话一起删」清掉的会话，本进程缓存里可能还有记录（见
    // `isUnknownConversation`），`watch` 会抛 `Unknown conversation` —— 那是「没有这条会话」，给空状态；
    // 别的错误照旧抛。
    const todosDoc = await this.deps.harness().snapshot(AppTodos, cid, ctx).catch(() => undefined);
    try {
      const watch = await conversation.watch(ctx);
      const state = this.liveFrom(watch.value, todosDoc);
      await watch.stop();
      return { ...state, ...(pendingQueueEdit ? { pendingQueueEdit } : {}) };
    } catch (error) {
      if (!isUnknownConversation(error)) throw error;
      return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
    }
  }

  /**
   * 服务端留底的「正在编辑」状态（N1）：读 `app.queue-edit`，附件按文件是否还在过滤。
   * 读失败按「没有留底」处理——留底是恢复用的额外信息，不能让它把会话打开流程打挂。
   */
  private async pendingQueueEditOf(conversationId: string): Promise<PendingQueueEditView | undefined> {
    try {
      const doc = await readQueueEditDraft(this.deps.harness, conversationId);
      return pendingQueueEditView(doc, (attachments) => visibleAttachments(attachments));
    } catch (error) {
      log.warn(`reading the pending queue edit of ${conversationId} failed`, error);
      return undefined;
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
    this.startCommitObserver();
    const existing = this.deps.subscriptions.get(conversationId);
    if (existing) {
      if (listener) existing.listeners.add(listener);
      else existing.pinned = true;
      return () => {
        if (listener) existing.listeners.delete(listener);
        if (!existing.pinned && existing.listeners.size === 0) existing.stop();
      };
    }

    const SEEN_MAX = 2000;
    const SEEN_KEEP = 1000;
    const listeners = new Set<ThreadListener>();
    if (listener) listeners.add(listener);
    const seen = new Set<string>();
    let prunedMaxSeq = 0;
    let stopped = false;
    let watchHandle: { stop: () => Promise<unknown> } | undefined;
    let lastRunning: 'running' | 'waiting' | 'idle' | undefined;

    const markSeen = (id: string): void => {
      seen.add(id);
      if (seen.size <= SEEN_MAX) return;
      const numeric: Array<{ id: string; num: number }> = [];
      for (const existingId of seen) {
        const num = Number(existingId);
        if (Number.isSafeInteger(num) && num > 0) numeric.push({ id: existingId, num });
      }
      numeric.sort((a, b) => a.num - b.num);
      const dropCount = Math.max(0, numeric.length - SEEN_KEEP);
      for (let i = 0; i < dropCount; i += 1) {
        seen.delete(numeric[i].id);
        if (numeric[i].num > prunedMaxSeq) prunedMaxSeq = numeric[i].num;
      }
    };

    const isSeen = (id: string): boolean => {
      if (seen.has(id)) return true;
      if (prunedMaxSeq === 0) return false;
      const num = Number(id);
      return Number.isSafeInteger(num) && num > 0 && num <= prunedMaxSeq;
    };

    const reportRunning = (running: boolean, view?: ConversationView, waitingForUser = false) => {
      // #623: 工具挂起等审批也是「等你」，和 commit observer 用同一个判据 —— 否则重开会话时这一帧会把侧栏
      // 从 waiting 顶回 running，而 sleeping 的槽不会再提交，状态就一直卡在 busy。
      const liveDoc = view?.docs['pi.live'] as unknown as LiveState | undefined;
      const waiting = waitingForUser || parkedOnSleepingTool(liveDoc);
      const next = running ? (waiting ? 'waiting' : 'running') : 'idle';
      if (lastRunning === next) return;
      const threadDoc = view?.docs['app.thread'] as ThreadDoc | undefined;
      const docBotId = typeof threadDoc?.botId === 'string' && threadDoc.botId ? threadDoc.botId : undefined;
      if (docBotId) this.deps.live.rememberBot(conversationId, docBotId);
      const ownerBotId = docBotId ?? this.deps.live.peekBotId(conversationId);
      if (running && !ownerBotId) return;
      lastRunning = next;
      const prevObserved = this.observedRunning.get(conversationId) ?? 'idle';
      if (next !== 'idle') this.observedRunning.set(conversationId, next);
      else this.observedRunning.delete(conversationId);
      if (prevObserved === next && this.commitObserverDetach) return;
      this.deps.onLiveRunningChange?.(conversationId, ownerBotId, running, waiting);
    };

    let currentTodos: TodosDoc | undefined;
    let todosChangedByObserver = false;
    let lastWatchValue: ConversationView | undefined;

    const pushLive = () => {
      if (!lastWatchValue) return;
      const live = this.acpDirect.getLiveState(conversationId) ?? this.liveFrom(lastWatchValue, currentTodos);
      reportRunning(live.running, lastWatchValue, live.waitingForUser);
      for (const target of listeners) {
        try {
          target.onLive(live);
        } catch (error) {
          log.warn(`thread live listener failed for ${conversationId}`, error);
        }
      }
    };

    const processWatchEntries = (records: readonly EntryRecord[]) => {
      this.deps.live.warmToolCalls(records);
      const appended: ThreadEntry[] = [];
      for (const record of records) {
        const id = String(record.id);
        if (isSeen(id)) continue;
        markSeen(id);
        if (!this.commitObserverDetach) {
          this.indexEntry(conversationId, record);
        }
        const entry = this.deps.live.toThreadEntry(record);
        if (entry) appended.push(entry);
      }
      if (appended.length > 0) {
        for (const target of listeners) {
          try {
            target.onEntries(appended);
          } catch (error) {
            log.warn(`thread entries listener failed for ${conversationId}`, error);
          }
        }
        if (!this.commitObserverDetach && appended.some((entry) => countsAsUnread(entry))) {
          this.deps.onUnreadAppended(conversationId);
        }
      }
    };

    const subscription: ThreadSubscription = {
      listeners,
      seen,
      pinned: !listener,
      onTodosChanged: (todosDoc) => {
        todosChangedByObserver = true;
        currentTodos = todosDoc;
        pushLive();
      },
      onCommitEntry: (record) => {
        if (stopped || listeners.size === 0) return;
        processWatchEntries([record]);
      },
      stop: () => {
        if (stopped) return;
        stopped = true;
        // When the global commit observer is active, closing an SSE-only watch must NOT falsely flip a still-running
        // conversation to idle — `observeCommits` will report `running: false` once `pi.live.run` actually clears.
        if (!this.commitObserverDetach) {
          reportRunning(false);
        }
        void watchHandle?.stop();
        if (this.deps.subscriptions.get(conversationId) === subscription) {
          this.deps.subscriptions.delete(conversationId);
        }
      },
    };
    this.deps.subscriptions.set(conversationId, subscription);

    // Opening a subscription awaits storage; a rejection here used to be an unhandled rejection (which ends
    // the process on Node >= 15) and left the entry in `subscriptions` with no watch, so every later
    // `subscribe()` for that conversation returned a zombie. Fail loudly, clean up, and let the next call retry.
    void (async () => {
      try {
        const [conversation, initialTodos] = await Promise.all([
          this.deps.harness().conversation(conversationIdOf(conversationId), ctx),
          this.deps.harness().snapshot(AppTodos, conversationIdOf(conversationId), ctx).catch(() => undefined),
        ]);
        if (!conversation) {
          if (this.deps.subscriptions.get(conversationId) === subscription) this.deps.subscriptions.delete(conversationId);
          return;
        }
        if (!todosChangedByObserver) {
          currentTodos = initialTodos;
        }
        // Seed the seen set (and recall index only if the global commit observer isn't already maintaining it).
        const page = await conversation.entries({ order: 'descending' }, 200, undefined, ctx);
        for (const record of page.items) {
          markSeen(String(record.id));
          if (!this.commitObserverDetach) {
            this.indexEntry(conversationId, record);
          }
        }
        const watch = await conversation.watch(ctx, { min: 50, max: 200 });
        watchHandle = watch;
        if (stopped) {
          void watch.stop();
          return;
        }
        lastWatchValue = watch.value;
        processWatchEntries(watch.value.entries);
        pushLive();

        watch.start(async (call) => {
          if (call.kind !== 'value') return;
          // A throwing listener or index write must not escape as an unhandled rejection of the watch callback.
          try {
            processWatchEntries(call.value.entries);
            lastWatchValue = call.value;
            pushLive();
          } catch (error) {
            log.warn(`thread subscription callback failed for ${conversationId}`, error);
          }
        });
      } catch (error) {
        log.warn(`thread subscription failed for ${conversationId}`, error);
        if (!this.commitObserverDetach) reportRunning(false);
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
      if (listener) listeners.delete(listener);
      if (!subscription.pinned && listeners.size === 0) subscription.stop();
    };
  }

  private liveFrom(view: ConversationView, todosDoc?: TodosDoc): LiveStateView {
    return this.deps.live.liveFrom(view, todosDoc);
  }

  private indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome {
    return this.deps.live.indexEntry(conversationId, record);
  }
}
