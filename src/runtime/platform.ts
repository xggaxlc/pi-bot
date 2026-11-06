import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context, JsonValue } from '@earendil-works/chord';
import { ConversationBusy, Harness, createRegistry, InboxDoc } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, ConversationView, Cursor, EntryRecord, Extension, Submission, TaskId, Tx } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS, DEFAULTS, DATA_DIR, botSkillsDir, botUploadsDir, ensureDir } from '../config.js';
import { ATTACHMENT_NOTE_MARK, modelContent, storeAttachments } from '../attachments.js';
import type { IncomingFile, UserContent } from '../attachments.js';
import { BotDb } from '../db.js';
import type { ApprovalRequest } from '../db.js';
import { DomainStore } from '../domain/store.js';
import { estimateTokens, loadCompactionSettings, reserveFromTrigger } from '../domain/compaction.js';
import { loadPluginsFile, savePluginsFile } from '../domain/plugins.js';
import { loadSecurityPolicy, effectiveRules, isDangerousCommand, isInside, CAPABILITIES } from '../domain/security.js';
import { getSpec, resolveSettings, triggerTokensForModel } from '../domain/settings.js';
import type { Capability } from '../domain/security.js';
import type { BotConfig, BoardTask } from '../domain/types.js';
import { PLUGIN_META, buildExtensions } from '../plugins/index.js';
import { MemoryStore } from '../memory/store.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { MemoryDb } from '../memory/db.js';
import type { MemoryScope } from '../memory/store.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';
import { AppThread, AppThreadIndex } from './docs.js';
import type { ThreadDoc } from './docs.js';
import { EventBus } from './events.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { ModelManager } from './models.js';
import type { PluginServices } from './services.js';
import { ThreadService } from './threads.js';
import { createAssignmentTask } from './assignment.js';
import type { AssignmentInput } from './assignment.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface ThreadAttachment {
  name: string;
  kind: 'image' | 'text';
  url: string;
}

export interface ThreadEntry {
  id: string;
  conversationId: string;
  kind: string;
  role: 'user' | 'assistant' | 'tool' | 'note' | 'system' | 'bot-message' | 'task-card' | 'divider';
  text: string;
  toolName?: string;
  ts: number;
  taskId?: string;
  /** `app.bot-message`: sending and receiving bot of the message. */
  from?: string;
  to?: string;
  direction?: 'request' | 'reply';
  /** `app.task-card`: the task's status when the card was written. */
  status?: string;
  attachments?: ThreadAttachment[];
}

export interface QueuedSubmission {
  id: string;
  text: string;
  mode: 'steer' | 'followUp';
  /**
   * Who wrote it: `user` typed it in the composer, `bot` is a bot-to-bot message (request or reply) admitted
   * as an input, `system` is anything else. Only a `user` item may be edited, steered or cancelled in the UI.
   */
  origin: 'user' | 'bot' | 'system';
  /** Sender bot id when `origin === 'bot'`. */
  from?: string;
  /** Image attachments of a queued input, so the UI can show thumbnails before it is placed. */
  attachments?: ThreadAttachment[];
}

/** One compaction the runtime is running, shaped from pi-durable's `CompactionStatus`. */
export interface CompactionView {
  /** The compaction task's id. */
  id?: string;
  /** Why it runs: `manual` (`compact()`), a `threshold` in generation preparation, or a context `overflow`. */
  trigger: 'manual' | 'threshold' | 'overflow';
  /** A generation waits for it — the run the user is watching is blocked on this compaction. */
  blocking: boolean;
  /** Attempt count, so a UI can say it is retrying. */
  attempt?: number;
  /** A scheduled retry's delay end, and why the last attempt failed. */
  retryAt?: number;
  error?: string;
}

/** The newest compaction that failed since one last succeeded (`LiveState.compactionFailure`). */
export interface CompactionFailureView {
  id?: string;
  trigger: 'manual' | 'threshold' | 'overflow';
  error: string;
}

export interface LiveStateView {
  conversationId: string;
  running: boolean;
  partial: string;
  failure?: string;
  tools: { callId: string; name: string; status: string; output?: string }[];
  queue?: QueuedSubmission[];
  /** Tool rounds this run has taken. Resets to 0 on every run. */
  turns?: number;
  /** The conversation's cap, so a UI can show `turns/maxTurns`. */
  maxTurns?: number;
  /** Prompt tokens of the last model response (input + cacheRead + cacheWrite) ≈ the context in use. */
  contextTokens?: number;
  /** The conversation model's context window; absent when the catalog does not know it. */
  contextWindow?: number;
  /** Compactions in flight, in task id order; empty when none. */
  compactions: CompactionView[];
  /** The newest compaction failure, kept after the task ends so a UI can explain a retry. */
  compactionFailure: CompactionFailureView | null;
}

export interface ThreadListener {
  onEntries(entries: ThreadEntry[]): void;
  onLive(state: LiveStateView): void;
}

/**
 * The runtime wraps a compaction summary in an English sentence and `<summary>` tags. Both are noise in the UI:
 * strip them, keep the markdown body. An empty result falls back to the raw text so nothing ever renders blank.
 */
export function cleanCompactionSummary(raw: string): string {
  const cleaned = raw
    .replace(/^\s*the conversation history before this point was compacted into the following summary:?\s*/i, '')
    .replace(/<\/?summary>/gi, '')
    .trim();
  return cleaned || raw.trim();
}

/** pi-durable's `CompactionReason`; anything unexpected (a newer runtime) reads as `manual`. */
function compactionReason(raw: unknown): 'manual' | 'threshold' | 'overflow' {
  return raw === 'threshold' || raw === 'overflow' ? raw : 'manual';
}

/** The prompt-side fields of pi-ai's `Usage`; anything else is irrelevant for a context reading. */
type UsageLike = { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown };

/** Context actually sent = input + cacheRead + cacheWrite. Missing terms count as 0. */
function promptTokensOf(usage: UsageLike | undefined): number {
  return [usage?.input, usage?.cacheRead, usage?.cacheWrite].reduce<number>(
    (sum, value) => (typeof value === 'number' && Number.isFinite(value) ? sum + value : sum),
    0,
  );
}

/** `lastContextTokens` cap: conversations are few, this only guards against unbounded growth. */
const CONTEXT_TOKEN_CACHE_MAX = 256;

/** `transcriptForTask` paging: page size, and a cap so a long dm cannot be scanned without bound. */
const TRANSCRIPT_PAGE = 200;
const TRANSCRIPT_MAX_PAGES = 50;

const FS_READ_TOOLS = new Set(['read', 'list_dir']);
const FS_WRITE_TOOLS = new Set(['write', 'edit']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const NETWORK_TOOLS = new Set(['web_search', 'web_fetch']);
const BOT_TOOLS = new Set(['assign_task', 'message_task', 'cancel_task', 'send_message', 'report_to_user']);

function realpathOf(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return undefined;
    return realpathOf(parent);
  }
}

/**
 * Everything the app needs on top of the Harness: the domain model, the task board, approvals,
 * memory, and the event stream the UI subscribes to.
 */
export class Platform {
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly events = new EventBus();
  readonly models = new ModelManager();

  private harness!: Harness;
  private registry!: ReturnType<typeof createRegistry>;
  private extensions!: Map<string, Extension>;
  private threads!: ThreadService;
  private assignmentTask!: ReturnType<typeof createAssignmentTask>;
  private storage!: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  private readonly subscriptions = new Map<string, { listeners: Set<ThreadListener>; seen: Set<string>; stop: () => void }>();
  /**
   * Last prompt-token count per conversation. `pi.live.generation` is emptied when a run ends, but the
   * context that was just sent is still the context in use, so the last number is kept and reused. Bounded
   * by size rather than dropped on unsubscribe: the client unsubscribes whenever it switches bots, and
   * dropping the value there would blank the indicator until the next reply.
   */
  private readonly lastContextTokens = new Map<string, number>();
  private readonly alwaysAllow = new Set<string>();
  private readonly pendingApprovals = new Map<string, (approved: boolean) => void>();
  private readonly entryTimes = new Map<string, number>();
  private services!: PluginServices;

  constructor() {
    this.store = new DomainStore();
    this.db = new BotDb();
    this.memoryDb = new MemoryDb();
    this.memory = new MemoryStore(this.memoryDb, null, (bot) => resolveMemoryConfig(bot).limits);
  }

  // ------------------------------------------------------------------ boot
  async start(): Promise<void> {
    await this.models.init();
    this.extensions = buildExtensions(this.buildServices());
    this.services = this.buildServices();

    this.registry = createRegistry();
    for (const meta of PLUGIN_META) {
      const extension = this.extensions.get(meta.id);
      if (extension) this.registry.install(extension);
    }

    this.assignmentTask = createAssignmentTask(this.services);
    // SAFETY: an extension with only `tasks` is a valid Extension; the cast only satisfies the tool generic.
    const assignmentExtension = { name: 'assignments', tasks: [this.assignmentTask] } as unknown as Extension;
    this.registry.install(assignmentExtension);

    this.storage = await openNodeSqliteStorage(PATHS.runtimeDb);
    this.harness = await Harness.open(
      this.storage,
      {
        models: () => this.models.models,
        registry: this.registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
        settings: () => ({
          toolExecution: 'parallel' as const,
          afterFailedRun: 'continue' as const,
          // One harness policy plus a per-model entry, so the user-facing `compaction.triggerTokens`
          // (a model's own row beats the global value) decides when each model compacts. Each bot still
          // accepts or declines the attempt in `allowThresholdCompaction`.
          compaction: this.compactionSettings(),
        }),
        conversationCreated: async (tx, conversation) => {
          // Every conversation gets its thread document, so prompt sections never see a missing one.
          await tx.doc(AppThread, conversation.id);
        },
        onReport: (report) => {
          log.warn(`report ${report.kind}`, report.error);
          this.events.publish({
            type: 'notice',
            data: { level: report.kind === 'task_error' ? 'warn' : 'error', message: `${report.kind}: ${String(report.error ?? '')}` },
          });
        },
      },
      ctx,
    );
    this.harness.resume();

    this.threads = new ThreadService(this.harness, this.store, this.memory, this.extensions, PLUGIN_META, () =>
      this.models.defaultModelRef(),
    );

    const expired = this.db.expirePendingApprovals();
    if (expired > 0) log.info(`expired ${expired} approval(s) left over from a previous process`);
    // M1 runs every task in the target bot's own dm, so the legacy `kind: 'task'` threads are dead index
    // entries. Drop them before `reindexThreads()` subscribes to them. Never fatal: a failure here must not
    // keep the platform from starting.
    try {
      const { hidden } = await this.threads.hideLegacyTaskThreads();
      if (hidden > 0) log.info(`hid ${hidden} legacy task thread(s) from the thread index`);
    } catch (error) {
      log.warn('hiding legacy task threads failed', error);
    }
    this.migrateLegacyConfig();
    this.migrateLegacyTeamsDir();
    // Conversations that predate the `conversationCreated` hook never got an `app.thread` doc, so their
    // context window stayed unknown (no ring in the UI). Write the identity from the thread index once.
    // Best-effort: a failure here must not keep the platform from starting.
    try {
      const { written } = await this.threads.backfillThreadDocs();
      if (written > 0) log.info(`backfilled app.thread for ${written} conversation(s)`);
    } catch (error) {
      log.warn('backfilling thread docs failed', error);
    }
    this.memory.reindex();
    this.memoryDb.rebuildIndexes();
    this.reindexThreads();

    this.harness.closed.then((end) => {
      if (end.kind === 'failed') log.error('harness failed', end.error);
    });
    log.info('platform ready');
  }

  async stop(): Promise<void> {
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear();
    this.lastContextTokens.clear();
    try {
      await this.harness?.close(ctx);
      await this.storage?.close(ctx);
    } catch (error) {
      log.warn('shutdown error', error);
    }
    this.db.close();
    this.memoryDb.close();
  }

  get threadService(): ThreadService {
    return this.threads;
  }

  private buildServices(): PluginServices {
    const platform = this;
    return {
      store: this.store,
      db: this.db,
      memory: this.memory,
      events: this.events,
      whoIs: (conversationId) => platform.whoIs(conversationId),
      assignTask: (input) => platform.assignTask(input),
      messageTask: (input) => platform.messageTask(input),
      cancelTask: (input) => platform.cancelTask(input),
      getTask: (taskId) => platform.db.getTask(taskId),
      listTasks: (filter) => platform.db.listTasks(filter),
      updateTaskProgress: (taskId, progress) => platform.updateTaskProgress(taskId, progress),
      sendBotMessage: (input) => platform.sendBotMessage(input),
      reportToUser: (input) => platform.reportToUser(input),
      evaluateCall: (input) => platform.evaluateCall(input),
      requestApproval: (input) => platform.requestApproval(input),
      searchMemory: (input) => platform.searchMemory(input),
      memoryView: (input) => platform.memoryView(input),
      listSkills: (botId) => platform.listSkills(botId),
      readSkill: (botId, name) => platform.readSkill(botId, name),
      sessionRead: (input) => platform.sessionRead(input),
      refreshThreadMemory: (conversationId) => platform.refreshMemory(conversationId),
      allowThresholdCompaction: (conversationId) => platform.allowThresholdCompaction(conversationId),
      memoryConfig: (bot) => resolveMemoryConfig(bot),
      initThread: (tx, conversationId, init) => platform.initThread(tx, conversationId, init),
      ensureDmThread: (botId) => platform.ensureDmThread(botId),
    };
  }

  // --------------------------------------------------------------- threads
  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    const thread = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
    let botId = thread?.botId ?? '';
    if (!botId) {
      const index = await this.harness.snapshot(AppThreadIndex, ctx);
      const indexed = index?.threads[conversationId];
      if (indexed?.botId) {
        botId = indexed.botId;
      } else {
        const allTasks = this.db.listTasks({ limit: 100 });
        const matching = allTasks.find((t) => t.conversationId === conversationId);
        if (matching?.toBotId) botId = matching.toBotId;
      }
    }
    const bot = this.store.getBot(botId);
    if (!bot) throw new Error(`会话 ${conversationId} 不属于任何已知 Bot`);
    return { bot, thread };
  }

  async initThread(tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
    await this.threads.applyThread(tx, conversationId, init);
  }

  async ensureDmThread(botId: string): Promise<Conversation> {
    return this.threads.ensureDmThread(botId);
  }

  async listThreads(botId?: string) {
    const threads = await this.threads.threads();
    return botId ? threads.filter((thread) => thread.botId === botId) : threads;
  }

  async archiveThread(conversationId: string, archived: boolean): Promise<void> {
    await this.threads.markArchived(conversationId, archived);
  }

  async refreshMemory(conversationId: string): Promise<void> {
    await this.threads.refreshMemory(conversationId);
  }

  /**
   * Start a new context. The memory snapshot is refreshed in the same step, because a reset is one
   * of the moments where the prompt changes anyway (design §4.1) — so refreshing costs no cache hit.
   */
  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    await this.threads.refreshMemory(conversationId);
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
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
  }): Promise<{ conversationId: string; submissionId: string }> {
    const conversation = input.threadId
      ? await this.harness.conversation(conversationIdOf(input.threadId), ctx)
      : await this.threads.ensureDmThread(input.botId);
    if (!conversation) throw new Error(`会话不存在: ${input.threadId}`);
    const conversationId = conversationKey(conversation.id);
    this.subscribe(conversationId);
    // A dm handed out by `ensureDmThread` already synced; a thread opened by id did not.
    if (input.threadId) await this.threads.ensureMaxTurns(conversationId);
    // The chat bar used to ask for this by hand. Memory is already written as the bot works;
    // the next message just picks up the latest snapshot. A failure here must not block the send:
    // the previous snapshot is still valid.
    try {
      await this.refreshMemory(conversationId);
    } catch (error) {
      log.warn('refresh memory before send failed', error);
    }

    // Interrupt stops the current run, then sends this text as a normal follow-up. Abort also
    // drops anything still queued, so those items are put back behind the new message.
    // A tool waiting on approval never goes idle, so those prompts are declined as abort starts.
    const prepared = this.prepareUserInput(input.botId, input.text, input.files ?? []);

    if (input.mode === 'interrupt') {
      const live = await this.liveState(conversationId);
      const queued = live.running ? await this.snapshotQueuedInputs(conversationId) : [];
      const stopping = live.running ? conversation.abort(ctx) : Promise.resolve();
      if (live.running) this.releaseApprovals(conversationId);
      await stopping;
      const submission = await conversation.submit(
        {
          type: 'input',
          content: prepared.content,
          whenBusy: 'followUp',
          entry: { kind: 'app.chat', data: prepared.entry },
        },
        ctx,
      );
      for (const item of queued) {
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
          ctx,
        );
      }
      return { conversationId, submissionId: String(submission.id) };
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
    return { conversationId, submissionId: String(submission.id) };
  }

  /** The queued inputs abort is about to drop, including image parts a text-only copy would lose. */
  private async snapshotQueuedInputs(conversationId: string): Promise<Array<{ mode: 'steer' | 'followUp'; content: UserContent; entry?: { kind: string; data?: unknown } }>> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const watch = await conversation.watch(ctx);
    try {
      const inbox = watch.value.docs['pi.inbox'] as { items?: Array<{ mode?: string; content?: UserContent; entry?: { kind: string; data?: unknown } }> } | undefined;
      return (inbox?.items ?? [])
        .filter((item) => item && item.content !== undefined)
        .map((item) => ({
          mode: item.mode === 'steer' ? 'steer' as const : 'followUp' as const,
          content: item.content as UserContent,
          entry: item.entry,
        }));
    } finally {
      await watch.stop();
    }
  }

  private prepareUserInput(botId: string, text: string, files: IncomingFile[]): { content: UserContent; entry: JsonValue } {
    const saved = storeAttachments(botId, files);
    const built = modelContent(text, saved);
    const attachments: ThreadAttachment[] = saved.map((file) => ({
      name: file.name,
      kind: file.kind,
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(file.storedName)}`,
    }));
    const entry: { [key: string]: JsonValue } = { author: 'user', text: built.display };
    if (attachments.length > 0) {
      entry.attachments = attachments.map((file) => ({ name: file.name, kind: file.kind, url: file.url }));
    }
    return { content: built.content, entry };
  }

  async abortThread(conversationId: string): Promise<void> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    await conversation?.abort(ctx);
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await this.harness.commit(async (tx) => {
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

  /** Rewrite a queued input that has not been placed yet. Placed entries stay immutable. */
  async editQueueItem(conversationId: string, submissionId: string, text: string): Promise<boolean> {
    const next = text.trim();
    if (!next) return false;
    const cid = conversationIdOf(conversationId);
    return (
      (await this.harness.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((entry: { id: unknown }) => String(entry.id) === String(submissionId));
        if (!item || !('content' in item)) return false;
        if (Array.isArray(item.content)) {
          let current = '';
          for (const part of item.content) {
            if (part?.type === 'text' && typeof part.text === 'string') {
              current = part.text;
              break;
            }
          }
          const rewritten = keepAttachmentNote(current, next);
          const rest = item.content.filter((part: { type?: string }) => part?.type !== 'text');
          item.content = rest.length > 0 ? [{ type: 'text', text: rewritten }, ...rest] : rewritten;
        } else if (typeof item.content === 'string') {
          item.content = keepAttachmentNote(item.content, next);
        } else {
          return false;
        }
        const data = (item.entry?.data ?? undefined) as { text?: string } | undefined;
        if (data && typeof data === 'object') data.text = next;
        return true;
      }, ctx)) ?? false
    );
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await this.harness.commit(async (tx) => {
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
  async transcript(conversationId: string, limit = 200): Promise<ThreadEntry[]> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const view = await conversation.context(ctx);
    return view.entries
      .slice(-limit)
      .map((record) => this.toThreadEntry(record))
      .filter((entry): entry is ThreadEntry => entry !== undefined);
  }

  /**
   * Entries produced by one board task inside a shared session: from its request entry up to the next
   * task's request. M1 runs every task in the target bot's own chat dm, so `transcript()` would hand back
   * the whole conversation — every earlier task, the user's messages, the notes — and a "task detail" view
   * built on it shows unrelated history. This reads the raw history instead of `context()`, so a reset or a
   * compaction cannot hide the interval.
   */
  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    const board = this.db.getTask(boardTaskId);
    if (!board?.runtimeTaskId) return [];
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];

    const runtimeTaskId = String(board.runtimeTaskId);
    const collected: ThreadEntry[] = [];
    let anchored = false;
    let cursor: Cursor | undefined;
    // Page forward from the oldest entry: the anchor is the task's own request, everything after it up to
    // the next request belongs to this task. A dm can be long, so pages are capped rather than unbounded.
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'ascending' }, TRANSCRIPT_PAGE, cursor, ctx);
      for (const record of chunk.items) {
        const data = (record.data ?? {}) as { taskId?: string; direction?: string; author?: string };
        const isRequest = record.kind === 'app.bot-message' && data.direction === 'request';
        if (!anchored) {
          const byRuntimeTask = record.byTaskId !== undefined && String(record.byTaskId) === runtimeTaskId;
          const byTaskId = isRequest && data.taskId === boardTaskId;
          if (!byRuntimeTask && !byTaskId) continue;
          anchored = true;
        } else if (isRequest && data.taskId !== boardTaskId) {
          // The next task's hand-off: this task's interval ends here.
          return collected;
        } else if (record.kind === 'app.chat' && data.author === 'user') {
          // A new user turn answers the user, not us.
          return collected;
        }
        const entry = this.toThreadEntry(record);
        if (entry) collected.push(entry);
        if (collected.length >= limit) return collected;
      }
      cursor = chunk.next;
      if (!cursor) break;
    }
    return collected;
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) {
      return { conversationId, running: false, partial: '', tools: [], compactions: [], compactionFailure: null };
    }
    const watch = await conversation.watch(ctx);
    const state = this.liveFrom(watch.value);
    await watch.stop();
    return state;
  }

  /** Attach to a conversation's view: entry appends, live state, and the recall index. */
  subscribe(conversationId: string, listener?: ThreadListener): () => void {
    const existing = this.subscriptions.get(conversationId);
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
        this.subscriptions.delete(conversationId);
      },
    };
    this.subscriptions.set(conversationId, subscription);

    void (async () => {
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) {
        this.subscriptions.delete(conversationId);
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
        const appended: ThreadEntry[] = [];
        for (const record of call.value.entries) {
          const id = String(record.id);
          if (seen.has(id)) continue;
          seen.add(id);
          this.indexEntry(conversationId, record);
          const entry = this.toThreadEntry(record);
          if (entry) appended.push(entry);
        }
        if (appended.length > 0) {
          for (const target of listeners) target.onEntries(appended);
        }
        const live = this.liveFrom(call.value);
        for (const target of listeners) target.onLive(live);
      });
    })();

    return () => {
      listeners.delete(listener!);
      if (listeners.size === 0) subscription.stop();
    };
  }

  private liveFrom(view: ConversationView): LiveStateView {
    const live = view.docs['pi.live'] as
      | {
          run?: unknown;
          generation?: { message?: { content?: unknown } };
          tools?: { callId: string; name: string; status: string; output?: string }[];
          compactions?: Array<{
            taskId?: unknown;
            trigger?: unknown;
            blocking?: unknown;
            attempt?: unknown;
            retry?: { at?: unknown; error?: unknown };
          }>;
          compactionFailure?: { taskId?: unknown; trigger?: unknown; error?: unknown };
        }
      | undefined;
    const failure = (live as { runFailure?: { reason: string; detail?: string } } | undefined)?.runFailure;
    // `pi.live.run.turns` counts the tool rounds of the run in flight; `pi.agent.maxTurns` is its cap
    // (unset there means no limit). Both are read straight from the docs so no extra bookkeeping is kept.
    const turns = (live?.run as { turns?: unknown } | undefined)?.turns;
    const maxTurns = (view.docs['pi.agent'] as { maxTurns?: unknown } | undefined)?.maxTurns;

    const inbox = view.docs['pi.inbox'] as {
      items?: Array<{
        id: unknown;
        mode?: string;
        content?: unknown;
        entry?: { kind?: unknown; data?: { text?: unknown; from?: unknown } };
      }>;
    } | undefined;
    const threadDoc = view.docs['app.thread'] as ThreadDoc | undefined;
    const threadKey = conversationKey(view.conversation.id);
    // Older conversations have no `app.thread` doc at all (the hook that writes it came later), which used to
    // leave `contextWindow` permanently unknown. Fall back to the thread index's cached `conversationId → botId`.
    const threadBotId =
      (typeof threadDoc?.botId === 'string' ? threadDoc.botId : '') || (this.threads.botIdOf(threadKey) ?? '');
    // `live.generation.message` is a throttled partial that usually has no `usage` yet, and it is removed the
    // moment the run ends — so the durable source is the transcript: the newest assistant entry carries the
    // complete `AssistantMessage`. Order: in-flight partial, newest assistant entry, then the cache.
    const contextTokens = this.rememberContextTokens(threadKey, [
      (live?.generation?.message as { usage?: UsageLike } | undefined)?.usage,
      this.lastEntryUsage(view.entries),
    ]);
    // Window of the model this bot is configured with; unknown stays unfilled so a UI can say "未知".
    const threadBot = threadBotId ? this.store.getBot(threadBotId) : undefined;
    const contextWindow = threadBot
      ? this.models.contextWindow(threadBot.model ?? this.models.defaultModelRef())
      : undefined;
    const queue: QueuedSubmission[] = (inbox?.items ?? [])
      .filter((item) => item && typeof item === 'object' && 'content' in item)
      .map((item) => {
        // The inbox item keeps the entry it will be placed as, so the origin survives queueing: without it
        // the UI cannot tell a bot's receipt from something the user typed.
        const queued: QueuedSubmission = {
          id: String(item.id),
          text: queuedText(item),
          mode: (item.mode === 'steer' ? 'steer' : 'followUp') as 'steer' | 'followUp',
          origin:
            item.entry?.kind === 'app.bot-message'
              ? 'bot'
              : item.entry?.kind === 'app.chat'
                ? 'user'
                : 'system',
        };
        const from = item.entry?.data?.from;
        if (queued.origin === 'bot' && typeof from === 'string' && from) queued.from = from;
        const attachments = queuedAttachments(threadBotId, item);
        if (attachments) queued.attachments = attachments;
        return queued;
      });

    return {
      conversationId: conversationKey(view.conversation.id),
      running: live?.run !== undefined,
      failure: failure ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}` : undefined,
      partial: extractText(live?.generation?.message?.content),
      tools: (live?.tools ?? []).map((tool) => ({
        callId: tool.callId,
        name: tool.name,
        status: tool.status,
        output: tool.output,
      })),
      queue,
      compactions: (live?.compactions ?? []).map((item) => {
        const compaction: CompactionView = {
          id: item.taskId === undefined ? undefined : String(item.taskId),
          trigger: compactionReason(item.trigger),
          blocking: item.blocking === true,
        };
        if (typeof item.attempt === 'number' && Number.isFinite(item.attempt)) compaction.attempt = item.attempt;
        if (typeof item.retry?.at === 'number' && Number.isFinite(item.retry.at)) compaction.retryAt = item.retry.at;
        if (typeof item.retry?.error === 'string' && item.retry.error) compaction.error = item.retry.error;
        return compaction;
      }),
      compactionFailure: live?.compactionFailure
        ? {
            id: live.compactionFailure.taskId === undefined ? undefined : String(live.compactionFailure.taskId),
            trigger: compactionReason(live.compactionFailure.trigger),
            error: typeof live.compactionFailure.error === 'string' ? live.compactionFailure.error : '',
          }
        : null,
      turns: typeof turns === 'number' && Number.isFinite(turns) ? turns : undefined,
      maxTurns: typeof maxTurns === 'number' && maxTurns > 0 ? Math.floor(maxTurns) : undefined,
      contextTokens,
      contextWindow,
    };
  }

  /**
   * Prompt tokens of this conversation's last response, remembered so the value survives the run ending.
   * Sources are tried in order; a usage with all terms missing/zero counts as "not read" and the next one
   * is tried. Every hit refreshes the cache, so an idle conversation keeps showing the last number.
   */
  private rememberContextTokens(
    conversationId: string,
    sources: ReadonlyArray<UsageLike | undefined>,
  ): number | undefined {
    for (const usage of sources) {
      const total = promptTokensOf(usage);
      if (total <= 0) continue;
      // Re-insert so the oldest key is the first to go when the cap is reached.
      this.lastContextTokens.delete(conversationId);
      this.lastContextTokens.set(conversationId, total);
      if (this.lastContextTokens.size > CONTEXT_TOKEN_CACHE_MAX) {
        const oldest = this.lastContextTokens.keys().next().value;
        if (oldest !== undefined) this.lastContextTokens.delete(oldest);
      }
      return total;
    }
    return this.lastContextTokens.get(conversationId);
  }

  /**
   * Usage of the newest assistant message in a context window. `view.entries` is the window (newest ~50),
   * which always contains the reply that just finished, so no full-history scan is needed.
   */
  private lastEntryUsage(entries: readonly EntryRecord[]): UsageLike | undefined {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const record = entries[i];
      // Neither a reset nor a compaction summary carries an assistant message; skip rather than trust kind.
      if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') continue;
      const message = record.model?.[0] as { role?: string; usage?: UsageLike } | undefined;
      if (message?.role !== 'assistant' || !message.usage) continue;
      return message.usage;
    }
    return undefined;
  }

  private toThreadEntry(record: EntryRecord): ThreadEntry | undefined {
    const id = String(record.id);
    const key = `${conversationKey(record.conversationId)}:${id}`;
    if (!this.entryTimes.has(key)) this.entryTimes.set(key, Date.now());
    const ts = this.entryTimes.get(key) ?? 0;
    const base = { id, conversationId: conversationKey(record.conversationId), kind: record.kind, ts, taskId: record.byTaskId ? String(record.byTaskId) : undefined };

    if (record.kind === 'app.note') {
      const data = (record.data ?? {}) as { text?: string };
      return { ...base, role: 'note', text: data.text ?? '' };
    }
    // Structured hand-offs: the model reads the `pi.user` message of the same entry, the UI reads
    // these fields instead of guessing the peer from the text (see toThreadEntry in web).
    if (record.kind === 'app.bot-message') {
      const data = (record.data ?? {}) as {
        from?: string;
        to?: string;
        text?: string;
        direction?: string;
        taskId?: string;
      };
      return {
        ...base,
        role: 'bot-message',
        text: data.text ?? '',
        from: data.from,
        to: data.to,
        direction: data.direction === 'reply' ? 'reply' : data.direction === 'request' ? 'request' : undefined,
        taskId: data.taskId ?? base.taskId,
      };
    }
    if (record.kind === 'app.task-card') {
      const data = (record.data ?? {}) as { taskId?: string; to?: string; title?: string; status?: string };
      return {
        ...base,
        role: 'task-card',
        text: data.title ?? '',
        taskId: data.taskId ?? base.taskId,
        to: data.to,
        status: data.status,
      };
    }
    if (record.kind === 'pi.compaction') {
      // A compaction summary is bookkeeping, not something the user said, so it must not render as a user
      // bubble (it used to, with tens of thousands of characters of raw markdown). The UI shows a hairline
      // that opens the summary on demand; the body stays out of the transcript.
      const summary = cleanCompactionSummary(extractText(record.model?.[0]?.content));
      return { ...base, role: 'divider', kind: 'app.compaction', text: summary };
    }
    if (record.kind === 'pi.reset') {
      // A reset starts a new context; the handoff text, when there is one, rides in its user message.
      const handoff = extractText(record.model?.[0]?.content).trim();
      return { ...base, role: 'divider', text: handoff ? `上下文已重置：${handoff}` : '上下文已重置' };
    }
    const message = record.model?.[0] as { role: string; content?: unknown; toolName?: string } | undefined;
    if (!message) return undefined;
    if (message.role === 'user') {
      const data = (record.data ?? {}) as { text?: string; attachments?: ThreadAttachment[] };
      const attachments = Array.isArray(data.attachments) ? data.attachments : undefined;
      const text = typeof data.text === 'string' && data.text.length > 0 ? data.text : extractText(message.content);
      return { ...base, role: 'user', text, attachments };
    }
    if (message.role === 'assistant') {
      const text = extractText(message.content);
      if (!text.trim()) return undefined;
      return { ...base, role: 'assistant', text };
    }
    if (message.role === 'toolResult') {
      return {
        ...base,
        role: 'tool',
        toolName: message.toolName ?? 'tool',
        text: extractText(message.content).slice(0, 4000),
      };
    }
    return undefined;
  }

  private indexEntry(conversationId: string, record: EntryRecord): void {
    const entry = this.toThreadEntry(record);
    if (!entry) return;
    // Design §7.1: tool results are indexed too, truncated to 2,000 characters and tagged `tool`;
    // thinking is never indexed. `toThreadEntry` already dropped the model's reasoning blocks.
    const text = entry.role === 'tool' ? entry.text.slice(0, 2000) : entry.text;
    if (!text.trim()) return;
    // Design §7.1 also wants compaction summaries searchable, so they get their own kind.
    const kind = record.kind === 'pi.compaction' ? 'summary' : entry.role;
    const thread = this.threadCache.get(conversationId);
    this.memoryIndexQueue.push({
      conversationId,
      entryId: String(record.id),
      botId: thread?.botId ?? '',
      kind,
      ts: entry.ts,
      text,
    });
    this.flushIndexQueue();
  }

  private readonly threadCache = new Map<string, { botId: string }>();
  private readonly memoryIndexQueue: {
    conversationId: string;
    entryId: string;
    botId: string;
    kind: string;
    ts: number;
    text: string;
  }[] = [];
  private flushScheduled = false;

  /** Chunks are indexed outside the view callback: `advance` must never block a commit. */
  private flushIndexQueue(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      const batch = this.memoryIndexQueue.splice(0, this.memoryIndexQueue.length);
      for (const chunk of batch) {
        try {
          if (!chunk.botId) {
            const cached = this.threadCache.get(chunk.conversationId);
            if (cached) chunk.botId = cached.botId;
          }
          this.memoryDb.indexChunk(chunk);
        } catch (error) {
          log.warn('index failed', error);
        }
      }
    }, 50);
  }

  /**
   * One-time disk cleanup for data written during the `team` era (DECISIONS D22/D24). Every rewritten file
   * is copied into `backup/` first; nothing is merged and no old key is kept as a fallback:
   *
   *   - `groups.yaml`: the `teams:` section is gone (a group is only a sidebar folder now).
   *   - `bots/<id>/bot.yaml`: the `team:` key is gone.
   *   - `plugins.yaml`: the `team-comm` plugin is now `bot-comm`.
   *
   * Idempotent (a second start finds nothing to rewrite) and never fatal: a failure only warns.
   */
  private migrateLegacyConfig(): void {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(PATHS.data, 'backup', `teams-config-${stamp}`);
    const backup = (file: string, name: string): void => {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(file, path.join(backupDir, name));
    };
    try {
      const groupsRaw = readYaml<unknown>(PATHS.groups, undefined);
      if (groupsRaw && typeof groupsRaw === 'object' && !Array.isArray(groupsRaw) && 'teams' in groupsRaw) {
        const raw = groupsRaw as Record<string, unknown>;
        if (raw.groups !== undefined && !Array.isArray(raw.groups)) {
          // `groups` in a shape we do not understand: leave the file alone rather than clear the user's list.
          log.warn('groups.yaml: groups is not a list, legacy teams section left in place');
        } else {
          backup(PATHS.groups, path.basename(PATHS.groups));
          // Only the legacy section goes; every other top-level key (`version`, …) is written back as is.
          delete raw.teams;
          writeYaml(PATHS.groups, raw);
          log.info('groups.yaml: legacy teams section backed up and removed');
        }
      }

      for (const id of this.store.listBots().map((bot) => bot.id)) {
        const file = path.join(PATHS.bots, id, 'bot.yaml');
        const raw = readYaml<Record<string, unknown> | undefined>(file, undefined);
        if (!raw || typeof raw !== 'object' || !('team' in raw)) continue;
        backup(file, `bot-${id}${path.extname(file)}`);
        delete raw.team;
        writeYaml(file, raw);
        log.info(`bots/${id}/bot.yaml: legacy team key backed up and removed`);
      }

      const plugins = loadPluginsFile();
      if ('team-comm' in plugins) {
        // The real file is `plugins.json`; the backup keeps that name so it can be read back as is.
        backup(PATHS.plugins, path.basename(PATHS.plugins));
        const next = { ...plugins, 'bot-comm': plugins['team-comm'] as typeof plugins[string] };
        delete (next as Record<string, unknown>)['team-comm'];
        savePluginsFile(next);
        log.info(`${path.basename(PATHS.plugins)}: team-comm renamed to bot-comm (backup kept)`);
      }
    } catch (error) {
      log.warn('legacy team config migration failed', error);
    }
  }

  /**
   * The `teams/` tree is dead data (DECISIONS D22/D24). Copy it into `backup/teams-<timestamp>/` and delete
   * it; the contents are never read or merged. Idempotent (no directory, nothing to do) and never fatal.
   * The path is built here because `PATHS.teams` is gone: nothing else may point at it any more.
   */
  private migrateLegacyTeamsDir(): void {
    const legacy = path.join(DATA_DIR, 'teams');
    try {
      if (!fs.existsSync(legacy)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(PATHS.data, 'backup', `teams-${stamp}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(legacy, target, { recursive: true });
      fs.rmSync(legacy, { recursive: true, force: true });
      log.info(`legacy teams/ backed up to ${target} and removed`);
    } catch (error) {
      log.warn('legacy teams/ backup failed', error);
    }
  }

  private async reindexThreads(): Promise<void> {
    const threads = await this.threads.threads();
    for (const thread of threads) {
      this.threadCache.set(thread.conversationId, { botId: thread.botId });
      this.subscribe(thread.conversationId);
    }
    log.info(`observing ${threads.length} thread(s)`);
  }

  // ------------------------------------------------------------------ tasks
  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    // 平级协作：任何 Bot 都能给任何 Bot 派活，没有权限层级。
    const { bot: fromBot } = await this.whoIs(input.fromConversationId);
    const target = this.store.getBot(input.toBotId);
    if (!target) {
      const candidates = this.store.listBots().map((bot) => bot.id);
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
    const thread = await this.harness.snapshot(AppThread, conversationIdOf(input.fromConversationId), ctx);
    const depth = (thread?.depth ?? 0) + 1;
    // `runtime.maxDepth` / `runtime.concurrency` are global-only settings (`overridable: false`), so the setting
    // wins and the per-bot fields are only a fallback for a value the settings layer cannot read.
    const maxDepth = configured(
      'runtime.maxDepth',
      Math.min(fromBot.maxDepth ?? DEFAULTS.maxDepth, target.maxDepth ?? DEFAULTS.maxDepth),
      1,
    );
    if (depth > maxDepth) {
      return { ok: false, message: `委派层数超过上限（${maxDepth}）。请自己完成，或把任务拆小后派给其他 Bot。` };
    }
    const running = this.db.countRunning(target.id);
    const limit = configured('runtime.concurrency', target.concurrency ?? DEFAULTS.concurrency, 1);
    if (running >= limit) {
      return { ok: false, message: `${target.id} 已经有 ${running} 个任务在跑（并发上限 ${limit}）。稍后再派，或先取消一个。` };
    }

    const taskId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const board: BoardTask = {
      id: taskId,
      title: input.title,
      spec: input.spec,
      priority: input.priority ?? 'normal',
      status: 'queued',
      fromBotId: fromBot.id,
      fromConversationId: input.fromConversationId,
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
    this.db.upsertTask(board);
    this.events.publish({ type: 'task', data: board });

    // The wall clock is the executor's working budget, so it follows the executor's settings
    // (`runtime.taskTimeoutMin`), not whoever dispatched the task.
    const assignedTimeout = Number(settings['runtime.taskTimeoutMin']);
    const assignmentInput: AssignmentInput = {
      taskId,
      title: input.title,
      spec: input.spec,
      fromBotId: fromBot.id,
      fromConversationId: input.fromConversationId,
      timeoutMin: Number.isFinite(assignedTimeout) && assignedTimeout > 0 ? assignedTimeout : DEFAULTS.taskTimeoutMin,
    };

    try {
      const runtimeTaskId = await this.harness.commit(async (tx) => {
        const id = await tx.createTask(this.assignmentTask, assignmentInput, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(input.fromConversationId),
          background: true,
        });
        return String(id);
      }, ctx);
      this.db.upsertTask({ ...board, runtimeTaskId, status: 'running', progress: '已派发，等待接单', updatedAt: Date.now() });
    } catch (error) {
      this.db.upsertTask({
        ...board,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: Date.now(),
      });
      return { ok: false, message: `派发失败：${error instanceof Error ? error.message : String(error)}` };
    }

    // A task card in the delegator's thread so the hand-off is visible in the transcript. The
    // executor needs no card of its own: it runs on the spec as its user message.
    const delegator = await this.harness.conversation(conversationIdOf(input.fromConversationId), ctx);
    await delegator?.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.task-card',
          data: {
            taskId,
            to: target.id,
            title: input.title,
            status: this.db.getTask(taskId)?.status ?? 'queued',
          },
        },
      },
      ctx,
    );

    return {
      ok: true,
      message: `任务 #${taskId} 已派给 ${target.id}（「${input.title}」）。完成或失败时会自动回到这个会话，你可以继续做别的事。`,
      task: this.db.getTask(taskId),
    };
  }

  async messageTask(input: { taskId: string; text: string; mode: 'steer' | 'followUp' | 'interrupt'; fromBotId: string }): Promise<{ ok: boolean; message: string }> {
    const task = this.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') {
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），如需继续请新建任务。` };
    }
    if (!task.conversationId) {
      return { ok: false, message: `任务 #${task.id} 还没开始执行，稍后再试。` };
    }
    const conversation = await this.harness.conversation(conversationIdOf(task.conversationId), ctx);
    if (!conversation) return { ok: false, message: '任务会话不存在' };
    // Same reason as `sendUserMessage`: this conversation was opened by id, not handed out by `ensureDmThread`.
    await this.threads.ensureMaxTurns(task.conversationId);

    // The task runs in the bot's chat dm, which the user and the other bots share, so an interrupt must not
    // abort it: `Conversation.abort()` withdraws every queued input and would cut off the user's own run.
    // Withdraw only this task's hand-off while it is still queued. Once placed it cannot be withdrawn, so the
    // new text steers the run (and queues behind it when a steer is refused between tool rounds).
    if (input.mode === 'interrupt') {
      // `submissionByRequest` is a `Tx` read, not a `Harness` method: look the hand-off up in a read-only commit
      // (no writes before it, so no `ReadAfterWrite`), then withdraw it through `Harness.abortSubmission`.
      const conversationId = conversationIdOf(task.conversationId);
      const handoffId = await this.harness.commit(async (tx) => {
        const record = await tx.submissionByRequest(conversationId, `assign:${task.id}`);
        // Only a queued hand-off is worth withdrawing; a placed one is answered `already_placed` below.
        return record?.status === 'queued' ? record.id : undefined;
      }, ctx);
      const outcome = handoffId ? await this.harness.abortSubmission(handoffId, ctx, conversationId) : 'not_found';
      const withdrawn = outcome === 'aborted';
      const mode = withdrawn ? 'followUp' : 'steer';
      const { submission, used } = await this.admitTaskMessage(conversation, input, mode, ctx);
      this.updateTaskProgress(task.id, withdrawn ? '收到改口指令（原派发已撤回）' : '收到改口指令（干预执行中）');
      return {
        ok: true,
        message: withdrawn
          ? `已撤回任务 #${task.id} 排队中的派发（原指令未执行），新指令已投递（submission ${submission.id}）。注意：该任务会以「未完成」收尾。`
          : used === 'steer'
            ? `无法中断已开始的执行，已改为干预：任务 #${task.id} 会在当前工具轮结束后看到新指令（submission ${submission.id}）。`
            : `无法中断已开始的执行，已改为补充要求：任务 #${task.id} 当前轮次结束后再处理（submission ${submission.id}）。`,
      };
    }

    const { submission } = await this.admitTaskMessage(
      conversation,
      input,
      input.mode === 'followUp' ? 'followUp' : 'steer',
      ctx,
    );
    this.updateTaskProgress(task.id, input.mode === 'steer' ? '收到改口指令' : '收到补充要求');
    return {
      ok: true,
      message: `已投递到任务 #${task.id}（${input.mode}，submission ${submission.id}）。${
        input.mode === 'steer' ? '它会在当前工具轮结束后看到。' : ''
      }`,
    };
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
  ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }> {
    const send = (whenBusy: 'steer' | 'followUp') =>
      conversation.submit(
        {
          type: 'input',
          content: input.text,
          whenBusy,
          // Structured hand-off so the executor sees the bot-message card, same shape as sendBotMessage.
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: this.db.getTask(input.taskId)?.toBotId ?? '',
              text: input.text,
              direction: 'request',
              taskId: input.taskId,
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
    const task = this.db.getTask(input.taskId);
    if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
    // A finished task is history: cancelling it again must not overwrite its result or final status.
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'timeout') {
      return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），不能再取消。` };
    }
    if (!task.runtimeTaskId) {
      this.db.upsertTask({ ...task, status: 'cancelled', progress: '已取消（未启动）', updatedAt: Date.now(), completedAt: Date.now() });
      return { ok: true, message: `任务 #${task.id} 已在排队阶段取消。` };
    }
    await this.harness.abortTask(Number(task.runtimeTaskId) as TaskId, ctx);
    this.db.upsertTask({
      ...task,
      status: 'cancelled',
      progress: input.reason ? `已取消：${input.reason}` : '已取消',
      updatedAt: Date.now(),
      completedAt: Date.now(),
    });
    this.events.publish({ type: 'task', data: this.db.getTask(task.id)! });
    return { ok: true, message: `任务 #${task.id} 已中止。` };
  }

  updateTaskProgress(taskId: string, progress: string): void {
    const task = this.db.getTask(taskId);
    if (!task) return;
    const next = this.db.upsertTask({ ...task, progress, updatedAt: Date.now() });
    this.events.publish({ type: 'task', data: next });
  }

  async sendBotMessage(input: { fromBotId: string; toBotId: string; text: string; mode: 'steer' | 'followUp' }): Promise<{ ok: boolean; message: string }> {
    const target = this.store.getBot(input.toBotId);
    if (!target) return { ok: false, message: `未知 Bot「${input.toBotId}」` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    const conversation = await this.threads.ensureDmThread(target.id);
    await conversation.submit(
      {
        type: 'input',
        content: `[来自 ${input.fromBotId} 的消息]\n${input.text}`,
        whenBusy: input.mode,
        entry: {
          kind: 'app.bot-message',
          data: {
            from: input.fromBotId,
            to: target.id,
            text: input.text,
            direction: 'request',
          },
        },
      },
      ctx,
    );
    return { ok: true, message: `已发送给 ${target.id}。` };
  }

  async reportToUser(input: { fromBotId: string; conversationId: string; text: string }): Promise<void> {
    const bot = this.store.getBot(input.fromBotId);
    if (!bot) return;
    const dm = await this.threads.ensureDmThread(bot.id);
    await dm.submit({ type: 'write', entry: { kind: 'app.note', data: { text: input.text, level: 'info' } } }, ctx);
    if (conversationKey(dm.id) !== input.conversationId) {
      const current = await this.harness.conversation(conversationIdOf(input.conversationId), ctx);
      await current?.submit({ type: 'write', entry: { kind: 'app.note', data: { text: input.text, level: 'info' } } }, ctx);
    }
  }

  // -------------------------------------------------------------- security
  async evaluateCall(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<{ decision: 'allow' | 'ask' | 'deny'; capability: string; reason: string }> {
    const { bot } = await this.whoIs(input.conversationId);
    const policy = loadSecurityPolicy();
    const { rules, dangerousPatterns } = effectiveRules(policy, bot.security);
    const root = this.store.resolveCwd(bot);

    const { capability, reason } = this.capabilityOf(input.tool, input.args, root, botUploadsDir(bot.id), dangerousPatterns);
    if (!capability) return { decision: 'allow', capability: 'none', reason: '' };

    // Bot-level "不审批": skip the ask, keep an explicit deny.
    let decision = rules[capability];
    if (bot.approvalMode === 'off' && decision === 'ask') decision = 'allow';
    if (decision !== 'allow') {
      this.db.audit({
        botId: bot.id,
        conversationId: input.conversationId,
        taskId: input.taskId,
        tool: input.tool,
        capability,
        decision,
        detail: reason,
      });
    }
    return { decision: decision ?? 'ask', capability, reason: reason || capability };
  }

  private capabilityOf(
    tool: string,
    args: Record<string, unknown>,
    root: string,
    uploads: string,
    dangerousPatterns: string[],
  ): { capability: Capability | undefined; reason: string } {
    const pathArg = typeof args.path === 'string' ? args.path : undefined;

    if (FS_READ_TOOLS.has(tool) || FS_WRITE_TOOLS.has(tool)) {
      const target = pathArg ? path.resolve(root, pathArg) : root;
      const inWorkspace = isInside(root, target, realpathOf);
      // Pasted files live outside the workspace. Reading them is the point of attaching them.
      const inUploads = FS_READ_TOOLS.has(tool) && isInside(uploads, target, realpathOf);
      const inside = inWorkspace || inUploads;
      const prefix = FS_WRITE_TOOLS.has(tool) ? 'fs.write' : 'fs.read';
      return {
        capability: `${prefix}.${inside ? 'inside' : 'outside'}` as Capability,
        reason: `${tool} ${target}${inside ? '（工作区内）' : '（工作区外）'}`,
      };
    }

    if (SHELL_TOOLS.has(tool)) {
      const command = typeof args.command === 'string' ? args.command : '';
      if (isDangerousCommand(command, dangerousPatterns)) {
        return { capability: 'shell.dangerous', reason: `危险命令：${command.slice(0, 160)}` };
      }
      return { capability: 'shell', reason: `执行命令：${command.slice(0, 160)}` };
    }

    if (NETWORK_TOOLS.has(tool) || tool.startsWith('mcp__')) {
      return { capability: 'network', reason: `${tool} ${String(args.url ?? args.query ?? '')}`.slice(0, 160) };
    }

    if (BOT_TOOLS.has(tool)) {
      return { capability: 'bot.message', reason: `${tool} → ${String(args.to ?? args.taskId ?? '')}` };
    }

    if ((tool === 'memory' || tool === 'memory_files') && (args.scope ?? 'bot') === 'user') {
      const action = String(args.action ?? 'view');
      if (action === 'view' || action === 'list' || action === 'read') return { capability: undefined, reason: '' };
      return { capability: 'memory.write.user', reason: '写入全局 USER.md' };
    }

    return { capability: undefined, reason: '' };
  }

  async requestApproval(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    reason: string;
  }): Promise<boolean> {
    const { bot } = await this.whoIs(input.conversationId);
    const rememberKey = `${bot.id}:${input.capability}`;
    if (this.alwaysAllow.has(rememberKey)) return true;

    const id = `ap${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const approval: ApprovalRequest = {
      id,
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: input.capability,
      args: input.args,
      reason: input.reason,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.db.createApproval(approval);
    this.events.publish({ type: 'approval', data: approval });

    const policy = loadSecurityPolicy();
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(id)) {
          this.db.decideApproval(id, 'expired', 'timeout');
          this.events.publish({ type: 'approval_resolved', data: { id, status: 'expired' } });
          resolve(false);
        }
      }, Math.max(policy.askTimeoutSec, 5) * 1000);
      this.pendingApprovals.set(id, (value) => {
        clearTimeout(timer);
        this.pendingApprovals.delete(id);
        resolve(value);
      });
    });

    this.db.audit({
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: input.capability,
      decision: approved ? 'allowed' : 'denied',
      detail: input.reason,
    });
    return approved;
  }

  decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): ApprovalRequest | undefined {
    const pending = this.db.getApproval(id);
    if (!pending || pending.status !== 'pending') return pending;
    if (decision === 'always') {
      this.alwaysAllow.add(`${pending.botId}:${pending.capability}`);
      this.rememberAllow(pending.botId, pending.capability);
    }
    const status = decision === 'deny' ? 'denied' : 'allowed';
    const updated = this.db.decideApproval(id, status, decision === 'always' ? 'always' : 'user');
    this.pendingApprovals.get(id)?.(decision !== 'deny');
    this.events.publish({ type: 'approval_resolved', data: { id, status } });
    return updated;
  }

  listApprovals(status?: string): ApprovalRequest[] {
    return this.db.listApprovals(status);
  }

  /** Decline prompts that are holding a run open, so abort can reach idle. */
  private releaseApprovals(conversationId: string): void {
    for (const approval of this.listApprovals('pending')) {
      if (approval.conversationId === conversationId) this.decideApproval(approval.id, 'deny');
    }
  }

  /** "始终允许" is a bot rule, so it survives a restart and applies to every chat of this bot. */
  private rememberAllow(botId: string, capability: string): void {
    if (!CAPABILITIES.includes(capability as Capability)) return;
    const bot = this.store.getBot(botId);
    if (!bot) return;
    const rules = { ...(bot.security?.rules ?? {}), [capability]: 'allow' as const };
    this.store.saveBot({ ...bot, security: { ...bot.security, rules } });
  }

  /** The schema default, used only when no model ref can be resolved at all (gate fails open elsewhere). */
  private compactionTriggerDefault(): number {
    const fallback = Number(getSpec('compaction.triggerTokens')?.default ?? 400_000);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 400_000;
  }

  /**
   * The harness' single compaction policy.
   *
   * `reserveTokens` is "how much room the context must leave", so the user-facing trigger ("compact once
   * this many tokens accumulate") is its complement: `reserve = window - trigger`. The base library keys
   * `modelOverrides` by the exact `"<provider>/<modelId>"` of the agent's model ref, so each model a bot names gets
   * its own entry, built from that model's own threshold (`triggerTokensForModel`: the per-model table, else
   * the global value — never a bot-level setting, since a bot's model can change). A model no bot names
   * falls back to the most conservative entry we know, or to the legacy reserve when nothing is known.
   */
  private compactionSettings(): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
    backgroundTokens: number;
    modelOverrides: Record<string, { reserveTokens: number }>;
  } {
    const bots = this.store.listBots();
    // One policy for the harness: the global block as stored. Per-model thresholds below turn the
    // user-facing `triggerTokens` into the reserve the base library wants; there is no bot level any more.
    const global = loadCompactionSettings();

    const perModel = new Map<string, { window: number; trigger: number }>();
    for (const bot of bots) {
      const ref = bot.model ?? this.models.defaultModelRef();
      if (!ref) continue;
      const window = this.models.contextWindow(ref);
      // Unknown window: no guess, the global fallback covers it.
      if (!window || window <= 0) continue;
      const key = `${ref.provider}/${ref.modelId}`;
      if (perModel.has(key)) continue; // already seen: the trigger belongs to the model, not the bot
      perModel.set(key, { window, trigger: triggerTokensForModel(key) });
    }

    const modelOverrides: Record<string, { reserveTokens: number }> = {};
    for (const [key, entry] of perModel) {
      modelOverrides[key] = { reserveTokens: reserveFromTrigger(entry.trigger, entry.window) };
    }

    const known = [...perModel.values()];
    const reserveTokens =
      known.length > 0
        ? reserveFromTrigger(
            Math.min(...known.map((entry) => entry.trigger)),
            Math.min(...known.map((entry) => entry.window)),
          )
        : global.reserveTokens;

    return { ...global, reserveTokens, modelOverrides };
  }

  /**
   * Gate a threshold compaction for this bot. Overflow and manual compaction do not come here:
   * a full window still has to compact, and a hand compact is explicit.
   * Unknown window or a failed read fails open, so a gate bug cannot trap a conversation.
   */
  async allowThresholdCompaction(conversationId: string): Promise<boolean> {
    try {
      const { bot } = await this.whoIs(conversationId);
      const policy = loadCompactionSettings();
      if (!policy.enabled) return false;
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return true;
      const view = await conversation.context(ctx);
      const modelRef = bot.model ?? this.models.defaultModelRef();
      const window = this.models.contextWindow(modelRef);
      if (!window) return true;
      const tokens = estimateTokens(view.messages);
      if (tokens <= 0) return true;
      // Same line the harness used to decide: the current model's own threshold, capped at 90% of its window.
      const trigger = modelRef ? triggerTokensForModel(`${modelRef.provider}/${modelRef.modelId}`) : this.compactionTriggerDefault();
      const capped = Math.min(trigger, Math.floor(window * 0.9));
      if (tokens > capped) return true;
      // Below the line by `backgroundTokens`: let a background compaction start early.
      if (policy.backgroundTokens > 0 && tokens > capped - policy.backgroundTokens) return true;
      return false;
    } catch (error) {
      log.warn('compaction gate failed open', error);
      return true;
    }
  }

  // ---------------------------------------------------------------- memory
  async memoryView(input: { conversationId: string; scope: MemoryScope }) {
    const { bot } = await this.whoIs(input.conversationId);
    return this.memory.read(input.scope, bot);
  }

  async searchMemory(input: {
    conversationId: string;
    query: string;
    scope: 'all' | 'memory' | 'conversations';
    limit?: number;
    /** Only hits newer than this (epoch ms), from `memory_search`'s `since`. */
    since?: number;
  }): Promise<string> {
    const { bot } = await this.whoIs(input.conversationId);
    const query = input.query.trim();
    if (!query) return '请给出检索关键词。';
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 30);
    const parts: string[] = [];

    if (input.scope !== 'conversations') {
      const memoryHits = this.searchMemoryDocs(query, bot, limit, input.since);
      if (memoryHits.length > 0) parts.push(`【记忆文件】\n${memoryHits.join('\n')}`);
    }
    if (input.scope !== 'memory') {
      const hits = this.searchChunks(query, bot, limit, input.since);
      if (hits.length > 0) parts.push(`【历史会话】\n${hits.join('\n')}`);
    }
    return parts.length > 0 ? parts.join('\n\n') : `没有找到与「${query}」相关的记忆。`;
  }

  private searchMemoryDocs(query: string, bot: BotConfig, limit: number, since?: number): string[] {
    const owners: { scope: string; owner: string }[] = [
      { scope: 'user', owner: 'global' },
      { scope: 'bot', owner: bot.id },
    ];
    return this.memoryDb
      .searchDocs(query, owners, limit, since)
      .map((hit) => `· [${hit.scope}] ${path.basename(hit.path)}\n  ${hit.text.slice(0, 300).replace(/\n/g, ' ')}`);
  }

  private searchChunks(query: string, bot: BotConfig, limit: number, since?: number): string[] {
    const scopes = [bot.id];
    return this.memoryDb
      .searchChunks(query, scopes, limit, since)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map((hit) => `· [会话 ${hit.conversationId}] ${hit.text.slice(0, 400).replace(/\n/g, ' ')}`);
  }

  /** Expand a search hit: a window of another conversation's transcript around one entry. */
  async sessionRead(input: {
    conversationId: string;
    targetConversationId: string;
    aroundEntryId?: string;
    window: number;
  }): Promise<string> {
    if (!input.targetConversationId) return '需要 conversationId。';
    const { bot } = await this.whoIs(input.conversationId);
    const thread = await this.threads.thread(input.targetConversationId);
    if (!thread) return `会话 ${input.targetConversationId} 不在可访问范围内。`;
    if (thread.botId !== bot.id) return '这个会话不属于你，无法读取。';
    const entries = await this.transcript(input.targetConversationId, 400);
    const anchor = input.aroundEntryId ? entries.findIndex((entry) => entry.id === input.aroundEntryId) : entries.length - 1;
    if (anchor < 0) return '没有找到该条目。';
    const half = Math.floor(input.window / 2);
    const slice = entries.slice(Math.max(0, anchor - half), Math.min(entries.length, anchor + half + 1));
    return slice.map((entry) => `[${entry.role}${entry.toolName ? `:${entry.toolName}` : ''}] ${entry.text.slice(0, 800)}`).join('\n\n');
  }

  listSkills(botId: string): { name: string; description: string }[] {
    const dir = botSkillsDir(botId);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const file = path.join(dir, entry.name, 'SKILL.md');
        if (!fs.existsSync(file)) return [];
        const head = fs.readFileSync(file, 'utf-8').split('\n').slice(0, 15).join(' ');
        return [{ name: entry.name, description: /description:\s*(.+)/.exec(head)?.[1]?.trim() ?? '' }];
      });
  }

  readSkill(botId: string, name: string): string {
    const file = path.join(botSkillsDir(botId), path.basename(name), 'SKILL.md');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  }

  // ---------------------------------------------------------------- status
  botStatuses(): Record<string, 'idle' | 'busy'> {
    const statuses: Record<string, 'idle' | 'busy'> = {};
    for (const bot of this.store.listBots()) {
      statuses[bot.id] = this.db.countRunning(bot.id) > 0 ? 'busy' : 'idle';
    }
    return statuses;
  }

  get harnessInstance(): Harness {
    return this.harness;
  }

  async tasks(): Promise<BoardTask[]> {
    return this.db.listTasks({ limit: 500 });
  }

  ensureHome(botId: string): string {
    const dir = this.store.resolveCwd(this.store.requireBot(botId));
    ensureDir(dir);
    return dir;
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

function queuedText(item: { content?: unknown; entry?: { data?: { text?: unknown } } }): string {
  const shown = item.entry?.data?.text;
  if (typeof shown === 'string' && shown.trim()) return shown;
  const full = extractText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  return at >= 0 ? full.slice(0, at) : full;
}

/** One listing line `modelContent` appends per saved attachment: `- 图片 name（mime，size）：path`. */
const QUEUED_FILE_LINE = /^-\s*(图片|文件)\s+(.+?)（([^，]+)，([^）]+)）：(.+)$/;

/** Basename only, same rule as `resolveUpload`: no separators, no `.`/`..`, nothing escaping the uploads dir. */
function storedNameOf(filePath: string): string | undefined {
  const name = path.basename(filePath.trim());
  if (!name || name === '.' || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined;
  return name;
}

/**
 * Text parts only. `extractText` renders image parts as `[image]`, which would be glued onto the last listed
 * path when the content carries the inline base64 parts.
 */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return extractText(content);
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('');
}

/**
 * Thumbnails of a queued input's images. The paths are read back out of the attachment note in the full model
 * content (`queuedText` is truncated for display and has no paths); the inline base64 parts are never forwarded,
 * because the queue travels over SSE.
 */
export function queuedAttachments(botId: string, item: { content?: unknown }): ThreadAttachment[] | undefined {
  if (!botId) return undefined;
  const full = contentText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return undefined;
  const found: ThreadAttachment[] = [];
  for (const line of full.slice(at).split('\n')) {
    const match = QUEUED_FILE_LINE.exec(line.trim());
    if (!match || match[1] !== '图片') continue;
    const storedName = storedNameOf(match[5] ?? '');
    if (!storedName) continue;
    found.push({
      name: (match[2] ?? '').trim() || storedName,
      kind: 'image',
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    });
  }
  return found.length > 0 ? found : undefined;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (typeof content === 'object' && !Array.isArray(content)) {
    if ('text' in (content as any) && typeof (content as any).text === 'string') {
      return (content as any).text;
    }
    return '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text?: string } => typeof part === 'object' && part !== null)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? '[image]' : ''))
    .join('');
}
