import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context, JsonValue } from '@earendil-works/chord';
import { Harness, createRegistry, InboxDoc, LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, ConversationView, Cursor, EntryId, EntryRecord, EnvTarget, Extension, SubmissionDraft, SubmissionId, TaskId, Tx } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS, ensureDir } from '../config.js';
import { ATTACHMENT_GUIDE_TEXT, ATTACHMENT_NOTE_MARK, displayMessage, modelContent, resolveUpload, storeAttachments } from '../attachments.js';
import type { IncomingFile, UserContent } from '../attachments.js';
import {
  BOT_FILE_REMOVED_KIND,
  OutboundFileError,
  auditDetail,
  botFileRemovedSubmission,
  botFileSubmission,
  describeDelivery,
  parseBotFileRemoved,
  prepareOutboundFile,
  prepareOutboundBytes,
  removeQuietly,
  roundUsage,
} from '../outbound-files.js';
import type { OutboundCode, OutboundDelivery, OutboundSourceBytes, RoundUsage } from '../outbound-files.js';
import { UploadsGc, invalidateUploadsIndex, parseUploadUrl, uploadsUsage } from '../uploads-gc.js';
import type { UploadsGcResult, UploadsUsage } from '../uploads-gc.js';
import { BotDb } from '../db.js';
import type { ApprovalRequest } from '../db.js';
import { bootWorkItems } from './work-items-boot.js';
import { backupDatabases } from '../cli/upgrade-guard.js';
import {
  LIVE_HARNESS_STATES,
  WORK_ITEM_TRASH_RETENTION_DAYS,
  moveWorkItemsToTrash,
  pruneWorkItemTrash,
  selectWorkItemTrashCandidates,
} from './retention-trash.js';
import type { WorkItemRetentionResult } from './retention-trash.js';
import { DomainStore } from '../domain/store.js';
import {
  collapseWhitespace,
  findSkill,
  readSkill as readSkillBody,
  readSkillHelper,
  skillFileListing,
  skillRootPaths,
} from '../domain/skills.js';
import type { Skill, SkillCatalog, SkillFileListing, SkillFileReadResult, SkillReadResult } from '../domain/skills.js';
import { skillIndexCache } from '../domain/skills-cache.js';
import { savePrivateSkill } from '../domain/skill-save.js';
import type { SkillSaveInput, SkillSaveResult } from '../domain/skill-save.js';
import { loadCompactionSettings, reserveFromTrigger, saveCompactionSettings } from '../domain/compaction.js';
import type { CompactionPolicy } from '../domain/compaction.js';
import { getSpec, triggerTokensForModel, writeBotOverrides, writeGlobalSettings, writeModelCompaction } from '../domain/settings.js';
import { savePluginsFile, resolvePluginIds } from '../domain/plugins.js';
import type { PluginsFile } from '../domain/plugins.js';
import { saveSecurityPolicy } from '../domain/security.js';
import type { SecurityPolicy } from '../domain/security.js';
import { getEnvironment, type EnvironmentHostKeyRecord } from '../domain/environments.js';
import { renderPrompt } from '../prompts/render.js';
import type { BotConfig, BoardTask, GlobalChange, ScheduledTask, ScheduledTaskRun, SubagentRun, TaskStatus } from '../domain/types.js';
import type {
  WorkDecision,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkProgressKind,
} from '../domain/types.js';
import { describeSchedule } from '../domain/cron.js';
import { executionConversationId, WORK_PROGRESS_KINDS } from '../domain/types.js';
import { PLUGIN_META, buildExtensions } from '../plugins/index.js';
import { closeAllMcpClients, initMcp } from '../plugins/mcp.js';
import { MemoryStore } from '../memory/store.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { createDmDistillTask, createMemoryDistillTask, dmDistillStateKey, distillStateKey } from '../memory/distill.js';
import { CHUNKS_PER_CONVERSATION, MemoryDb } from '../memory/db.js';
import {
  appendJournalLine,
  journalDayOfPath,
  journalHitLine,
  journalWithinWindow,
} from '../memory/journal.js';
import type { MemoryScope } from '../memory/store.js';
import { createLogger } from '../log.js';
import { createApprovals } from './approvals.js';
import type { ApprovalInput, Decision, EvaluationInput } from './approvals.js';
import { createMigrations } from './migrations.js';
import { AppThread } from './docs.js';
import { threadIndexBotId, threadIndexRows } from './thread-index.js';
import type { ThreadDoc } from './docs.js';
import { buildConversationEnv, resolveConversationEnvId } from './conversation-env.js';
import { EventBus } from './events.js';
import { SchedulerService, shouldDeliverRunResult, type CreateScheduledTaskInput, type ScheduledRunDelivery, type UpdateScheduledTaskPatch } from './scheduler.js';
import { EnvironmentsPool } from './environments-pool.js';
import { WorkService, stopAllMessage, toStopAllSubagent, toStopAllTask } from './work.js';
import type { StopAllFailure, StopAllLeft, StopAllPreview, StopAllResult } from './work.js';
import type { StaleRunningReport } from './stale-work.js';
import { createSubagentTask } from './subagent.js';
import { conversationIdOf, conversationKey, entryIdOf } from './ids.js';
import { ModelManager, NoModelConfiguredError } from './models.js';
import type { PluginServices } from './services.js';
import { ThreadService } from './threads.js';
import type { ThreadSummary } from './threads.js';
import { createAssignmentResumeTask, createAssignmentTask } from './assignment.js';
import { assignRequestId, isHandoffRequest, reportExhaustedRequestId, scheduledReportRequestId } from './work-ids.js';
import { stampOpenColumns } from './work-status.js';
import { SCHED_NOTIFY_PREFIX, SCHED_REPORT_PREFIX } from './work-ids.js';
import {
  batchFlushCandidates,
  claimFirstDelivery,
  createDeliveryLedger,
  createReceiptRecordLookup,
  exhaustReceiptsByRequestId,
  flushRowsByReceiptId,
  markReceiptExhausted,
  readReceiptState,
  receiptForMerge,
  retryBaseOf,
  setNextReceiptCheck,
  stampDelivered,
  toReceiptRecord,
  waiveReceipts,
  type DeliveryLedger,
} from './delivery-ledger.js';
import { batchFlushAt, isMergeable } from './delivery-batch.js';
import {
  batchReceiptInput,
  createBatchFlusher,
  singleReceiptInput,
  type BatchFlushRow,
  type BatchFlusher,
  type BatchSubmitRequest,
  type BatchTextResult,
} from './delivery-batch-flush.js';
import { createReceiptSweep, nextReceiptCheckAt, type ReceiptSweep } from './delivery-sweep.js';
import { setWorkItemProgress } from './work-items-mutate.js';
import { receiptCopyOf, createWorkDeliveryPorts, type WorkDeliveryShapes } from './work-delivery.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { defineWorkTask, type WorkDelivery, type WorkDeliveryPorts, type WorkTask } from './work-task.js';
import { acquireRuntimeLock, isStorageFailure, markSelfRestart, recentSelfRestart } from './runtime-lock.js';
import type { RuntimeLock } from './runtime-lock.js';

const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/** Pid file for the single owner of `runtime.db` (see `runtime-lock.ts`). */
const RUNTIME_LOCK = path.join(PATHS.data, '.runtime.lock');
/** Timestamp of the last self-restart, so a permanently failing storage does not become a restart storm. */
const RESTART_GUARD = path.join(PATHS.data, '.runtime-restart');

import type { LiveStateView, ThreadAttachment, ThreadEntry, ThreadListener } from './live-view.js';
import { contextTokensOfEntries, countsAsUnread, createLiveView, QUEUED_FILE_LINE } from './live-view.js';


export type {
  CompactionFailureView,
  CompactionView,
  LiveStateView,
  QueuedSubmission,
  ThreadAttachment,
  ThreadEntry,
  ThreadListener,
} from './live-view.js';

import { ThreadQuery, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT, TRANSCRIPT_MAX_PAGES, TRANSCRIPT_PAGE } from './thread-query.js';
import type { HistoryPage, TopicsResult } from './thread-query.js';
export { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, TOPIC_PAGE, TOPIC_MAX_RECORDS, TRANSCRIPT_LIMIT } from './thread-query.js';
export type { HistoryPage, Topic, TopicsResult } from './thread-query.js';


/** Board rows in these states are history: they must never set a dispatch depth (same four as assignment.ts). */

/** 未读徽标的扫描粒度与页数上限：新到旧翻页，凑够 `limit` 条「有效回复」就停（见 `dmActivities`）。 */
const UNREAD_SCAN_PAGE = 100;
const UNREAD_SCAN_PAGES = 2;
/** `send_file` 的单轮配额扫描：新到旧翻页，遇到本轮开头的用户输入就停（见 `currentRoundUsage`）。 */
const SEND_FILE_ROUND_SCAN_PAGE = 100;
const SEND_FILE_ROUND_SCAN_PAGES = 5;

/**
 * Deletion's reference scan (D115): a page of entries at a time, newest first, capped like every other unbounded
 * scan in this file. 50 × 200 = 10,000 entries is far above the longest real conversation and still a few
 * hundred milliseconds of sqlite reading; a conversation longer than that loses *only* the ability to prove a
 * file is unreferenced, i.e. it keeps the file (the safe direction).
 */
const ATTACHMENT_SCAN_PAGE = 200;
const ATTACHMENT_SCAN_PAGES = 50;

/**
 * One input waiting in a conversation's queue, snapshotted before an abort so it can be put back afterwards
 * (D118). `requestId` is what tells a hand-off (closed by the abort) from a message (replayed).
 */
interface QueuedInput {
  id: string;
  mode: 'steer' | 'followUp';
  content: UserContent;
  entry?: { kind: string; data?: unknown };
  requestId?: string;
}

/** Why a delete of one attachment ended. `ok: false` always carries a Chinese `message` for the UI. */
export interface DeleteAttachmentResult {
  ok: boolean;
  code?:
    | 'conversation_not_found'
    | 'entry_not_found'
    | 'not_a_bot_file'
    | 'no_attachments'
    | 'index_out_of_range'
    | 'foreign_attachment'
    | 'write_failed';
  message?: string;
  /** This exact attachment had already been removed (repeat delete, stale UI): success, nothing written. */
  alreadyRemoved?: boolean;
  /** The stored file itself was unlinked. `false` when another entry/queued input still references it. */
  fileDeleted?: boolean;
  /** How many other references kept a shared file alive. */
  otherReferences?: number;
}


/**
 * `report_to_user` / 决定卡的契约（C1-d / D148）。放模块级是因为它同时是校验器和测试的入口：
 * 纯函数、不碰数据库、不碰时钟。
 */
export type ReportToUserCode =
  | 'written'
  | 'merged'
  | 'bad_args'
  | 'no_bot'
  | 'no_work'
  | 'no_parent'
  | 'routine_decision'
  | 'bad_session';

export interface ReportToUserInput {
  fromBotId: string;
  conversationId: string;
  text: string;
  kind?: WorkProgressKind;
  options?: Array<{ id?: string; label: string; recommended?: boolean }>;
}

export interface ReportToUserResult {
  ok: boolean;
  code: ReportToUserCode;
  message: string;
  /** 写成功时是那个 `app.work-progress` entry 的 id（决定卡的幂等键就是它）。 */
  progressId?: string;
}

/** 进展限频窗口（D148）：`progress` / `plan_change` 共用一个桶，刚好 60 秒允许写。 */
export const PROGRESS_WINDOW_MS = 60_000;
const PROGRESS_TEXT_MAX = 500;
const DECISION_LABEL_MAX = 40;
const DECISION_OPTION_MAX = 4;
const DECISION_OPTION_MIN = 2;
const DECISION_OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 平台自己加「其他…」，模型不能再写一个（否则会出现两个「其他」）。 */
const DECISION_OTHER_LABELS = new Set(['其他', '其他…', '其他...']);
const NO_BOT_MESSAGE = '无法确定当前 Bot。这次没有写出。';
const NO_PARENT_MESSAGE = '上一级会话已经不在了，进展没有写出。';
const NO_WORK_MESSAGE = '当前会话没有对应的工作，进展没有写出。';
const BAD_SESSION_MESSAGE = '这个会话不能向用户报进展。这次没有写出。';
const ROUTINE_DECISION_MESSAGE = '定时运行不能向用户要决定。把需要拍板的事写进最终回复。这次没有写出。';

/** 字数按 Unicode 码点算（`Array.from`），不按 UTF-16：一个 emoji 不是两个字的配额。 */
function codePoints(text: string): number {
  return Array.from(text).length;
}

function truncated(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : text;
}

type CheckedReport =
  | { ok: true; kind: WorkProgressKind; text: string; options?: WorkDecisionOption[]; note?: string }
  | { ok: false; message: string };

/**
 * Validate one `report_to_user` call. Order matters: empty text → bad kind → options on a non-decision → the
 * options themselves. Every failure is a 「句干」+「这次没有写出。」, so the model always knows nothing was written.
 */
function checkReport(input: ReportToUserInput): CheckedReport {
  const text = (input.text ?? '').trim();
  if (!text) return { ok: false, message: 'text 不能为空。这次没有写出。' };
  if (codePoints(text) > PROGRESS_TEXT_MAX) return { ok: false, message: `text 最长 ${PROGRESS_TEXT_MAX} 字。这次没有写出。` };
  const kind = (input.kind ?? 'progress') as WorkProgressKind;
  if (!WORK_PROGRESS_KINDS.includes(kind)) {
    return { ok: false, message: 'kind 只能是 progress、result、decision、blocked、plan_change。这次没有写出。' };
  }
  const raw = input.options ?? [];
  if (kind !== 'decision') {
    if (raw.length > 0) return { ok: false, message: '只有 kind 为 decision 时才能带 options。这次没有写出。' };
    return { ok: true, kind, text };
  }
  if (raw.length < DECISION_OPTION_MIN || raw.length > DECISION_OPTION_MAX) {
    return { ok: false, message: `决定卡需要 ${DECISION_OPTION_MIN} 到 ${DECISION_OPTION_MAX} 个选项。这次没有写出。` };
  }
  const options: WorkDecisionOption[] = [];
  const seen = new Set<string>();
  let recommendedSeen = false;
  for (const [index, option] of raw.entries()) {
    const label = typeof option?.label === 'string' ? option.label.trim() : '';
    const id = typeof option?.id === 'string' ? option.id.trim() : '';
    const bad =
      !option ||
      typeof option !== 'object' ||
      !label ||
      codePoints(label) > DECISION_LABEL_MAX ||
      (option.recommended !== undefined && typeof option.recommended !== 'boolean') ||
      (id !== '' && !DECISION_OPTION_ID.test(id)) ||
      (id !== '' && seen.has(id));
    if (bad) return { ok: false, message: `第 ${index + 1} 个选项不合法。这次没有写出。` };
    if (DECISION_OTHER_LABELS.has(label)) {
      return { ok: false, message: '不要自己加「其他…」，平台会加。这次没有写出。' };
    }
    const optionId = id || `o${index + 1}`;
    if (seen.has(optionId)) return { ok: false, message: `第 ${index + 1} 个选项不合法。这次没有写出。` };
    seen.add(optionId);
    // 多个推荐只留第一个：不失败，其余当普通选项写下去。
    const recommended = option.recommended === true && !recommendedSeen;
    if (recommended) recommendedSeen = true;
    options.push({ id: optionId, label: truncated(label, DECISION_LABEL_MAX), ...(recommended ? { recommended: true as const } : {}) });
  }
  return { ok: true, kind, text, options, note: recommendedSeen && raw.filter((option) => option.recommended === true).length > 1 ? '多个推荐只保留了第一项。' : undefined };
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
  /** The v1 continuation of a round-capped assignment (D146). */
  private assignmentResumeTask!: ReturnType<typeof createAssignmentResumeTask>;
  private subagentTask!: ReturnType<typeof createSubagentTask>;
  /**
   * `app.work` v1（C1-g G3 的定义，G4 追加进注册表）。本单**只注册、不创建**：四个 `createTask` 仍然用上面
   * 那四个旧定义（[方案 §1.6 的「G4 范围裁定」](../../docs/refactor/c1g-h-i-plan.md)）。
   */
  private workTask!: WorkTask;
  /**
   * H4 的送达账本：`app.work` 的 `apply`（终态写 + `receipt` 键同一次写）与交付三件套的确认，
   * 以及回执巡检的库端口。`buildWorkTask()` 里建一次。
   */
  private workLedger!: DeliveryLedger;
  /** 回执巡检（H3 的 `createReceiptSweep`）：`start()` 起、`stop()` 停。 */
  private receiptSweep!: ReceiptSweep;
  /** H4b 的刷桶器：可合并的工单 / 分身回执按「来源会话 + 窗口」合成一条（D172）。 */
  private batchFlush!: BatchFlusher;
  private memoryDistillTask!: ReturnType<typeof createMemoryDistillTask>;
  private dmDistillTask!: ReturnType<typeof createDmDistillTask>;
  private storage!: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  /** Pid file guarding `runtime.db` against a second owner still draining a shutdown (see `runtime-lock.ts`). */
  private runtimeLock?: RuntimeLock;
  private readonly subscriptions = new Map<string, { listeners: Set<ThreadListener>; seen: Set<string>; stop: () => void }>();
  /**
   * The conversation view (entries, live state, recall index). Built in the constructor because it reads the
   * stores created there; the few points where `Platform` feeds or clears its caches stay explicit.
   */
  private readonly live: ReturnType<typeof createLiveView>;
  /** Read-only thread views: current-topic window, history paging, topics (`thread-query.ts`, D127). */
  private readonly threadQuery: ThreadQuery;
  /** Board + harness-task domain (D48, step 1): the logic lives in `work.ts`, `Platform` only delegates. */
  private readonly work: WorkService;
  /** Per-bot scheduled tasks & durable worker runner (`scheduler.ts`). */
  readonly scheduler: SchedulerService;
  readonly environmentsPool = new EnvironmentsPool(PATHS.data);
  private readonly migrations: ReturnType<typeof createMigrations>;
  private readonly approvals: ReturnType<typeof createApprovals>;
  private services!: PluginServices;
  /** Retention + quota sweep over `bots/<id>/uploads/` (D116). Started last, stopped first. */
  private uploadsGc: UploadsGc | null = null;

  async scanEnvironmentHostKey(envId: string): Promise<{ lines: string[]; fingerprints: string[] }> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    return await this.environmentsPool.scanHostKey(env);
  }

  async acceptEnvironmentHostKey(envId: string, lines: readonly string[]): Promise<EnvironmentHostKeyRecord | undefined> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    await this.environmentsPool.acceptHostKey(env, lines);
    // 指纹与接受时间由池在写 known_hosts 后落地（D138），这里读回给路由展示。
    return getEnvironment(envId)?.hostKey;
  }

  async forgetEnvironmentHostKey(envId: string): Promise<void> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    await this.environmentsPool.forgetHostKey(env);
  }

  async probeEnvironment(
    envId: string,
    options?: { autoAccept?: boolean },
  ): Promise<{
    platform: string;
    arch: string;
    home: string;
    warnings: string[];
    daemonInfo?: {
      version: string;
      pid: number;
      cwd: string;
    };
  }> {
    const env = getEnvironment(envId);
    if (!env) throw new Error(`运行环境不存在: ${envId}`);
    return await this.environmentsPool.probe(env, options);
  }

  closeEnvironmentConnection(envId: string): void {
    this.environmentsPool.closeConnection(envId);
  }

  constructor() {
    this.store = new DomainStore();
    // Injected here rather than called from the routes: the store is the one place every writer goes through
    // (routes, `Approvals.rememberAllow`, `deleteGroup`'s member rewrite), so nothing can silently skip it (D45).
    this.store.setChangeListener((what) => this.markGlobal(what));
    this.db = new BotDb();
    this.memoryDb = new MemoryDb();
    this.memory = new MemoryStore(this.memoryDb, null, (bot) => resolveMemoryConfig(bot).limits);
    this.migrations = createMigrations({ store: this.store });
    this.approvals = createApprovals({
      db: this.db,
      events: this.events,
      store: this.store,
      whoIs: (conversationId) => this.whoIs(conversationId),
    });
    this.live = createLiveView({
      store: this.store,
      models: this.models,
      memoryDb: this.memoryDb,
      threads: { botIdOf: (conversationId) => this.threads.botIdOf(conversationId) },
      decisionOf: (progressId) => this.decisionOf(progressId),
    });
    // `harness` only exists once `start()` has run, so the read models reach it through a getter.
    this.threadQuery = new ThreadQuery({ harness: () => this.harness, live: this.live });
    const self = this;
    this.work = new WorkService({
      db: this.db,
      store: this.store,
      events: this.events,
      // `threads`, the harness and the assignment task only exist once `start()` has run, so both are reached
      // through getters rather than captured here.
      get threads() {
        return self.threads;
      },
      harness: () => this.harness,
      assignmentTask: () => this.assignmentTask,
      assignmentResumeTask: () => this.assignmentResumeTask,
      subagentTask: () => this.subagentTask,
      workTask: () => this.workTask,
      whoIs: (conversationId) => this.whoIs(conversationId),
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      refreshBeforeDispatch: (conversationId) => this.refreshBeforeDispatch(conversationId),
    });
    this.scheduler = new SchedulerService({
      db: this.db,
      store: this.store,
      events: this.events,
      harness: () => this.harness,
      ensureDmThread: (botId) => this.ensureDmThread(botId),
      ensureHome: (botId) => this.ensureHome(botId),
      subscribe: (conversationId) => this.subscribe(conversationId),
      unsubscribe: (conversationId) => this.unsubscribe(conversationId),
      archiveThread: (conversationId, archived) => this.archiveThread(conversationId, archived),
      refreshBeforeDispatch: (conversationId) => this.refreshBeforeDispatch(conversationId),
      liveFailure: async (conversationId) => (await this.liveState(conversationId)).failure,
      createTaskWorkerConversation: (input) => this.createTaskWorkerConversation(input),
      workTask: () => this.workTask,
      abortConversation: async (conversationId) => {
        const conv = await this.harness.conversation(conversationIdOf(conversationId), ctx);
        if (conv) {
          this.releaseApprovals(conversationId);
          await conv.abort(ctx, { background: true });
        }
      },
    });
  }

  // -------------------------------------------------------------- global events
  /**
   * Monotonic counter for `global` events (D45). It only exists so a client can tell two identical-looking
   * refreshes apart; nothing on the server compares revisions.
   */
  private globalRevision = 0;

  /**
   * Tell every connected window that something **app-wide** changed. The payload is deliberately coarse: the
   * client just refetches `/api/bootstrap`, so a fine-grained diff would only add a schema to maintain.
   *
   * Per-conversation facts do not come through here — see the note in `events.ts`.
   */
  markGlobal(what: GlobalChange): void {
    this.globalRevision += 1;
    this.events.publish({ type: 'global', data: { what, revision: this.globalRevision } });
  }

  /**
   * Global settings live in yaml files written by free functions, so — unlike bots and groups — the store
   * cannot announce them. These wrappers are the write path the API uses, which keeps the notification at the
   * boundary instead of sprinkling `markGlobal` over the routes (D45).
   */
  saveGlobalSettings(values: Record<string, unknown>): void {
    writeGlobalSettings(values);
    this.markGlobal('settings');
  }

  saveCompactionSettings(policy: CompactionPolicy): CompactionPolicy {
    const saved = saveCompactionSettings(policy);
    this.markGlobal('settings');
    return saved;
  }

  saveModelCompaction(patch: Record<string, number | null>): Record<string, number> {
    const saved = writeModelCompaction(patch);
    this.markGlobal('settings');
    return saved;
  }

  savePlugins(file: PluginsFile): PluginsFile {
    savePluginsFile(file);
    this.markGlobal('settings');
    return file;
  }

  saveSecurity(policy: SecurityPolicy): void {
    saveSecurityPolicy(policy);
    this.markGlobal('settings');
  }

  async saveUserProfile(text: string): Promise<void> {
    // `writeUserProfile` already notifies ('settings') from inside the store; this wrapper is the write path the
    // route calls, and it also pushes the change into the prompt.
    this.store.writeUserProfile(text);
    // `<user-profile>` renders `app.memory.user`, a **frozen** snapshot. Before D47 every user message re-froze
    // it, so an edit reached the next turn by accident; now nothing would. Same loop as a bot change
    // (`PATCH /api/bots/:id`): re-freeze every thread, warn and carry on when one fails.
    for (const bot of this.store.listBots()) {
      for (const thread of await this.listThreads(bot.id)) {
        try {
          await this.refreshMemory(thread.conversationId);
        } catch (error) {
          log.warn(`refreshing ${thread.conversationId} after a user-profile edit failed`, error);
        }
      }
    }
  }

  saveBotOverrides(botId: string, patch: Record<string, unknown>): Record<string, unknown> {
    const saved = writeBotOverrides(botId, patch);
    // Overrides ride on the bot, so other windows see them as a bot change.
    this.markGlobal('bots');
    return saved;
  }

  /**
   * `app.work`（C1-g G3 的定义）的依赖表。
   *
   * **G4b-wire 起五个 `createTask` 都指向它**：工单首轮 / 工单续跑 / 分身 / 定时运行（三处 `work.ts` +
   * `scheduler.ts`）。方案：[c1g-g4b-plan.md](../../docs/refactor/c1g-g4b-plan.md) §1.5 的三张对照表、§2 的
   * settle 口。四个旧定义仍在注册表里，只服务在途旧任务（删定义不在 0.5.0）。
   *
   * 这张表里**没有一行是新逻辑**，全部是现有方法的转调：
   *
   * - `apply` / `stampOpenColumns`：G1 的 CAS 写口与 `open` 的四列落列（都不写事件）。
   * - `createWorker` / `ensureDm` / `abortWorker` / `transcript` / `liveFailure` / `runStartedAt` / `session` /
   *   `maxTurnsOf` / `driver`：`Platform` 与 `WorkService` 已有能力的直连。
   * - `delivery.*`：`work-delivery.ts` 的薄适配器（工单 / 分身沿用旧回执形状）+ 定时运行的 settle / 现有通知。
   *   三条口外面包了一层 H4 的送达账本（`createDeliveryLedger`）：形状不变，交付之后按 H1 确认一次。
   */
  private buildWorkTask(): WorkTask {
    const shape = createWorkDeliveryPorts({
      db: this.db,
      harness: () => this.harness,
      scheduleTaskMemoryDistill: (taskId) => this.scheduleTaskMemoryDistill(taskId),
      appendJournal: (input) => this.appendJournal(input),
      setProgress: (workId, progress, now) => this.noteWorkProgress(workId, progress, now),
      routine: (work) => this.deliverRoutineWork(work),
    });
    const ledger = (this.workLedger = createDeliveryLedger({
      db: this.db.db,
      now: () => Date.now(),
      shape,
      // 工单 / 分身的可合并终态与 `routine_run` 的 D122 规则在这里合流（H4b）：前者写 `required` 等刷桶器，
      // 后者仍由终态那一刻发（定时卡片 / 叫醒，一个字不改）。
      receiptOf: (change, kind) => receiptForMerge(change, kind, shouldDeliverRunResult),
      ticketOf: (delivery) => this.receiptTicketOf(delivery),
      record: ({ conversationId, requestId }) => this.submissionRecordOf(conversationId, requestId),
      recordById: createReceiptRecordLookup({
        conversationFor: (requestId) => this.receiptConversationOf(requestId),
        submission: (conversationId, requestId) => this.submissionRecordOf(conversationId, requestId),
      }),
      resubmit: ({ workId, requestId }) => this.resubmitReceipt(workId, requestId),
      exhaust: ({ workId, requestId }) => this.exhaustReceipt(workId, requestId),
    }));
    // 交付三件套：形状不变（`work-delivery.ts`），外面包一层账本的确认（`delivery-ledger.ts`）。
    //
    // H4b：可合并的工单 / 分身走 `hold`——父会话那条 input 改由刷桶器交（D172 §2.2），DM 卡 / `progress` /
    // 蒸馏 / journal 仍当场做；其余（`turn_limit` / 取消 / 定时）走今天的 `ledger.ports.terminal`。
    const delivery: WorkDeliveryPorts = {
      terminal: (work) => this.deliverTerminalWork(work, ledger, shape),
      cancel: (work) => ledger.ports.cancel(work),
      routine: (work) => ledger.ports.routine(work),
    };
    this.receiptSweep = createReceiptSweep({
      ...ledger.sweep,
      now: () => Date.now(),
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        // “定时器不会被这一个人拖住服务退出”：与 `scheduler` 的 timer 同一条（进程退出时由 `stop()` 清）。
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
    });
    this.batchFlush = createBatchFlusher({
      now: () => Date.now(),
      candidates: async () => batchFlushCandidates(this.db.db),
      textOf: (row) => this.batchReceiptTextOf(row),
      claim: ({ workIds, requestId }) => claimFirstDelivery(this.db.db, { workIds, requestId }),
      submit: (request) => this.submitWorkReceipt(request),
      record: (requestId) => this.receiptRecordOf(requestId),
      stamp: (workIds, at) => {
        for (const workId of workIds) stampDelivered(this.db.db, workId, at);
      },
      nextCheck: (rows, now) => {
        for (const row of rows) {
          setNextReceiptCheck(this.db.db, row.workId, nextReceiptCheckAt({ completedAt: row.completedAt, now }));
        }
      },
      waive: (workIds) => {
        waiveReceipts(this.db.db, workIds);
      },
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => void callback(), delayMs);
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      log: (message, error) => log.warn(message, error),
      info: (message) => log.info(message),
    });
    return defineWorkTask({
      apply: (change) => ledger.apply(change),
      stampOpenColumns: (columns) => stampOpenColumns(this.db.db, columns),
      createWorker: async ({ botId, workId, title, runtimeTaskId }) => {
        // 工单的 depth 从行上读（`assignment.ts` 的 `boardTask?.depth ?? 1`）；定时运行 / 分身的行不在
        // `getTask` 的 kind 里，拿不到就是 1（与 `subagent.ts` 的 `depth: 1`、`sched:` 的 `depth: 1` 同值）。
        // 定时运行沿用旧形状：`taskId` 是 `sched:<scheduleId>`（`app.work` 的 routine `open` 已把标题渲染成
        // `[定时] …`）——提示词按 `taskId` 前缀选 `thread/routine`（`threads.ts` 的 `startsWith('sched:')`），
        // 写成 runId 会渲染成工单口吻。
        const run = this.db.getScheduledTaskRun(workId);
        const created = await this.createTaskWorkerConversation({
          botId,
          boardTaskId: run ? `sched:${run.scheduleId}` : workId,
          title,
          depth: this.db.getTask(workId)?.depth ?? 1,
          runtimeTaskId,
        });
        return { conversationId: created.conversationId };
      },
      ensureDm: async (botId) => {
        const dm = await this.ensureDmThread(botId);
        return { conversationId: String(dm.id) };
      },
      abortWorker: async (conversationId, abortCtx) => {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), abortCtx);
        if (!conversation) return;
        this.releaseApprovals(conversationId);
        // 不跨 `background`：工单 / 分身的会话是这一轮任务自己的（§1.3）。
        await conversation.abort(abortCtx);
      },
      transcript: async (conversationId, query, entryCtx) => {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), entryCtx);
        if (!conversation) return [];
        if (query.entryId !== undefined) {
          // 精确那一条：与 `defineRunTask` 的 `readExact` 同一个读法（`scheduler.ts` 的 `extractRunStats` 闭包）。
          const page = await conversation.entries(
            { minEntryId: query.entryId, maxEntryId: query.entryId },
            1,
            undefined,
            entryCtx,
          );
          return page.items;
        }
        const page = await conversation.entries({ order: 'ascending' }, query.limit ?? 200, undefined, entryCtx);
        return page.items;
      },
      liveFailure: async (conversationId) => (await this.liveState(conversationId)).failure,
      runStartedAt: (runId) => this.db.getScheduledTaskRun(runId)?.startedAt,
      session: this.services,
      maxTurnsOf: async (conversationId) => (await this.liveState(conversationId)).maxTurns,
      driver: (conversationId, workId, registered) => {
        // `message_task` 靠它把插话递进工单会话（分身不注册 driver，相位不会调到这里）。
        if (registered) this.work.markTaskDriver(conversationId, workId);
        else this.work.clearTaskDriver(conversationId, workId);
      },
      delivery,
    });
  }

  /**
   * 一条回执落在哪个会话、用哪个 id（H4）。只认 `routine_run`：工单 / 分身的行不带 `receipt` 键，从来走不到这里。
   *
   * 回执 id 是卡片那个（`sched-report:<runId>`）：它比叫醒先交，也是 `delivered_at` 记账的那一条。
   */
  private async receiptTicketOf(
    delivery: WorkDelivery,
  ): Promise<{ requestId: string; conversationId: string } | undefined> {
    if (delivery.kind !== 'routine_run' || delivery.runId === undefined) return undefined;
    const bot = this.store.getBot(delivery.botId);
    if (!bot) return undefined;
    const dm = await this.ensureDmThread(bot.id);
    return { requestId: scheduledReportRequestId(delivery.runId), conversationId: String(dm.id) };
  }

  /**
   * 回执 id → 它落在哪个会话（巡检的 `record` 端口只拿得到 id）。
   *
   * 两种 id：定时卡片的 `sched-report:<runId>`（今天的那一条），与 H4b 的工单 / 分身回执（`report:` /
   * `subagent-report:` / `report-batch:`，可能带一次 `:re`）。后者的会话就是行上的**来源会话列**（工单的
   * `fromConversationId`、分身的 `parentConversationId`）。
   */
  private async receiptConversationOf(requestId: string): Promise<string | undefined> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX)) {
      const run = this.db.getScheduledTaskRun(base.slice(SCHED_REPORT_PREFIX.length));
      const bot = run ? this.store.getBot(run.botId) : undefined;
      if (!bot) return undefined;
      return String((await this.ensureDmThread(bot.id)).id);
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    return rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
  }

  /** 一条工单 / 分身回执的正文（标题句 + 正文，不含页脚）：刷桶器的 `textOf` 与重交共用。 */
  private receiptCopyOfRow(row: BatchFlushRow): string {
    return receiptCopyOf({
      kind: row.kind,
      workId: row.workId,
      status: row.status as WorkDelivery['status'],
      title: row.title,
      result: row.result,
      error: row.error,
      // 行上只留了一个错误列（`tasks.error` 的那一份）：`provider_error` 的原文也从它拿。
      errorText: row.error,
      ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
      ...(row.turns === undefined ? {} : { turns: row.turns }),
    });
  }

  /**
   * 刷桶器的 `textOf`：能交给来源会话吗。
   *
   * 两个 `waive` 理由（不等于「这次失败」——那是永久放弃）：来源会话拿不到（`no-origin`），或分身的父工单
   * 已经终态（`parent-terminal`，今天 `deliverSubagent` 也是整段丢掉）。
   */
  private async batchReceiptTextOf(row: BatchFlushRow): Promise<BatchTextResult> {
    const origin = row.originConversationId;
    if (origin === undefined || origin === '') return { action: 'waive', reason: 'no-origin' };
    const parent = await this.harness.conversation(conversationIdOf(origin), ctx);
    if (!parent) return { action: 'waive', reason: 'no-origin' };
    if (row.kind === 'subagent' && parentWorkOrderIsTerminal(this.services, origin)) {
      return { action: 'waive', reason: 'parent-terminal' };
    }
    return { action: 'text', text: this.receiptCopyOfRow(row) };
  }

  /**
   * 一次回执交付（刷桶器与巡检重交共用）：长度 1 用原 id + 原形状，≥2 用 `report-batch:` 一个 input。
   *
   * 幂等不在这一层：id 是确定的（批的 `openedAt` 来自 `completed_at`），底座对同一个 id 交回第一条（D42）。
   */
  private async submitWorkReceipt(request: BatchSubmitRequest): Promise<void> {
    const conversation = await this.harness.conversation(conversationIdOf(request.originConversationId), ctx);
    if (!conversation) throw new Error(`回执交付：来源会话 ${request.originConversationId} 不在，发不了 ${request.requestId}`);
    const input =
      request.rows.length >= 2
        ? batchReceiptInput({
            rows: request.rows,
            texts: request.texts,
            requestId: request.requestId,
            flushAt: request.flushAt,
          })
        : singleReceiptInput({
            row: request.rows[0]!,
            text: request.texts[0] ?? '',
            requestId: request.requestId,
            now: request.now,
          });
    await conversation.submit(input as unknown as SubmissionDraft, ctx);
  }

  /**
   * 现在就把到点的合并桶刷掉（测试与「停机前把窗口结掉」用）。
   *
   * `now` 只给测试：e2e 用例不能真等一个 60 秒窗口；`start()` 之后正常路径由 timer 自己刷，不需要调这里。
   */
  async flushReceiptBatches(options?: { readonly now?: number }): Promise<void> {
    await this.batchFlush.scanOnce(options);
  }

  /** 底座里一条回执记录（刷桶器提交之后的确认用它）。 */
  private async receiptRecordOf(requestId: string): Promise<ReturnType<typeof toReceiptRecord>> {
    const conversationId = await this.receiptConversationOf(requestId);
    if (conversationId === undefined || conversationId === '') return undefined;
    return this.submissionRecordOf(conversationId, requestId);
  }

  /**
   * `app.work` 的终态交付（H4b 的分叉口）。
   *
   * 可合并的工单 / 分身：只做旧形状里**父会话 input 以外**的那几步（`shape.hold`），那条 input 等刷桶器。其余
   * （`turn_limit` / 取消 / 模型错误 / 定时）走今天的 `ledger.ports.terminal`（形状与确认一个字不改）。
   */
  private async deliverTerminalWork(
    delivery: WorkDelivery,
    ledger: DeliveryLedger,
    shape: WorkDeliveryShapes,
  ): Promise<void> {
    if (delivery.kind !== 'routine_run' && this.holdsReceipt(delivery)) {
      const row = this.db.db.prepare('SELECT completed_at FROM work_items WHERE id = ?').get(delivery.workId) as
        | { completed_at?: unknown }
        | undefined;
      const completed = row?.completed_at;
      log.info(
        `hold work=${delivery.workId} origin=${delivery.originConversationId ?? delivery.parentConversationId ?? ''} ` +
          `completedAt=${typeof completed === 'number' ? completed : 'unknown'}`,
      );
      await shape.hold(delivery);
      return;
    }
    await ledger.ports.terminal(delivery);
  }

  /**
   * 这条终态回执进不进桶：行上有 `receipt` 键（H4b 起工单 / 分身的可合并终态也有），且这一条可合并。
   *
   * 判据**不看** `receipt_id` 有没有写：`report` 相位失败会再进一次交付（`work-task.ts`），重入时必须仍走 hold，
   * 否则刷桶器交出批之后这里会再补一条单条 `report:`（方案 §2.2 / §4 的「禁止的双交」）。
   */
  private holdsReceipt(delivery: WorkDelivery): boolean {
    const state = readReceiptState(this.db.db, delivery.workId);
    if (state?.receipt === undefined) return false;
    return isMergeable({
      kind: delivery.kind,
      status: delivery.status,
      ...(delivery.failureReason === undefined ? {} : { failureReason: delivery.failureReason }),
    });
  }

  /** 底座的提交记录（不存在的 id → `undefined`，不抛）。 */
  private async submissionRecordOf(
    conversationId: string,
    requestId: string,
  ): Promise<ReturnType<typeof toReceiptRecord>> {
    const record = await this.harness.commit(
      async (tx) => await tx.submissionByRequest(conversationIdOf(conversationId), requestId),
      ctx,
    );
    return toReceiptRecord(record);
  }

  /**
   * 回执巡检的重交：定时卡片走今天的函数，工单 / 分身按 `receipt_id` 把**同一个** id 再交一次。
   *
   * 这个分支是本单最容易写错的一处：把一个 `report:` / `report-batch:` 的 id 送进 `resubmitRoutineReceipt`，
   * 日志会是每 60 秒一条「运行行 … 不在」，而父会话的批既不盖章也不补投（方案 §7）。
   */
  private async resubmitReceipt(workId: string, requestId: string): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.resubmitRoutineReceipt(workId);
      return;
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    if (rows.length === 0 || origin === undefined) {
      throw new Error(`回执巡检：${requestId} 找不到对应的工单 / 分身行，重交不了`);
    }
    // 形状按**整批**重算（不是按被捞起来的这一行）：底座里只有一条记录，交的形状必须和原来那个一样。
    await this.submitWorkReceipt({
      requestId,
      originConversationId: origin,
      rows,
      texts: rows.map((row) => this.receiptCopyOfRow(row)),
      flushAt: batchFlushAt(
        rows.map((row) => ({
          workId: row.workId,
          kind: row.kind,
          status: row.status,
          ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
          completedAt: row.completedAt,
        })),
      ),
      now: Date.now(),
    });
  }

  /**
   * 巡检的重交（H4）：拿运行行把 **同一条** 卡片 / 叫醒再交一次。
   *
   * 幂等不在这一层：`writeReportCard` / `submitWake` 的 requestId 是确定的（`sched-report:` / `sched-notify:`），
   * 底座对同一个 id 交回第一条（D42），所以重跑 `deliverRunResult` 不会多一张卡片、多一次叫醒。
   */
  private async resubmitRoutineReceipt(workId: string): Promise<void> {
    const run = this.db.getScheduledTaskRun(workId);
    if (!run) throw new Error(`回执巡检：运行行 ${workId} 不在，重交不了`);
    const schedule = this.db.getScheduledTask(run.scheduleId);
    await this.scheduler.deliverRunResult({
      scheduleId: run.scheduleId,
      runId: run.id,
      botId: run.botId,
      // 运行行上没有标题（`scheduled_tasks` 才是标题的家）；计划行已删也不影响正文。
      title: schedule?.title ?? run.scheduleId,
      scheduleSummary: schedule ? describeSchedule(schedule) : '',
      trigger: run.trigger,
      workerConversationId: run.workerConversationId ?? '',
      status: run.status,
      result: run.result,
      error: run.error,
    });
  }

  /**
   * 放弃一条回执（§2.3 的 `exhausted`）：写 `receipt=exhausted`，再投一条 display-only 的「没送到」note。
   *
   * 只写一次：note 用 H1 的 `report-exhausted:<workId>`，重放撞同一个 id 不会多一条；此后巡检不再捞它。
   *
   * H4b：工单 / 分身的批共用**一个** `receipt_id`，所以同 id 的行一起放弃、note 只写**一条**（按行各写一条会把
   * 一轮模型叫醒拆回去，方案 §3.2）。批的 note id 用 `report-exhausted:` 加批 id（先剥 `:re`，避免 `:re:re`）。
   */
  private async exhaustReceipt(workId: string, requestId: string): Promise<void> {
    const base = retryBaseOf(requestId);
    if (base.startsWith(SCHED_REPORT_PREFIX) || base.startsWith(SCHED_NOTIFY_PREFIX)) {
      await this.exhaustRoutineReceipt(workId, requestId);
      return;
    }
    const rows = flushRowsByReceiptId(this.db.db, base);
    const workIds = exhaustReceiptsByRequestId(this.db.db, base);
    log.warn(`工单 / 分身的回执（${requestId}）15 分钟内没有落地，已标 exhausted（${workIds.length} 行）`);
    const origin = rows.find((row) => row.originConversationId !== undefined)?.originConversationId;
    if (origin === undefined) return;
    const conversation = await this.harness.conversation(conversationIdOf(origin), ctx);
    if (!conversation) return;
    const batch = rows.length >= 2;
    const text = batch
      ? `本窗口 ${rows.length} 项回执没能送到（${rows.map((row) => `#${row.workId}`).join('、')}）`
      : `任务 #${workId} 的回执没能送到`;
    await conversation.submit(
      {
        type: 'write',
        requestId: batch ? reportExhaustedRequestId(base) : reportExhaustedRequestId(workId),
        entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } },
      },
      ctx,
    );
  }

  /** 定时运行的那一条（H4 的旧实现，一行不改；只换了个名字）。 */
  private async exhaustRoutineReceipt(workId: string, requestId: string): Promise<void> {
    markReceiptExhausted(this.db.db, workId);
    log.warn(`定时运行 ${workId} 的回执（${requestId}）15 分钟内没有落地，已标 exhausted`);
    const run = this.db.getScheduledTaskRun(workId);
    const bot = run ? this.store.getBot(run.botId) : undefined;
    if (!bot) return;
    const dm = await this.ensureDmThread(bot.id);
    this.subscribe(String(dm.id));
    await dm.submit(
      {
        type: 'write',
        requestId: reportExhaustedRequestId(workId),
        entry: {
          kind: 'app.note',
          data: {
            text: `定时任务「${this.db.getScheduledTask(run.scheduleId)?.title ?? run.scheduleId}」的完成通知没能送到`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }

  /** 只改 `progress` 的窄写（终态已经是 `apply` 写的，这里不能再 `upsertTask` 整行写一遍）。 */
  private noteWorkProgress(workId: string, progress: string, now: number): void {
    if (!setWorkItemProgress(this.db.db, workId, progress, now)) return;
    const task = this.db.getTask(workId);
    if (task) this.events.publish({ type: 'task', data: task });
  }

  /**
   * 定时运行的交付（`delivery.routine`）：**先结算，再通知**。
   *
   * 两段都是 `SchedulerService` 的薄口，本方法不实现任何一样：
   * 1. `settleWorkRun(...)` → `settleRoutine`（计划表那几列 + 归档 + `armTimer`）。`apply` 已经在 `report`
   *    里把运行行写成终态，**这一段自带 `BEGIN IMMEDIATE`，不能包在任何事务里**——所以在 `report` 的
   *    `apply` 之后调，而不是嵌进它。`retry`（运行行还是 `running`）往上抛，让 harness 重走 `report`。
   * 2. `deliverRunResult(...)` → 静默判定 + `notifyOwningBot`（卡片 / 叫醒）+ journal 一句。
   */
  private async deliverRoutineWork(work: WorkDelivery): Promise<void> {
    const info: ScheduledRunDelivery = {
      scheduleId: work.scheduleId ?? '',
      runId: work.runId ?? work.workId,
      botId: work.botId,
      title: work.title,
      scheduleSummary: work.scheduleSummary ?? '',
      trigger: work.trigger ?? 'scheduled',
      workerConversationId: work.workerConversationId,
      status: work.status,
      result: work.result,
      error: work.error,
    };
    if (work.kind === 'routine_run' && work.status !== 'cancelled') {
      const settled = await this.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: work.status,
        trigger: info.trigger,
        result: info.result,
        error: info.error,
        turns: work.turns,
        workerConversationId: info.workerConversationId,
      });
      if (settled.retry) {
        // 坑还握着本 run、运行行却仍是 `running`：账一个数不动，让 harness 重走 `report`（§2.3 第 4 条）。
        throw new Error(`定时运行 ${info.runId} 的运行行还没到终态，结算推迟`);
      }
    } else if (work.kind === 'routine_run') {
      // 取消：清坑不 +1（取消不是「这一格跑完了」）。
      await this.scheduler.settleWorkRun({
        scheduleId: info.scheduleId,
        runId: info.runId,
        status: 'cancelled',
        trigger: info.trigger,
        result: '',
        error: '',
        workerConversationId: info.workerConversationId,
        countRun: false,
      });
    }
    await this.scheduler.deliverRunResult(info);
  }

  // ------------------------------------------------------------------ boot

  /**
   * The conversation's `app.thread` document, or `undefined` when the read itself fails.
   *
   * The `catch` is only about a storage read: it loses the thread's identity and its machine override, and the caller
   * then falls to the bot's `defaultEnv` and then `local` — the documented default. It is **not** a fallback for a
   * machine that cannot be reached: that decision happens in `buildConversationEnv` and has no `catch` above it.
   */
  private async readThreadDocFor(target: EnvTarget, context: Context) {
    try {
      return await target.read.snapshot(AppThread, target.conversationId, context);
    } catch (error) {
      log.warn(`reading app.thread for ${String(target.conversationId)} failed; using the bot default machine`, error);
      return undefined;
    }
  }

  async start(): Promise<void> {
    // Before anything opens `runtime.db`: a SIGTERMed predecessor can still be inside a model call and commit
    // minutes later, and pi-durable would never notice the id space moved under it (D63, D65).
    this.runtimeLock = await acquireRuntimeLock({
      file: RUNTIME_LOCK,
      onWait: (owner, waitedMs) => {
        if (Math.floor(waitedMs / 1000) % 15 === 0) {
          log.warn(`waiting ${Math.round(waitedMs / 1000)}s for pid ${owner} to release runtime.db`);
        }
      },
    });
    // C1-f2 工单 D：启动闸门。位置是硬要求（`docs/refactor/c1f2-plan.md` §1.2）：**runtime 锁之后**
    // （两个进程不能同时迁移），**`models.init()` 之前**（它要读 Bot 配置，迁移失败就不该继续）。
    // 更要紧的是比 `reconcileBoardTasks` / `scheduler.start()` 早——那两段会写看板与运行行，
    // 放在 `listen` 正前方的话它们已经写过旧表了。失败抛 `WorkItemsBootError`，`server.ts` 按 exitCode 退出，
    // 不 listen（不是「尽量补上再起」）。
    bootWorkItems(this.db.db, { dataDir: PATHS.data, log: (line) => log.info(line) });
    await this.models.init();
    this.extensions = buildExtensions(this.buildServices());
    this.services = this.buildServices();
    await initMcp();

    this.registry = createRegistry();
    for (const meta of PLUGIN_META) {
      const extension = this.extensions.get(meta.id);
      if (extension) this.registry.install(extension);
    }

    this.assignmentTask = createAssignmentTask(this.services);
    this.assignmentResumeTask = createAssignmentResumeTask(this.services);
    this.subagentTask = createSubagentTask(this.services);
    this.memoryDistillTask = createMemoryDistillTask({
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.dmDistillTask = createDmDistillTask({
      db: this.db,
      store: this.store,
      memory: this.memory,
      memoryDb: this.memoryDb,
      models: this.models,
      harness: () => this.harness,
    });
    this.workTask = this.buildWorkTask();
    // SAFETY: an extension with only `tasks` is a valid Extension; the cast only satisfies the tool generic.
    const assignmentExtension = {
      name: 'assignments',
      // `this.workTask` 是**追加**（C1-g G4）：四个旧定义仍然在这里、版本不动、没有 `migrate()`。
      // 本单没有一处 `createTask` 指向它，所以这行是零行为变化；真接线在 G4b。
      // `this.scheduler.routineTask` 是 S-d 的 `app.routine`：
      // 每只启用的计划一只、长期 `sleeping`；不注册它，`createTask` 就落到 `blocked`（没有定义能接手）。
      tasks: [this.assignmentTask, this.assignmentResumeTask, this.subagentTask, this.memoryDistillTask, this.dmDistillTask, this.scheduler.runTask, this.workTask, this.scheduler.routineTask],
    } as unknown as Extension;
    this.registry.install(assignmentExtension);

    this.storage = await openNodeSqliteStorage(PATHS.runtimeDb);
    this.harness = await Harness.open(
      this.storage,
      {
        models: () => this.models.models,
        registry: this.registry,
        env: async (target, context) => {
          // One document read answers both questions: whose conversation it is, and which machine it runs on (R-d).
          // The cache above is still the first source for the bot, because it is the one `threads()` keeps warm.
          const threadDoc = await this.readThreadDocFor(target, context);
          let botId = this.threads?.botIdOf(String(target.conversationId));
          if (!botId) botId = typeof threadDoc?.botId === 'string' ? threadDoc.botId : undefined;
          const envId = resolveConversationEnvId(threadDoc?.env, botId ? this.store.getBot(botId)?.defaultEnv : undefined);
          // Deliberately no try/catch from here on: an unknown / disabled machine, an unconfirmed host key or a dropped
          // SSH connection must fail the call where it happens. Wrapping it and answering `NodeExecutionEnv` would run
          // the command on this server while the model believes it ran on the other one (D169).
          return buildConversationEnv(envId, target.cwd ?? process.cwd(), { pool: this.environmentsPool });
        },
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

    this.threads = new ThreadService(
      this.harness,
      this.store,
      this.memory,
      this.extensions,
      PLUGIN_META,
      () => this.models.defaultModelRef(),
      // Model capabilities come from the catalog, and both lookups are pure: `agentChangeFor` stays sync.
      (ref) => this.models.supportedThinkingLevels(ref),
      (ref, level) => this.models.clampThinkingLevel(ref, level),
      // Which task threads are still alive: a board row's dm, its work-order session, a private subagent
      // session, or a cron worker (D131). Read at call time — the board changes while the process runs. Two id
      // columns per row, not `SELECT *`: the prune needs the ids and nothing else (D136).
      () => this.db.referencedConversationIds(),
      // P-b（D178）：`thread_index` 表就在 `bot.db`，线程索引的读路径全部走它。
      this.db.db,
    );

    // P-b：先把 `bot.db` 的 `thread_index` 跟文档对齐一次（老库第一次升上来就是在这里灌全量），再跑下面两个
    // 依赖它的清理：`hideLegacyTaskThreads()` 与 `archiveDuplicateDmThreads()` 现在都读表。一次快照 336 行
    // 元数据，不扫 entries；失败不致命——下面的 `threads()` 读不到行只会让侧栏少东西，抛出会连进程都起不来。
    try {
      const { entries, changed } = await this.threads.reconcileThreadIndex();
      log.info(`thread_index reconciled: ${entries} entry(s), ${changed} row(s) written`);
    } catch (error) {
      log.warn('reconciling thread_index from app.thread-index failed', error);
    }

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
    // A bot may have two dms from the pre-mutex race (B3): keep the oldest live one, archive the rest.
    try {
      const { archived } = await this.threads.archiveDuplicateDmThreads();
      if (archived > 0) log.info(`archived ${archived} duplicate dm thread(s)`);
    } catch (error) {
      log.warn('archiving duplicate dm threads failed', error);
    }
    // Chunks indexed before their conversation's bot was known carry `bot_id = ''` and are invisible to
    // `searchChunks`, which filters by bot. Fill them in once, from the thread index.
    try {
      const { updated, unresolved } = this.memoryDb.backfillMissingBotIds(
        (conversationId) => threadIndexBotId(this.db.db, conversationId) ?? this.threads.botIdOf(conversationId),
      );
      if (updated > 0) log.info(`backfilled chunks.bot_id for ${updated} conversation(s)`);
      if (unresolved > 0) log.warn(`${unresolved} conversation(s) with chunks have no known bot; left without one`);
    } catch (error) {
      log.warn('backfilling chunks.bot_id failed', error);
    }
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
    // A board row must never outlive the harness task behind it: two stale `running` rows already fill
    // `runtime.concurrency` and lock the bot out of new work. Idempotent; a failure here only warns.
    await this.reconcileBoardTasks();
    await this.reconcileSubagentRuns();
    await this.scheduler.reconcileScheduledTasks();
    // Housekeeping, not readiness: `applyRetention` never throws (it warns per step), so a full disk or a
    // locked table cannot keep the platform from starting — the same rule the reconciliation above follows.
    await this.applyRetention();
    this.scheduler.start();
    // H4：回执巡检（30 秒首扫，其后 60 秒一次）。与 `scheduler.start()` 同一段：都是「启动之后才有的钟」。
    this.receiptSweep.start();
    // H4b：刷桶器（同样 30 秒首扫）。两个 timer 各管各的：刷桶失败不得停掉巡检，反过来也一样。
    this.batchFlush.start();
    // Housekeeping again, but on a clock instead of once per boot: a long-running server would otherwise
    // never expire anything. `UploadsGc.runOnce` never throws, so this cannot take the service down.
    this.startUploadsGc();

    this.harness.closed.then((end) => {
      if (end.kind !== 'failed') return;
      log.error('harness failed', end.error);
      this.recoverFromStorageFailure(end.error);
    });
    log.info('platform ready');
  }

  /** Reloads the model catalog from models.json in-memory without service restart. */
  async reloadModels(): Promise<void> {
    await this.models.reload();
  }

  async stop(): Promise<void> {
    this.environmentsPool.closeAll();
    this.scheduler.stop();
    this.receiptSweep.stop();
    this.batchFlush.stop();
    this.uploadsGc?.stop();
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear();
    this.live.clearContextTokens();
    // Write the pending index batch while the memory database is still open. A throwing flush must not skip
    // the closes below, or the connections leak on a shutdown that is already failing.
    try {
      this.live.flushIndexNow();
    } catch (error) {
      log.warn('flush index on stop failed', error);
    }
    try {
      await this.harness?.close(ctx);
      await this.storage?.close(ctx);
    } catch (error) {
      log.warn('shutdown error', error);
    }
    this.db.close();
    this.memoryDb.close();
    await closeAllMcpClients();
    this.runtimeLock?.release();
  }

  /**
   * A storage failure leaves every session unusable: `snapshot()` throws, so `/api/threads` answers 500 and
   * the whole workspace looks empty until the process restarts. pi-durable has no reopen on a harness, so
   * the restart is the recovery — hand it to launchd's `KeepAlive` instead of waiting for someone to notice.
   *
   * Guarded against a restart storm: a failure that comes back within the window means the data itself is
   * refusing writes, and exiting again would only loop. The second failure is logged and left in place.
   */
  private recoverFromStorageFailure(error: unknown): void {
    if (!isStorageFailure(error)) return;
    if (recentSelfRestart(RESTART_GUARD)) {
      log.error('storage failed again within the restart window; staying up instead of restarting in a loop');
      return;
    }
    markSelfRestart(RESTART_GUARD);
    log.error('storage failed; exiting so launchd restarts the process with a fresh storage handle');
    // Let the log line and the guard file reach disk before the process goes away.
    setTimeout(() => process.exit(1), 50);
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
      environmentsPool: this.environmentsPool,
      whoIs: (conversationId) => platform.whoIs(conversationId),
      botIdOf: (conversationId) => platform.threads.botIdOf(conversationId),
      assignTask: (input) => platform.assignTask(input),
      messageTask: (input) => platform.messageTask(input),
      continueTask: (input) => platform.continueTask(input),
      cancelTask: (input) => platform.cancelTask(input),
      stopAllWork: (input) =>
        platform.stopAllWork(input.botId, {
          conversationId: input.conversationId,
          reason: input.reason,
          fromOwnRun: input.fromOwnRun,
        }),
      isBotDm: (botId, conversationId) => platform.isBotDm(botId, conversationId),
      getTask: (taskId) => platform.db.getTask(taskId),
      listTasks: (filter) => platform.db.listTasks(filter),
      updateTaskProgress: (taskId, progress) => platform.updateTaskProgress(taskId, progress),
      markTaskRunning: (taskId, input) => platform.work.markRunning(taskId, input),
      markTaskSettled: (taskId, input) => platform.work.markSettled(taskId, input),
      markTaskCancelled: (taskId) => platform.work.markCancelled(taskId),
      markTaskFailed: (taskId, phase, error) => platform.work.markFailed(taskId, phase, error),
      conversationBusy: (conversationId) => platform.conversationBusy(conversationId),
      spawnSubagent: (input) => platform.work.spawnSubagent(input),
      cancelSubagent: (input) => platform.work.cancelSubagent(input),
      sendBotMessage: (input) => platform.sendBotMessage(input),
      reportToUser: (input) => platform.reportToUser(input),
      sendFile: (input) => platform.sendFile(input),
      evaluateCall: (input) => platform.evaluateCall(input),
      requestApproval: (input) => platform.requestApproval(input),
      searchMemory: (input) => platform.searchMemory(input),
      memoryView: (input) => platform.memoryView(input),
      listSkills: (botId) => platform.listSkills(botId),
      readSkill: (botId, name) => platform.readSkill(botId, name),
      listSkillFiles: (botId, name) => platform.listSkillFiles(botId, name),
      readSkillFile: (botId, name, file) => platform.readSkillFile(botId, name, file),
      saveSkill: (input) => platform.saveSkill(input),
      sessionRead: (input) => platform.sessionRead(input),
      lastUserMessage: (conversationId) => platform.lastUserMessage(conversationId),
      refreshThreadMemory: (conversationId) => platform.refreshMemory(conversationId),
      markTaskDriver: (conversationId, taskId) => platform.markTaskDriver(conversationId, taskId),
      clearTaskDriver: (conversationId, taskId) => platform.clearTaskDriver(conversationId, taskId),
      allowThresholdCompaction: (conversationId) => platform.allowThresholdCompaction(conversationId),
      maxTurnsOf: async (conversationId) => (await platform.liveState(conversationId)).maxTurns,
      memoryConfig: (bot) => resolveMemoryConfig(bot),
      initThread: (tx, conversationId, init) => platform.initThread(tx, conversationId, init),
      ensureDmThread: (botId) => platform.ensureDmThread(botId),
      conversationById: async (conversationId) =>
        platform.harness.conversation(conversationIdOf(conversationId), ctx),
      createTaskWorkerConversation: (input) => platform.createTaskWorkerConversation(input),
      scheduleTaskMemoryDistill: (taskId) => platform.scheduleTaskMemoryDistill(taskId),
      enqueueDmDistill: (conversationId, reason) => platform.enqueueDmDistill(conversationId, reason),
      appendJournal: (input) => platform.appendJournal(input),
      listScheduledTasks: (botId) => platform.listScheduledTasks(botId),
      listScheduledTaskRuns: (scheduleId, limit) => platform.listScheduledTaskRuns(scheduleId, limit),
      createScheduledTask: (input) => platform.createScheduledTask(input),
      updateScheduledTask: (id, patch, actorBotId) => platform.updateScheduledTask(id, patch, actorBotId),
      pauseScheduledTask: (id, actorBotId) => platform.pauseScheduledTask(id, actorBotId),
      resumeScheduledTask: (id, actorBotId) => platform.resumeScheduledTask(id, actorBotId),
      triggerScheduledTaskNow: (id, actorBotId) => platform.triggerScheduledTaskNow(id, actorBotId),
      cancelScheduledTaskRun: (id, actorBotId) => platform.cancelScheduledTaskRun(id, actorBotId),
      deleteScheduledTask: (id, actorBotId) => platform.deleteScheduledTask(id, actorBotId),
      listModels: () => platform.models.list(),
      defaultModelRef: () => platform.models.defaultModelRef(),
      refreshBotThreads: async (botId: string) => {
        const threads = await platform.listThreads(botId);
        for (const thread of threads) {
          try {
            await platform.refreshMemory(thread.conversationId);
          } catch (e) {
            log.warn(`refreshing memory for ${thread.conversationId} failed`, e);
          }
        }
      },
    };
  }

  /**
   * Enqueue background post-task memory distillation (`app.memory.distill`) owned by the executor's DM (D61).
   * Non-blocking (`background: true`) and never marks the DM `running: true`; skipped immediately when already
   * distilled or when the board row did not settle as `completed`.
   */
  async scheduleTaskMemoryDistill(taskId: string): Promise<void> {
    if (this.memoryDb.state(distillStateKey(taskId))) return;
    const board = this.db.getTask(taskId);
    if (!board || board.status !== 'completed' || !board.conversationId) return;
    const ownerDm = board.conversationId;
    try {
      await this.harness.commit(
        async (tx) => {
          await tx.createTask(
            this.memoryDistillTask,
            { taskId },
            {
              ownership: { kind: 'conversation' },
              conversationId: conversationIdOf(ownerDm),
              background: true,
            },
          );
        },
        ctx,
      );
    } catch (error) {
      log.warn(`scheduling memory distillation for task ${taskId} failed`, error);
    }
  }

  // --------------------------------------------------------------- threads
  /**
   * One line in a Bot's journal (M-d). `onceKey` rides on `index_state` (the same table distillation de-duplicates
   * with): a replay finds the key and writes nothing. Journal failures are logged by the writer and never thrown.
   */
  appendJournal(input: { botId: string; text: string; src: string; onceKey?: string }): boolean {
    if (input.onceKey && this.memoryDb.state(input.onceKey)) return false;
    const written = appendJournalLine({ botId: input.botId, text: input.text, src: input.src });
    if (written && input.onceKey) this.memoryDb.setState(input.onceKey, JSON.stringify({ at: Date.now() }));
    return written;
  }

  /**
   * Enqueue DM distillation (`app.memory.distill-dm`) for a dm that is about to be compacted or reset (M-e).
   *
   * Enqueued **before** the re-freeze; the task is `background: true`, so its writes may land just after this snapshot —
   * that is the same timing the work-order distillation has, and it is why the task never calls `refreshMemory`.
   * Only the Bot's own dm, only when the memory plugin and its `autoReview` allow it, and only once per head entry.
   * A failure here is logged and never blocks the compaction or reset that asked for it.
   */
  async enqueueDmDistill(conversationId: string, reason: 'compact' | 'reset'): Promise<void> {
    try {
      const thread = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
      if (!thread || thread.kind !== 'dm') return;
      const bot = this.store.getBot(thread.botId);
      if (!bot) return;
      if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) return;
      const config = resolveMemoryConfig(bot);
      if (config.autoReview !== 'review' && config.autoReview !== 'both') return;
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return;
      const newest = await conversation.entries({ order: 'descending' }, 1, undefined, ctx);
      const headEntryId = newest.items[0] ? String(newest.items[0].id) : '';
      if (!headEntryId) return;
      if (this.memoryDb.state(dmDistillStateKey(conversationId, headEntryId))) return;
      await this.harness.commit(async (tx) => {
        await tx.createTask(
          this.dmDistillTask,
          { conversationId, reason, headEntryId },
          { ownership: { kind: 'conversation' }, conversationId: conversationIdOf(conversationId), background: true },
        );
      }, ctx);
    } catch (error) {
      log.warn(`enqueueing dm distillation for ${conversationId} failed`, error);
    }
  }

  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    const thread = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
    let botId = thread?.botId ?? '';
    if (!botId) {
      // P-b（D178）：索引那一条改走主键点查，不再为了一个 botId 快照整份索引。
      const indexed = await this.threads.thread(conversationId);
      botId = indexed?.botId ?? '';
      if (!botId) {
        // Fallback: resolve the conversation through the board, then private subagents, then cron runs. Three
        // indexed lookups instead of reading a page of each table and scanning it in JS (D136).
        const task = this.db.taskByConversation(conversationId);
        if (task?.toBotId) {
          botId = task.toBotId;
        } else {
          const subagent = this.db.subagentByConversation(conversationId);
          if (subagent?.botId) {
            botId = subagent.botId;
          } else {
            const matchingRun = this.db.scheduledRunByWorkerConversation(conversationId);
            if (matchingRun?.botId) botId = matchingRun.botId;
          }
        }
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
    if (!(await this.harness.getTask(input.runtimeTaskId, ctx))) {
      throw new Error(`任务 ${String(input.runtimeTaskId)} 不存在：worker 会话的 owner 必须是 harness 任务 id`);
    }
    const bot = this.store.requireBot(input.botId);

    // A replay after a crash must find the child it already created; a deliberate `fresh` round must not.
    const existing = input.fresh
      ? undefined
      : await this.harness.commit(
          async (tx) => (await tx.scanConversations({ ownerTaskId: input.runtimeTaskId }, 1)).items[0]?.id,
          ctx,
        );
    if (existing !== undefined) return { conversationId: conversationKey(existing), created: false };

    let written: ThreadSummary | undefined;
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: 'task', taskId: input.runtimeTaskId },
        init: async (tx, id) => {
          written = await this.threads.applyThread(tx, id, {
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
    if (written) this.threads.recordThread(written);
    return { conversationId: conversationKey(conversation.id), created: true };
  }

  /**
   * Threads the UI lists: **dms only**. A task's worker conversation (P1) stays in the index — the task detail reads
   * it and `botIdOf()` resolves through it — but it must never appear as a window in the sidebar (D53).
   */
  async listThreads(botId?: string) {
    // P-b（D178）：`WHERE kind = 'dm'` 在 SQL 里（不是快照后 JS 过滤）：不带 `botId` 时也只返回 DM，那 310 条
    // task 线程不会再一次被推进响应。
    return threadIndexRows(this.db.db, botId ? { kind: 'dm', botId } : { kind: 'dm' });
  }

  /**
   * The one thread behind `GET /api/threads/:id`. Primary-key point query instead of "list every thread, then find":
   * the route used to `listThreads()` the whole index just to name one window.
   *
   * **dms only**, because that is exactly what the route got before (`listThreads()` filters `kind === 'dm'`): a task's
   * worker conversation must stay out of the sidebar (D53), and the field has always been `undefined` for it.
   */
  async thread(conversationId: string) {
    const row = await this.threads.thread(conversationId);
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
  async dmActivities(
    limit = 30,
  ): Promise<Array<{ botId: string; conversationId: string; latestSeq: number; recentSeqs: number[] }>> {
    const threads = (await this.listThreads()).filter((thread) => !thread.archived);
    const results = await Promise.all(
      threads.map(async (thread) => {
        const activity = { botId: thread.botId, conversationId: thread.conversationId, latestSeq: 0, recentSeqs: [] as number[] };
        try {
          const conversation = await this.harness.conversation(conversationIdOf(thread.conversationId), ctx);
          if (!conversation) return activity;
          const seqs: number[] = [];
          let cursor: Cursor | undefined;
          for (let page = 0; page < UNREAD_SCAN_PAGES && seqs.length < limit; page += 1) {
            const chunk = await conversation.entries({ order: 'descending' }, UNREAD_SCAN_PAGE, cursor, ctx);
            for (const record of chunk.items) {
              if (!countsAsUnread(this.toThreadEntry(record))) continue;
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
          log.warn(`reading recent entries of ${thread.conversationId} for unread badges failed`, error);
        }
        return activity;
      }),
    );
    return results;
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
    // M-e: while the transcript still exists, distil what this dm is worth keeping (enqueued, not awaited).
    await this.enqueueDmDistill(conversationId, 'reset');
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
  }): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    // Refuse **before** creating a DM or submitting anything (G-14, D152): a data directory with no provider
    // configured used to accept the message and fail later inside the run with an English provider error, which
    // is neither actionable nor visible at send time. `bot.model` still wins, so a bot pinned to a catalog id with
    // no `models.json` keeps working exactly as before.
    const bot = this.store.getBot(input.botId);
    if (bot && !bot.model && !this.models.defaultModelRef()) throw new NoModelConfiguredError();
    const conversation = input.threadId
      ? await this.harness.conversation(conversationIdOf(input.threadId), ctx)
      : await this.threads.ensureDmThread(input.botId);
    if (!conversation) throw new Error(`会话不存在: ${input.threadId}`);
    const conversationId = conversationKey(conversation.id);
    this.subscribe(conversationId);
    // A dm handed out by `ensureDmThread` already synced; a thread opened by id did not.
    if (input.threadId) await this.threads.ensureAgentChange(conversationId);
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
  }

  /** The queued inputs abort is about to drop, including image parts a text-only copy would lose. */
  private async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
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
    const inspection = await this.harness.inspect(ctx);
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
      const handle = await this.harness.submission(Number(item.id) as SubmissionId, ctx);
      const record = await handle?.status(ctx);
      if (record?.type === 'input' && record.status === 'unanswered' && record.reason === 'aborted') dropped.push(item);
    }
    return dropped;
  }

  private async prepareUserInput(botId: string, text: string, files: IncomingFile[]): Promise<{ content: UserContent; entry: JsonValue }> {
    const saved = await storeAttachments(botId, files);
    const modelText = text.startsWith('[来自系统真实用户本人]')
      ? text
      : `${renderPrompt('events/user-prefix')}\n${text}`;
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
  private async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    const live = await this.liveState(conversationId);
    // Snapshot whatever is queued; which items were actually dropped is read back after the abort, per item.
    const queued = options.queued ?? (await this.snapshotQueuedInputs(conversationId));
    // Which hand-offs are only *queued* has to be recorded before the abort: afterwards a withdrawn queued
    // hand-off and an aborted in-flight one both read `unanswered` / `aborted`.
    const pendingHandoffs = await this.queuedHandoffs(conversationId);
    const stopping = live.running ? conversation.abort(ctx) : Promise.resolve();
    // A tool waiting on approval never goes idle, so those prompts are declined as the abort starts.
    if (live.running) this.releaseApprovals(conversationId);
    await stopping;
    const interrupted = await this.markInterruptedHandoffs(pendingHandoffs);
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
  private async requeueWithdrawn(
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

  /** What 「全部停止」 would stop, without touching anything. The confirm dialog lists exactly this (§1). */
  async previewStopAll(botId: string, conversationId: string): Promise<StopAllPreview> {
    const initiated = this.work.listInitiated(botId, conversationId);
    return {
      botId,
      conversationId,
      turn: (await this.liveState(conversationId)).running,
      willStop: {
        tasks: initiated.tasks.map(toStopAllTask),
        subagents: initiated.subagents.map(toStopAllSubagent),
      },
      kept: initiated.kept,
      queuedUserMessages: await this.queuedUserMessageCount(conversationId),
      truncated: initiated.truncated,
    };
  }

  /**
   * 「全部停止」(C1-c): stop this bot's current round, then every work order it started (downstream included) and
   * its own private subagents, then scan once more for work created while the stop was running.
   *
   * Deliberately **not** `abort(ctx, { background: true })`: that walks the whole ownership tree, which also kills
   * the scheduled run hanging on the same dm (`scheduler.ts` creates runs with `background: true`), and it neither
   * closes board rows nor subagent rows (§3). Every item goes through the existing `cancelTask` / `cancelSubagent`
   * so the rows say `cancelled` and the children keep the same recursive rules.
   *
   * Nothing throws for a single item: it lands in `failed` and the rest continues (§4). `options.beforeRescan` is a
   * test-only seam for the "work created during the stop" race — the HTTP route never passes it.
   *
   * `options.fromOwnRun` says the caller **is** the conversation's own round — `stop_all_work` called by the model
   * (G-60). Step 1 then must not abort: `Conversation.abort()` only resolves once the scope is idle, and the tool task
   * running this call is part of that scope, so the two wait for each other and the round never returns (measured:
   * 4 minutes, one provider request). `{ background: true }` does not rescue it either — this file aborts through
   * `BACKGROUND_CONTEXT`, so `abortConversation` would `waitForTask()` our own task too. The queue is therefore left
   * where it is (nothing withdrawn, so there is nothing to lose: D118 holds by construction) and the round is ended
   * at its own boundary by the tool result's `control.terminate` — no second model request. Approval prompts are still
   * declined, or a sibling tool blocked on one would keep the round from ever reaching that boundary.
   */
  async stopAllWork(
    botId: string,
    options: {
      conversationId: string;
      reason?: string;
      beforeRescan?: () => void | Promise<void>;
      /** The tool is running inside this conversation's own round: skip the self-abort (G-60). */
      fromOwnRun?: boolean;
    },
  ): Promise<StopAllResult> {
    const conversationId = options.conversationId;
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
    const reason = (options.reason ?? '').trim() || '全部停止';
    const turn = (await this.liveState(conversationId)).running;

    // 1. The current round. From the round's own tool (G-60) this cannot be an abort — see the doc comment; the round
    // ends through the tool result's `control.terminate` instead, and the queue is never touched.
    let interrupted: BoardTask[] = [];
    let withdrawn: QueuedInput[] = [];
    if (options.fromOwnRun) {
      if (turn) this.releaseApprovals(conversationId);
    } else {
      // The ordinary abort (never `background`), keeping the withdrawn queue in hand: it is replayed at the end, in
      // the original order (D118), so a stop still never eats a message.
      ({ interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId));
    }

    const seen = new Set<string>();
    const seenSubagents = new Set<string>();
    const failed: StopAllFailure[] = [];
    let truncated = false;

    // 2+3. The roots dispatched straight from an origin, and the subagents spawned on one. Downstream work is
    // cancelled by `cancelTask` itself (same `seen`, so nothing is attempted twice); a subagent hanging on the dm
    // is **not** in `cancelOwnedWork`'s reach (it sweeps work-order sessions), which is why step 3 exists.
    const first = this.work.listInitiated(botId, conversationId);
    truncated = truncated || first.truncated;
    failed.push(
      ...(
        await this.work.stopInitiated({
          botId,
          reason,
          tasks: first.roots,
          subagents: first.subagents,
          seen,
          seenSubagents,
        })
      ).failed,
    );

    // 4. One more scan: anything created while the stop was running is cancelled too. Work that appears *during*
    // this pass is reported in `left` instead of triggering a third round.
    await options.beforeRescan?.();
    const second = this.work.listInitiated(botId, conversationId);
    truncated = truncated || second.truncated;
    failed.push(
      ...(
        await this.work.stopInitiated({
          botId,
          reason,
          tasks: second.roots.filter((task) => !seen.has(task.id)),
          subagents: second.subagents.filter((run) => !seenSubagents.has(run.id)),
          seen,
          seenSubagents,
        })
      ).failed,
    );
    const final = this.work.listInitiated(botId, conversationId);
    const left: StopAllLeft[] = [
      ...final.tasks.map((task) => ({ id: task.id, kind: 'task' as const, title: task.title })),
      ...final.subagents.map((run) => ({ id: run.id, kind: 'subagent' as const, title: run.title })),
    ];

    // What actually ended up terminal, read back from the rows rather than guessed from the calls: a downstream
    // work order is cancelled inside `cancelTask`'s recursion and never appears in a pass's own return value, yet
    // the note and the counters must include it. D42's `failed` verdict on a withdrawn hand-off is kept as-is.
    const stoppedTasks = new Map<string, BoardTask>();
    const stoppedSubagents = new Map<string, SubagentRun>();
    for (const row of interrupted) stoppedTasks.set(row.id, row);
    for (const initiated of [first, second]) {
      for (const task of initiated.tasks) {
        if (stoppedTasks.has(task.id)) continue;
        const fresh = this.db.getTask(task.id);
        if (fresh?.status === 'cancelled') stoppedTasks.set(fresh.id, fresh);
      }
      for (const run of initiated.subagents) {
        if (stoppedSubagents.has(run.id)) continue;
        const fresh = this.db.getSubagent(run.id);
        if (fresh?.status === 'cancelled') stoppedSubagents.set(fresh.id, fresh);
      }
    }

    // 5. Replay the queue and say what happened. A replay that throws halfway keeps what it already put back and
    // reports `requeueFailed` — the withdrawn list lives in memory, so retrying cannot recover the rest (§4).
    const progress = { requeuedUserMessages: 0, requeueFailed: false };
    try {
      await this.requeueWithdrawn(conversation, withdrawn, ctx, progress);
    } catch (error) {
      progress.requeueFailed = true;
      log.warn(`stop-all could not put every withdrawn input back into ${conversationId}`, error);
    }
    await this.noteInterruptedHandoffs(conversation, interrupted, ctx);

    const stoppedTaskRows = [...stoppedTasks.values()];
    const stoppedSubagentRows = [...stoppedSubagents.values()];
    const text = stopAllMessage({
      tasks: stoppedTaskRows.length,
      subagents: stoppedSubagentRows.length,
      turn,
      truncated,
    });
    if (text) await this.writeSystemNote(conversation, text);

    return {
      ok: true,
      // 动过手之前读的 `turn`：它同时决定系统提示和工具输出，别用「停了 0 项」反推（G-25）。
      turn,
      stopped: {
        tasks: stoppedTaskRows.map(toStopAllTask),
        subagents: stoppedSubagentRows.map(toStopAllSubagent),
        routines: [],
      },
      kept: final.kept,
      failed,
      left,
      requeuedUserMessages: progress.requeuedUserMessages,
      requeueFailed: progress.requeueFailed,
      truncated,
    };
  }

  /** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
  private async queuedUserMessageCount(conversationId: string): Promise<number> {
    const queued = await this.snapshotQueuedInputs(conversationId);
    return queued.filter((item) => (item.entry?.kind ?? 'app.chat') === 'app.chat').length;
  }

  /** A display-only `app.note` — the same shape `noteInterruptedHandoffs` uses: visible in the chat, never an input. */
  private async writeSystemNote(conversation: Conversation, text: string): Promise<void> {
    await conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
  }

  async abortThread(conversationId: string): Promise<void> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return;
    // The stop button stops the current round only. Queued hand-offs are closed (D42) and every other queued
    // message is put back — a stop must not swallow a reply the user is waiting for (D118).
    const { interrupted, withdrawn } = await this.abortWithQueueRecovery(conversation, conversationId);
    await this.requeueWithdrawn(conversation, withdrawn, ctx);
    await this.noteInterruptedHandoffs(conversation, interrupted, ctx);
  }

  /**
   * Say in the conversation itself that an abort dropped queued hand-offs — visible where the user is looking,
   * and to the model on its next turn. An interrupt must never remove work silently.
   */
  private async noteInterruptedHandoffs(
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

  /**
   * Interrupt the current in-flight run and move this queued item to be executed immediately,
   * keeping all other queued inputs in their original order behind it.
   */
  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const conversation = await this.harness.conversation(cid, ctx);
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
      (await this.harness.commit(async (tx) => {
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
  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return this.threadQuery.transcript(conversationId, limit);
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
    return this.threadQuery.transcriptWindow(conversationId, limit);
  }

  /**
   * The current topic of the conversation a work order or a private subagent actually ran in (D131).
   *
   * A dedicated session has no reset, so the topic is the whole session. A historical row whose
   * `taskConversationId` was backfilled from the dm shows that dm's current topic. Subagent ids are
   * resolved the same way when they are not board rows.
   */
  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    const board = this.db.getTask(boardTaskId);
    if (board) {
      const target = executionConversationId(board) || conversationId;
      return this.transcript(target, limit);
    }
    const run = this.db.getSubagent(boardTaskId);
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
    return this.threadQuery.historyPage(conversationId, options);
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
    return this.threadQuery.topics(conversationId, maxRecords);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) {
      return { conversationId, running: false, partial: '', partialThinking: '', tools: [], compactions: [], compactionFailure: null };
    }
    const watch = await conversation.watch(ctx);
    const state = this.liveFrom(watch.value);
    await watch.stop();
    return state;
  }

  /** Detach from a conversation's view, stopping its watch and clearing subscriptions. */
  unsubscribe(conversationId: string): void {
    const existing = this.subscriptions.get(conversationId);
    if (existing) {
      existing.stop();
    }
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

    // Opening a subscription awaits storage; a rejection here used to be an unhandled rejection (which ends
    // the process on Node >= 15) and left the entry in `subscriptions` with no watch, so every later
    // `subscribe()` for that conversation returned a zombie. Fail loudly, clean up, and let the next call retry.
    void (async () => {
      try {
        const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
        if (!conversation) {
          if (this.subscriptions.get(conversationId) === subscription) this.subscriptions.delete(conversationId);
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
              const entry = this.toThreadEntry(record);
              if (entry) appended.push(entry);
            }
            if (appended.length > 0) {
              for (const target of listeners) target.onEntries(appended);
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
        if (this.subscriptions.get(conversationId) === subscription) this.subscriptions.delete(conversationId);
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
    return this.live.liveFrom(view);
  }

  private toThreadEntry(record: EntryRecord): ThreadEntry | undefined {
    return this.live.toThreadEntry(record);
  }

  private indexEntry(conversationId: string, record: EntryRecord): void {
    this.live.indexEntry(conversationId, record);
  }

  private migrateLegacyConfig(): void {
    this.migrations.migrateLegacyConfig();
  }

  private migrateLegacyTeamsDir(): void {
    this.migrations.migrateLegacyTeamsDir();
  }

  private async reindexThreads(): Promise<void> {
    const threads = await this.threads.threads();
    for (const thread of threads) {
      this.live.rememberBot(thread.conversationId, thread.botId);
      this.subscribe(thread.conversationId);
    }
    log.info(`observing ${threads.length} thread(s)`);
  }

  // ------------------------------------------------------------------ tasks
  markTaskDriver(conversationId: string, taskId: string): void {
    this.work.markTaskDriver(conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    this.work.clearTaskDriver(conversationId, taskId);
  }

  dispatchDepth(fromConversationId: string): number {
    return this.work.dispatchDepth(fromConversationId);
  }

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    return this.work.assignTask(input);
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
  }): Promise<{ ok: boolean; message: string }> {
    return this.work.messageTask(input);
  }

  /** Resume a work order stopped at its tool-round cap, in the same session (D146). */
  async continueTask(input: { taskId: string; fromBotId?: string }): Promise<{
    ok: boolean;
    message: string;
    already?: boolean;
    round?: number;
  }> {
    return this.work.continueTask(input);
  }

  /** A model run, or a steer/followUp still queued. Display-only writes do not keep a work order in `drain`. */
  async conversationBusy(conversationId: string): Promise<boolean> {
    const id = conversationIdOf(conversationId);
    const [live, inbox] = await Promise.all([
      this.harness.snapshot(LiveDoc, id, ctx),
      this.harness.snapshot(InboxDoc, id, ctx),
    ]);
    if (live?.run) return true;
    return (inbox?.items ?? []).some((item) => item.mode !== 'write');
  }

  /**
   * Close the board rows whose hand-off an interrupt just withdrew.
   *
   * `conversation.abort()` withdraws queued inputs — including this app's task hand-offs (`assign:<id>`) — and
   * settles them `unanswered` with reason `aborted`. The assignment task that would have collected the result is
   * bound to that submission and is settled by the same abort, so the work is gone. Replaying the input is not
   * an option: the base dedupes by `requestId` (a second submit returns the dead submission) and a fresh
   * `requestId` would run the work with nobody collecting it. So the row is closed explicitly — the delegator
   * re-dispatches on purpose — and never left saying `running` (D42).
   *
   * A hand-off is identified by its **request id** (`assign:<boardTaskId>`), never by the entry kind: the same
   * `app.bot-message` kind is also how a task's reply, a `message_task` instruction and a `send_message` arrive,
   * and those are messages that must be replayed, not work to close (D42).
   *
   * `queued`/`running` rows only: a `cancelled` row is `cancel_task`'s business, and a placed hand-off is
   * executing (its reason is not `aborted`), so it is left alone.
   */
  private async queuedHandoffs(conversationId: string): Promise<Array<{ row: BoardTask; submissionId: number }>> {
    const cid = conversationIdOf(conversationId);
    const queued: Array<{ row: BoardTask; submissionId: number }> = [];
    // The hand-off lives in the conversation the task actually runs in (D53): a P1 task's is in its worker, so
    // stopping the *dm* must not withdraw it — `cancel_task` owns that (product decision, D53). The predicate is
    // in SQL (D136) because this runs on every stop, and `executionConversationId` is an indexed expression.
    for (const row of this.db.listTasks({
      status: ['queued', 'running'],
      executionConversationId: conversationId,
      limit: 500,
    })) {
      const submission = await this.harness.commit(
        async (tx) => tx.submissionByRequest(cid, assignRequestId(row.id)),
        ctx,
      );
      // Only a delivery that never entered the transcript can be dropped: `placed` means the target dm took the
      // hand-off and started answering it, so aborting the run leaves work that really ran (and its normal
      // "unfinished" report applies). Recorded **before** the abort, because afterwards both look `unanswered`.
      if (!submission || submission.type !== 'input' || submission.status !== 'queued') continue;
      queued.push({ row, submissionId: Number(submission.id) });
    }
    return queued;
  }

  private async markInterruptedHandoffs(pending: Array<{ row: BoardTask; submissionId: number }>): Promise<BoardTask[]> {
    const marked: BoardTask[] = [];
    for (const { row, submissionId } of pending) {
      const handle = await this.harness.submission(submissionId as SubmissionId, ctx);
      const submission = await handle?.status(ctx);
      if (!submission || submission.type !== 'input') continue;
      if (submission.status !== 'unanswered' || submission.reason !== 'aborted') continue;
      // The row write (status, both interrupt lines, and the `task` event) is Work's: `markInterrupted` is the
      // single exit for board writes now, this path included (D48 step 2 closing item).
      const next = this.work.markInterrupted(row.id);
      if (!next) continue;
      marked.push(next);
    }
    if (marked.length > 0) log.warn(`interrupt withdrew ${marked.length} hand-off(s): ${marked.map((row) => row.id).join(', ')}`);
    return marked;
  }

  /** Re-freeze `app.memory` for a conversation: a write to the memory files must reach the next prompt. */
  private async refreshBeforeDispatch(conversationId: string): Promise<void> {
    try {
      await this.threads.refreshMemory(conversationId);
    } catch (error) {
      // A stale snapshot costs freshness, not correctness: never block a dispatch on it.
      log.warn(`refreshing memory for ${conversationId} before dispatch failed`, error);
    }
  }

  async cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }> {
    return this.work.cancelTask(input);
  }

  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    return this.work.cancelSubagent(input);
  }

  /**
   * Settle the unfinished tasks of a bot that is about to be deleted (D119). Called by `DELETE /api/bots/:id`
   * **before** the bot is removed: the notice names it, and the rows must stop holding the concurrency quota the
   * moment the executor no longer exists.
   */
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    const settled = await this.work.settleTasksOfDeletedBot(input);
    // Its conversations may have a tool waiting on an approval prompt. The executor is gone, so nobody will ever
    // answer it: decline instead of leaving the prompt until some timeout.
    for (const thread of await this.listThreads(input.botId).catch(() => [])) {
      this.approvals.releaseApprovals(thread.conversationId);
    }
    return settled;
  }

  updateTaskProgress(taskId: string, progress: string): void {
    this.work.updateTaskProgress(taskId, progress);
  }

  async sendBotMessage(input: { fromBotId: string; toBotId: string; text: string; mode: 'steer' | 'followUp' }): Promise<{ ok: boolean; message: string }> {
    const target = this.store.getBot(input.toBotId);
    if (!target) return { ok: false, message: `未知 Bot「${input.toBotId}」` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (input.fromBotId === target.id) return { ok: false, message: '不能给自己发消息。' };
    const conversation = await this.threads.ensureDmThread(target.id);
    await this.refreshBeforeDispatch(String(conversation.id));
    const guidance =
      '这是一条单向传话，你的回复不会自动回到对方。要回话请用 send_message；要对方交付一份结果请用 assign_task。';
    await conversation.submit(
      {
        type: 'input',
        content: `[来自 ${input.fromBotId} 的消息]\n${input.text}\n\n${guidance}`,
        whenBusy: input.mode,
        entry: {
          kind: 'app.bot-message',
          data: {
            from: input.fromBotId,
            to: target.id,
            text: input.text,
            direction: 'request',
            at: Date.now(),
          },
        },
      },
      ctx,
    );
    // The sender's own dm gets a display-only copy. A write never becomes an input, so the two windows
    // cannot ping-pong (D131).
    try {
      const sender = await this.threads.ensureDmThread(input.fromBotId);
      await sender.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: target.id,
              text: input.text,
              direction: 'request',
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    } catch (error) {
      log.warn(`writing the sender copy of a message from ${input.fromBotId} to ${target.id} failed`, error);
    }
    return { ok: true, message: `已发送给 ${target.id}。对方的回复不会自动回来；要一份交付请改用 assign_task。` };
  }

  /**
   * `report_to_user` (C1-d / D148): one display-only `app.work-progress` entry, written where the user can see it.
   *
   * Where it lands is the whole point of the change. A call from a worker session (a work order, a private
   * subagent, a scheduled run) used to write a copy into the bot's dm and another into the worker session — and
   * the dm copy carried no work id, so no work card could ever show it (W-h0 measured this). Now: the delegator's
   * conversation for a work order, the parent conversation for a subagent, its own session for a cron run, and the
   * dm only when the bot is actually talking there.
   *
   * Rate limit (§5): only `progress` and `plan_change`, 60 seconds per `<target conversation>:<work key>` bucket.
   * `result`, `blocked` and `decision` always write: they are milestones, and dropping one loses information.
   */
  async reportToUser(input: ReportToUserInput, options: { now?: number } = {}): Promise<ReportToUserResult> {
    const now = options.now ?? Date.now();
    const checked = checkReport(input);
    if ('message' in checked) return { ok: false, code: 'bad_args', message: checked.message };

    const bot = this.store.getBot(input.fromBotId);
    if (!bot) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };
    const source = String(input.conversationId);
    const sourceThread = await this.harness.snapshot(AppThread, conversationIdOf(source), ctx);
    let owner = sourceThread?.botId ?? '';
    if (!owner) {
      try {
        owner = (await this.whoIs(source)).bot.id;
      } catch {
        owner = '';
      }
    }
    if (owner !== bot.id) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };

    // Where this call lands. Order: main session → subagent → work order → scheduled run → bad session.
    const dmId = conversationKey((await this.threads.ensureDmThread(bot.id)).id);
    let target = '';
    let workId: string | undefined;
    let where: 'dm' | 'parent' | 'routine' = 'dm';
    if (source === dmId) {
      target = dmId;
      where = 'dm';
      if (checked.kind === 'decision') workId = `dm:${dmId}`;
    } else {
      const run = this.db.subagentByConversation(source);
      const task = run ? undefined : this.db.taskByConversation(source);
      const scheduled = run || task ? undefined : this.db.scheduledRunByWorkerConversation(source);
      if (run && run.subagentConversationId === source) {
        if (!run.parentConversationId) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
        target = run.parentConversationId;
        workId = run.id;
        where = 'parent';
      } else if (task && executionConversationId(task) === source) {
        if (!task.fromConversationId) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
        target = task.fromConversationId;
        workId = task.id;
        where = 'parent';
      } else if (scheduled && scheduled.workerConversationId === source) {
        target = source;
        workId = scheduled.id;
        where = 'routine';
      } else {
        // A thread that says it is a work session but has no row left is `no_work`; everything else is `bad_session`.
        return sourceThread?.kind === 'task'
          ? { ok: false, code: 'no_work', message: NO_WORK_MESSAGE }
          : { ok: false, code: 'bad_session', message: BAD_SESSION_MESSAGE };
      }
    }
    if (where === 'routine' && checked.kind === 'decision') {
      return { ok: false, code: 'routine_decision', message: ROUTINE_DECISION_MESSAGE };
    }

    const workKey = workId ?? `dm:${dmId}`;
    const bucket = `${target}:${workKey}`;
    const limited = checked.kind === 'progress' || checked.kind === 'plan_change';
    if (limited) {
      const lastAt = this.db.lastProgressAt(bucket);
      if (lastAt !== undefined && now - lastAt < PROGRESS_WINDOW_MS) {
        const seconds = Math.max(1, Math.ceil((PROGRESS_WINDOW_MS - (now - lastAt)) / 1000));
        return {
          ok: true,
          code: 'merged',
          message: `这 60 秒内已有一条进展，这条没有另外写出。约 ${seconds} 秒后可以再写。结果、阻塞和需要决定不受这个限制。`,
        };
      }
    }

    const conversation = await this.harness.conversation(conversationIdOf(target), ctx);
    if (!conversation) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
    const data = {
      ...(workId ? { workId } : {}),
      kind: checked.kind,
      text: checked.text,
      at: now,
      sourceConversationId: source,
      ...(checked.options ? { options: checked.options } : {}),
      ...(checked.kind === 'decision' ? { allowCustom: true } : {}),
    };
    const submission = await conversation.submit(
      { type: 'write', entry: { kind: 'app.work-progress', data: data as unknown as JsonValue } },
      ctx,
    );
    const settled = await submission.wait(ctx);
    const withEntry = settled as { entry?: unknown };
    const progressId =
      withEntry.entry === undefined || withEntry.entry === null ? String(submission.id) : String(withEntry.entry);

    if (checked.kind === 'decision' && workId) {
      try {
        this.db.insertWorkDecision({
          progressId,
          workId,
          parentConversationId: target,
          askerConversationId: source,
          createdAt: now,
        });
        this.db.supersedeWorkDecisions(workId, progressId);
      } catch (error) {
        // The entry stays (it cannot be rolled back); the card is simply not answerable. Say so instead of
        // returning a success the user would misread.
        log.warn(`work decision ${progressId} was written but not recorded`, error);
        return { ok: false, code: 'written', message: '决定卡没有挂上。这次没有写出。', progressId };
      }
    }
    if (limited) {
      try {
        this.db.markProgressAt(bucket, now);
      } catch (error) {
        // One more progress in the window is the cost of a failed write here; never fail the report for it.
        log.warn(`progress rate bucket ${bucket} was not updated`, error);
      }
    }

    const count = checked.options?.length ?? 0;
    const suffix = checked.note ?? '';
    const message =
      checked.kind === 'decision'
        ? where === 'dm'
          ? `已在这条聊天挂出决定卡（${count} 个选项）。${suffix}`
          : `已在上一级会话挂出决定卡（${count} 个选项）。用户回答会送到这个会话，不要在正文里再问一遍。${suffix}`
        : where === 'dm'
          ? '已写到这条聊天。'
          : where === 'parent'
            ? '已写到上一级会话的工作卡，没有直接出现在用户的聊天里。'
            : '已留在这次定时运行里，不会出现在聊天。要给人看的结论写在最终回复里。';
    return { ok: true, code: 'written', message, progressId };
  }

  /** The work's board status: a work order id or a private subagent id. `dm:<id>` has no row. */
  private workStatusOf(workId: string): TaskStatus | undefined {
    if (!workId || workId.startsWith('dm:')) return undefined;
    return this.db.getTask(workId)?.status ?? this.db.getSubagent(workId)?.status;
  }

  /**
   * Why a decision card can no longer be answered (`undefined` = still answerable).
   *
   * `superseded` is stored; the other three are read off the work's status at call time, so a card does not need
   * a write when its work ends. An answered card is never closed — the answer is the record (§4).
   */
  private decisionClosedReason(row: WorkDecision): WorkDecisionClosedReason | undefined {
    if (row.superseded) return 'superseded';
    if (row.workId.startsWith('dm:')) return undefined;
    const status = this.workStatusOf(row.workId);
    // The work row is gone and nobody answered: treat it as stopped (nothing can be delivered any more).
    if (!status) return 'stopped';
    if (status === 'cancelled') return 'stopped';
    if (status === 'failed') return 'failed';
    if (status === 'timeout') return 'timeout';
    return undefined;
  }

  /** Projection for `toThreadEntry` (`LiveViewDeps.decisionOf`): a decision card's answer / closed state. */
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined {
    const row = this.db.getWorkDecision(progressId);
    if (!row) return undefined;
    if (row.answer) return { answeredWith: row.answer };
    const closed = this.decisionClosedReason(row);
    return closed ? { closedReason: closed } : undefined;
  }

  /**
   * `POST /api/work/:id/decisions/:progressId` (D148): record the user's answer and, while the work is still live,
   * deliver it into the asking conversation as one structured input.
   *
   * Both the first write and an identical replay return 200; a different answer on an already answered card is
   * 409 with the stored one. The answer never becomes a bubble in the parent timeline — the card itself changes.
   */
  async answerWorkDecision(input: {
    workId: string;
    progressId: string;
    optionId?: string;
    text?: string;
    now?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.now ?? Date.now();
    const row = this.db.getWorkDecision(input.progressId);
    if (!row) return { status: 404, body: { error: '决定卡不存在' } };
    if (row.workId !== input.workId) return { status: 404, body: { error: '这张决定卡不属于这项工作' } };

    const optionId = (input.optionId ?? '').trim();
    const text = (input.text ?? '').trim();
    if (optionId && text) return { status: 400, body: { error: '选项和自由输入只能有一个' } };
    if (!optionId && !text) return { status: 400, body: { error: '要选择一项或写一句' } };
    if (text && codePoints(text) > 200) return { status: 400, body: { error: '自由输入最长 200 字' } };

    // The options live on the entry itself, so validating one means reading that entry (never a cached copy).
    const parentConversation = await this.harness.conversation(conversationIdOf(row.parentConversationId), ctx);
    const entry = parentConversation ? await this.entryOf(parentConversation, row.progressId) : undefined;
    const options = Array.isArray((entry?.data as { options?: unknown } | undefined)?.options)
      ? ((entry?.data as { options: Array<{ id?: unknown; label?: unknown }> }).options ?? [])
      : [];
    const chosen = optionId ? options.find((option) => String(option.id ?? '') === optionId) : undefined;
    if (optionId && !chosen) return { status: 400, body: { error: '没有这个选项' } };

    if (row.answer) {
      const same = (row.answer.optionId ?? '') === optionId && (row.answer.text ?? '') === text;
      return same
        ? { status: 200, body: { answer: row.answer } }
        : { status: 409, body: { error: '已经回答过', answer: row.answer } };
    }
    const closed = this.decisionClosedReason(row);
    if (closed) return { status: 409, body: { error: '已关闭', closedReason: closed } };

    const answer: WorkDecisionAnswer = { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), at: now };
    const claimed = this.db.answerWorkDecision(input.progressId, answer);
    if (!claimed) return { status: 404, body: { error: '决定卡不存在' } };
    if (claimed.status === 'other') return { status: 409, body: { error: '已经回答过', answer: claimed.answer } };

    const status = this.workStatusOf(row.workId);
    if (claimed.status === 'inserted' && (status === 'queued' || status === 'running')) {
      const content = optionId
        ? `用户选择了「${String(chosen?.label ?? optionId)}」。按这个继续，不要再问一遍。`
        : `用户写了「${text}」。按这个继续，不要再问一遍。`;
      try {
        const asker = await this.harness.conversation(conversationIdOf(row.askerConversationId), ctx);
        if (!asker) throw new Error(`asker conversation ${row.askerConversationId} is gone`);
        await asker.submit(
          {
            type: 'input',
            requestId: `decision:${input.progressId}`,
            whenBusy: 'followUp',
            content,
            entry: {
              kind: 'app.work-answer',
              data: {
                progressId: input.progressId,
                workId: row.workId,
                ...(optionId ? { optionId } : {}),
                ...(text ? { text } : {}),
                at: now,
              },
            },
          },
          ctx,
        );
      } catch (error) {
        // Nothing was delivered, so the card goes back to answerable. A retry reuses the same request id, so it
        // cannot deliver twice; sqlite and pi-durable are deliberately not in one transaction.
        log.warn(`decision ${input.progressId} could not be delivered`, error);
        try {
          this.db.deleteWorkDecision(input.progressId);
        } catch (rollbackError) {
          log.warn(`decision ${input.progressId} could not be rolled back`, rollbackError);
        }
        return { status: 500, body: { error: '没送出' } };
      }
    }
    return { status: 200, body: { answer: claimed.answer } };
  }

  /**
   * Deliver one file into the conversation the tool is running in (`send_file`).
   *
   * The interesting part is what it does **not** do: nothing here goes through `storeAttachments` / `modelContent`
   * (that is the inbound direction, and would put the bytes into the model context as base64), and the entry it
   * writes is display-only — `isDisplayOnly` in pi-durable settles such a write straight to `done` without
   * appending a user message, so the delivery never re-runs the conversation and never edits the assistant message
   * that is still being written.
   *
   * Every failure happens **before** the entry is written, so a refused call leaves the transcript exactly as it
   * was and the model gets a Chinese reason it can act on. A copy that cannot be accompanied by an entry is rolled
   * back; a rollback that fails leaves an orphan and is logged, and still writes no entry.
   */
  async sendFile(input: {
    botId: string;
    conversationId: string;
    rawPath: string;
    caption?: string;
    /**
     * Bytes already read **from the conversation's machine** (R-f). Present only when the conversation runs on a
     * remote environment: `send_file` then never resolves the path here, so a file of the same name on this server
     * cannot be delivered by mistake. What follows (type / magic / quota / copy) is the same code either way.
     */
    source?: OutboundSourceBytes;
  }): Promise<{ ok: boolean; code: OutboundCode; message: string }> {
    const bot = this.store.getBot(input.botId);
    const conversation = await this.harness.conversation(conversationIdOf(input.conversationId), ctx);
    if (!bot || !conversation) {
      return { ok: false, code: 'not_found', message: '会话或 Bot 不存在，无法投递文件。' };
    }
    const thread = await this.harness.snapshot(AppThread, conversationIdOf(input.conversationId), ctx);

    let delivery: OutboundDelivery;
    try {
      const archived = thread?.archived === true;
      const round = await this.currentRoundUsage(conversation);
      delivery = input.source
        ? prepareOutboundBytes({ botId: bot.id, archived, round, source: input.source })
        : prepareOutboundFile({
            botId: bot.id,
            root: this.store.resolveCwd(bot),
            rawPath: input.rawPath,
            archived,
            round,
          });
    } catch (error) {
      const failure =
        error instanceof OutboundFileError
          ? error
          : new OutboundFileError('disk_error', `投递文件失败：${error instanceof Error ? error.message : String(error)}`);
      this.auditSendFile(input, 'denied', failure.code);
      log.warn(`send_file refused bot=${bot.id} conversation=${input.conversationId} ${auditDetail({ code: failure.code })}`);
      return { ok: false, code: failure.code, message: failure.message };
    }

    try {
      await conversation.submit(
        botFileSubmission({ caption: input.caption, delivery, at: Date.now() }),
        ctx,
      );
    } catch (error) {
      // The copy exists but no entry will ever point at it: drop it instead of leaving an orphan.
      if (!removeQuietly(delivery.path)) {
        log.error(
          `send_file orphan copy bot=${bot.id} conversation=${input.conversationId} stored=${delivery.storedName}: the conversation write failed and the copy could not be removed`,
        );
      }
      this.auditSendFile(input, 'denied', 'conversation_error', delivery);
      log.warn(
        `send_file conversation write failed bot=${bot.id} conversation=${input.conversationId} ${auditDetail({ code: 'conversation_error', ext: delivery.ext, bytes: delivery.bytes, displayName: delivery.displayName })}`,
      );
      return {
        ok: false,
        code: 'conversation_error',
        message: `文件已复制但写入会话失败，没有投递成功（${error instanceof Error ? error.message : String(error)}）。`,
      };
    }

    this.auditSendFile(input, 'allowed', 'ok', delivery);
    log.info(
      `send_file bot=${bot.id} conversation=${input.conversationId} ${auditDetail({ code: 'ok', ext: delivery.ext, bytes: delivery.bytes, displayName: delivery.displayName })}`,
    );
    return { ok: true, code: 'ok', message: describeDelivery(delivery) };
  }

  /**
   * Delete one attachment of one `send_file` delivery (D115).
   *
   * The transcript is append-only, so "delete" is two facts: a tombstone entry (`app.bot-file-removed`) that
   * readers filter on, and — when nothing else points at it — the physical file going away. The delivery entry
   * itself is never edited: readers consult the tombstone, and replaying the log rebuilds the same view.
   *
   * Ordering matters:
   * 1. validate everything (conversation, bot ownership, entry kind, index, URL) before writing anything;
   * 2. scan the conversation once to learn both "already removed?" and "who else references this file?";
   * 3. append the tombstone (the durable half);
   * 4. unlink only when the scan found no other reference — a forwarded message keeps its copy.
   *
   * The scan is the expensive part and it is bounded; see `ATTACHMENT_SCAN_PAGES`.
   */
  async deleteAttachment(input: {
    conversationId: string;
    entryId: string;
    index: number;
  }): Promise<DeleteAttachmentResult> {
    const conversationId = String(conversationIdOf(input.conversationId));
    const cid = conversationIdOf(conversationId);
    const conversation = await this.harness.conversation(cid, ctx);
    if (!conversation) {
      return { ok: false, code: 'conversation_not_found', message: `会话不存在：${conversationId}` };
    }
    // Ownership, the same way every other route decides it: the conversation belongs to a bot, and an attachment
    // of *that* bot's uploads dir is the only thing deletable from it.
    const botId =
      this.threads.botIdOf(conversationId) ?? (await this.threads.thread(conversationId))?.botId ?? undefined;
    if (!botId) {
      return { ok: false, code: 'conversation_not_found', message: `会话没有归属的 Bot，不能删除附件：${conversationId}` };
    }

    const target = await this.entryOf(conversation, input.entryId);
    if (!target) return { ok: false, code: 'entry_not_found', message: `条目不存在：${input.entryId}` };
    if (target.kind !== 'app.bot-file') {
      return {
        ok: false,
        code: 'not_a_bot_file',
        message: `只有 Bot 投递的文件可以删除附件（这条是 ${target.kind}）`,
      };
    }
    const attachments = Array.isArray((target.data as { attachments?: unknown } | undefined)?.attachments)
      ? ((target.data as { attachments: unknown[] }).attachments as Array<{ name?: string; url?: string }>)
      : [];
    if (attachments.length === 0) {
      return { ok: false, code: 'no_attachments', message: '这条消息没有附件' };
    }
    if (!Number.isSafeInteger(input.index) || input.index < 0 || input.index >= attachments.length) {
      return {
        ok: false,
        code: 'index_out_of_range',
        message: `附件序号越界：这条消息有 ${attachments.length} 个附件`,
      };
    }
    const attachment = attachments[input.index] as { name?: string; url?: string };
    const parsed = parseUploadUrl(attachment?.url);
    if (!parsed || parsed.botId !== botId) {
      return { ok: false, code: 'foreign_attachment', message: '这个附件不属于当前 Bot，不能删除' };
    }
    const name = typeof attachment.name === 'string' && attachment.name ? attachment.name : parsed.storedName;

    const scan = await this.scanAttachmentReferences(conversation, {
      conversationId,
      entryId: input.entryId,
      index: input.index,
      storedName: parsed.storedName,
    });
    if (scan.hidden) {
      // Repeat delete (a double click, a stale tab). Idempotent success: nothing is written, nothing is unlinked.
      this.live.markAttachmentHidden(conversationId, input.entryId, input.index);
      return { ok: true, alreadyRemoved: true, fileDeleted: false, otherReferences: scan.otherReferences };
    }

    try {
      await conversation.submit(
        botFileRemovedSubmission({
          targetEntryId: input.entryId,
          index: input.index,
          name,
          storedName: parsed.storedName,
          at: Date.now(),
        }),
        ctx,
      );
    } catch (error) {
      return {
        ok: false,
        code: 'write_failed',
        message: `删除记录写入会话失败，附件未删除：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // From here the removal is visible to every reader in this process; the file is only its storage half.
    this.live.markAttachmentHidden(conversationId, input.entryId, input.index);
    let fileDeleted = false;
    if (scan.otherReferences === 0) {
      const file = resolveUpload(botId, parsed.storedName);
      // A file that is already gone counts as deleted: the goal state, reached by someone else (a GC run, a
      // repeated request that raced this one).
      fileDeleted = file ? removeQuietly(file) : false;
      if (!fileDeleted) {
        log.warn(`delete_attachment bot=${botId} conversation=${conversationId} could not remove the stored copy`);
      }
    }
    invalidateUploadsIndex(botId);

    this.db.audit({
      botId,
      conversationId,
      taskId: null,
      tool: 'delete_attachment',
      capability: 'bot.message',
      decision: 'allowed',
      detail: `entry=${input.entryId} index=${input.index} name=${name} fileDeleted=${fileDeleted} otherRefs=${scan.otherReferences}`,
    });
    log.info(
      `delete_attachment bot=${botId} conversation=${conversationId} entry=${input.entryId} index=${input.index} ` +
        `fileDeleted=${fileDeleted} otherRefs=${scan.otherReferences}`,
    );
    return { ok: true, fileDeleted, otherReferences: scan.otherReferences };
  }

  /** One entry of one conversation, or `undefined` when that id is not an entry of it. */
  private async entryOf(conversation: Conversation, entryId: string): Promise<EntryRecord | undefined> {
    const numeric = Number(entryId);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return undefined;
    const page = await conversation.entries({ order: 'ascending', minEntryId: entryIdOf(entryId) }, 1, undefined, ctx);
    const first = page.items[0];
    return first && String(first.id) === String(entryId) ? first : undefined;
  }

  /**
   * One pass over the conversation (newest first, bounded) answering two questions at once: was this exact
   * attachment already removed, and does any *other* entry or queued input still point at the same stored file?
   *
   * Both answers live in the transcript, so no index has to be maintained and nothing can drift: the cost is one
   * scan of one conversation per delete, and a delete is a rare, user-initiated action — not a hot path.
   */
  private async scanAttachmentReferences(
    conversation: Conversation,
    target: { conversationId: string; entryId: string; index: number; storedName: string },
  ): Promise<{ hidden: boolean; otherReferences: number }> {
    let hidden = false;
    let otherReferences = 0;
    let cursor: Cursor | undefined;
    for (let page = 0; page < ATTACHMENT_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'descending' }, ATTACHMENT_SCAN_PAGE, cursor, ctx);
      for (const record of chunk.items) {
        if (record.kind === BOT_FILE_REMOVED_KIND) {
          const removed = parseBotFileRemoved(record.data);
          if (removed && removed.targetEntryId === String(target.entryId) && removed.index === target.index) {
            hidden = true;
          }
          continue;
        }
        const list = (record.data as { attachments?: unknown } | undefined)?.attachments;
        if (!Array.isArray(list)) continue;
        list.forEach((item: unknown, index: number) => {
          const parsed = parseUploadUrl((item as { url?: unknown } | undefined)?.url);
          if (!parsed || parsed.storedName !== target.storedName) return;
          // The slot being deleted does not count as a reference to itself.
          if (String(record.id) === String(target.entryId) && index === target.index) return;
          otherReferences += 1;
        });
      }
      cursor = chunk.next;
      if (!cursor) break;
    }

    // Queued inputs are not entries yet, but their thumbnails point at the same files: a queued message must not
    // lose its image because an older delivery was deleted.
    try {
      const inbox = await this.harness.snapshot(InboxDoc, conversationIdOf(target.conversationId), ctx);
      for (const item of (inbox?.items ?? []) as Array<{ entry?: { data?: { attachments?: unknown } } }>) {
        const list = item?.entry?.data?.attachments;
        if (!Array.isArray(list)) continue;
        for (const attachment of list) {
          const parsed = parseUploadUrl((attachment as { url?: unknown } | undefined)?.url);
          if (parsed && parsed.storedName === target.storedName) otherReferences += 1;
        }
      }
    } catch (error) {
      // A missing inbox is not a reason to refuse the delete; it is a reason to keep the file (the safe side).
      otherReferences += 1;
      log.warn(`delete_attachment: reading the inbox of ${target.conversationId} failed; keeping the file`, error);
    }

    return { hidden, otherReferences };
  }

  /** Read-only view of `bots/<id>/uploads` for the settings screen (D116). */
  uploadsUsage(): UploadsUsage {
    return uploadsUsage(this.store.listBots().map((bot) => bot.id));
  }

  /** Start the uploads sweep: first run after a short delay, then once a day (`uploads-gc.ts`). */
  startUploadsGc(firstDelayMs?: number, intervalMs?: number): void {
    if (this.uploadsGc) return;
    this.uploadsGc = new UploadsGc({ botIds: () => this.store.listBots().map((bot) => bot.id) });
    this.uploadsGc.start(firstDelayMs, intervalMs);
  }

  /** Run one sweep now (the scheduled one, or a test driving it directly). Never throws. */
  runUploadsGcNow(): UploadsGcResult {
    const gc = this.uploadsGc ?? new UploadsGc({ botIds: () => this.store.listBots().map((bot) => bot.id) });
    return gc.runOnce();
  }

  /** One audit row per attempt, in the existing table and without the absolute path. */
  private auditSendFile(
    input: { botId: string; conversationId: string },
    decision: 'allowed' | 'denied',
    code: OutboundCode,
    delivery?: OutboundDelivery,
  ): void {
    this.db.audit({
      botId: input.botId,
      conversationId: input.conversationId,
      // No board lookup on purpose: the delivery is written to the *current* conversation, which may be a dm or a
      // worker thread, and guessing the task from it would put a wrong id in the log.
      taskId: null,
      tool: 'send_file',
      capability: 'bot.message',
      decision,
      detail: auditDetail({
        code,
        ext: delivery?.ext,
        bytes: delivery?.bytes,
        displayName: delivery?.displayName,
      }),
    });
  }

  /**
   * How much this round has already delivered: walk newest → oldest until the entry that started the round (a
   * model-facing user message) and count the `app.bot-file` entries in between. Paging is capped, so a long
   * conversation without a single user message cannot make this scan unbounded.
   */
  private async currentRoundUsage(conversation: Conversation): Promise<RoundUsage> {
    const usage: RoundUsage = { count: 0, bytes: 0 };
    let cursor: Cursor | undefined;
    for (let page = 0; page < SEND_FILE_ROUND_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'descending' }, SEND_FILE_ROUND_SCAN_PAGE, cursor, ctx);
      const scanned = roundUsage(chunk.items);
      usage.count += scanned.count;
      usage.bytes += scanned.bytes;
      if (scanned.stopped) break;
      cursor = chunk.next;
      if (!cursor) break;
    }
    return usage;
  }


  // -------------------------------------------------------------- security
  async evaluateCall(input: EvaluationInput): Promise<Decision> {
    return this.approvals.evaluateCall(input);
  }

  async requestApproval(input: ApprovalInput): Promise<boolean> {
    return this.approvals.requestApproval(input);
  }

  decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): ApprovalRequest | undefined {
    return this.approvals.decideApproval(id, decision);
  }

  listApprovals(status?: string): ApprovalRequest[] {
    return this.approvals.listApprovals(status);
  }

  /** Decline prompts that are holding a run open, so abort can reach idle. */
  private releaseApprovals(conversationId: string): void {
    this.approvals.releaseApprovals(conversationId);
  }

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
      // The real number, not an estimate: the same provider-reported prompt tokens (input + cacheRead + cacheWrite)
      // the UI's context ring shows, read from the newest assistant entry. That includes the system prompt and the
      // tool schemas, which `JSON.stringify(messages).length / 4` never saw — the panel could show 414k against a
      // 400k trigger while this gate still believed it was below the line. Anything unreadable fails open.
      const tokens = contextTokensOfEntries(view.entries);
      if (tokens === undefined) return true;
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
    /**
     * Who asked: the `memory_search` tool or the UI's `/api/memory-search`. Recorded in the audit row, because
     * "did the bot check memory before dispatching" is only answerable if a bot's own search is distinguishable
     * from a user poking the search box (D47). Required — a default would mislabel one of the two callers.
     */
    via: 'tool' | 'http';
  }): Promise<string> {
    const { bot } = await this.whoIs(input.conversationId);
    const query = input.query.trim();
    if (!query) return '请给出检索关键词。';
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 30);
    const parts: string[] = [];
    let docHits = 0;
    let chunkHits = 0;

    if (input.scope !== 'conversations') {
      const memoryHits = this.searchMemoryDocs(query, bot, limit, input.since);
      docHits = memoryHits.length;
      if (memoryHits.length > 0) parts.push(`【记忆文件】\n${memoryHits.join('\n')}`);
    }
    if (input.scope !== 'memory') {
      const hits = this.searchChunks(query, bot, limit, input.since);
      chunkHits = hits.length;
      if (hits.length > 0) parts.push(`【历史会话】\n${hits.join('\n')}`);
    }

    // Audit (D46): reads were invisible, so "did it check memory before dispatching" could not be answered.
    // One row per search, in the same table as the writes. The counts ride in `source` and `before`/`after`
    // stay **empty on purpose**: the query is user text and must never land in the database.
    this.memoryDb.recordEvent({
      scope: 'bot',
      owner: bot.id,
      op: 'search',
      before: '',
      after: '',
      actor: bot.id,
      source: `memory_search via=${input.via} hits=${docHits + chunkHits} docs=${docHits} chunks=${chunkHits} scope=${input.scope}`,
      conversationId: input.conversationId,
    });

    if (parts.length > 0) return parts.join('\n\n');

    // Nothing found: say so *and* say when the window is a possible reason (D47). Retention keeps the newest
    // 2000 chunks per conversation (D43), so an old decision really can be unsearchable — without this line the
    // bot cannot tell "we never talked about it" from "it fell out of the index".
    const atLimit = this.memoryDb.conversationsAtChunkLimit(bot.id);
    if (atLimit > 0) {
      return (
        `没有找到与「${query}」相关的记忆。\n` +
        `（注意：这个 Bot 有 ${atLimit} 个会话的历史已到检索窗口上限——每会话只保留最近 ${CHUNKS_PER_CONVERSATION} 条，` +
        `更早的内容搜不到；需要时用 session_read 读原始记录。）`
      );
    }
    return `没有找到与「${query}」相关的记忆。`;
  }

  private searchMemoryDocs(query: string, bot: BotConfig, limit: number, since?: number): string[] {
    const owners: { scope: string; owner: string }[] = [
      { scope: 'user', owner: 'global' },
      { scope: 'bot', owner: bot.id },
    ];
    const lines: string[] = [];
    for (const hit of this.memoryDb.searchDocs(query, owners, limit, since)) {
      // Journal files (M-d) get their own hit shape: the day, then the one line that matched. Older than the
      // 90-day window stays on disk but is not searched (02-spec-memory §4).
      const day = journalDayOfPath(hit.path);
      if (day === undefined) {
        lines.push(`· [${hit.scope}] ${path.basename(hit.path)}\n  ${hit.text.slice(0, 300).replace(/\n/g, ' ')}`);
        continue;
      }
      if (!journalWithinWindow(day)) continue;
      const line = journalHitLine(hit.text, query);
      if (line) lines.push(`· [journal ${day}] ${line}`);
    }
    return lines;
  }

  private searchChunks(query: string, bot: BotConfig, limit: number, since?: number): string[] {
    const scopes = [bot.id];
    return this.memoryDb
      .searchChunks(query, scopes, limit, since)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      // `c<conversationId>#e<entryId>`: the two arguments `session_read` needs, written as one locator (M-b).
      .map((hit) => `· [会话 c${hit.conversationId}#e${hit.entryId}] ${hit.text.slice(0, 400).replace(/\n/g, ' ')}`);
  }

  /**
   * Expand a search hit: a window of another conversation's transcript around one entry (M-b).
   *
   * Reads the conversation's entries **by range** instead of calling `transcript()`: `transcript` only holds the
   * current topic and is capped, so a hit older than either could never be opened — the anchor is looked up in the
   * page that actually contains it, and a miss says so instead of silently showing the newest entries.
   */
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
    const conversation = await this.harness.conversation(conversationIdOf(input.targetConversationId), ctx);
    if (!conversation) return `会话 ${input.targetConversationId} 不在可访问范围内。`;

    const size = Math.min(Math.max(input.window, 2), 60);
    const half = Math.floor(size / 2);
    const anchor = (input.aroundEntryId ?? '').trim();
    if (!anchor) {
      const page = await conversation.entries({ order: 'descending' }, size, undefined, ctx);
      return this.renderEntryWindow([...page.items].reverse());
    }

    const id = Number(anchor);
    if (!Number.isInteger(id) || id <= 0) return '没有找到该条目。';
    const from = Math.max(1, id - half);
    const page = await conversation.entries(
      { order: 'ascending', minEntryId: entryIdOf(String(from)) },
      size + half,
      undefined,
      ctx,
    );
    const slice = page.items.filter((record) => Number(record.id) <= id + half);
    if (!slice.some((record) => Number(record.id) === id)) return '没有找到该条目。';
    return this.renderEntryWindow(slice);
  }

  private renderEntryWindow(records: EntryRecord[]): string {
    const lines: string[] = [];
    for (const record of records) {
      const entry = this.toThreadEntry(record);
      if (!entry) continue;
      lines.push(`[${entry.role}${entry.toolName ? `:${entry.toolName}` : ''}] ${entry.text.slice(0, 800)}`);
    }
    return lines.join('\n\n');
  }

  /**
   * The newest user message of a conversation, read through the same `toThreadEntry` mapping the transcript uses so
   * "user" means exactly what the UI shows. A read failure is logged and treated as "no user words": the only cost of
   * an empty answer is a missing `pin`, never a failed write (M-c).
   */
  async lastUserMessage(conversationId: string): Promise<string> {
    try {
      const conversation = await this.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return '';
      const page = await conversation.entries({ order: 'descending' }, 20, undefined, ctx);
      for (const record of page.items) {
        const entry = this.toThreadEntry(record);
        if (entry?.role === 'user' && entry.text.trim()) return entry.text;
      }
    } catch (error) {
      log.warn(`reading the last user message of ${conversationId} failed`, error);
    }
    return '';
  }

  /**
   * Skills this bot can see: its own directory, then the user-level `~/.agents/skills`. One resolver
   * (`domain/skills.ts`) feeds the tools and the prompt index, so they cannot disagree; the scans are
   * cached per root in `domain/skills-cache.ts` (K-a), keyed by mtime, so a prompt render costs
   * `readdir + stat` instead of a `readFile` + YAML parse per skill.
   */
  listSkills(botId: string): Skill[] {
    return skillIndexCache.indexFor(botId);
  }

  /** `listSkills` plus the shadowing between the two roots, for the settings panel (`GET /api/skills/:botId`). */
  skillCatalog(botId: string): SkillCatalog & { roots: { private: string; shared: string } } {
    return { ...skillIndexCache.catalogFor(botId), roots: skillRootPaths(botId) };
  }

  readSkill(botId: string, name: string): SkillReadResult {
    return readSkillBody(this.listSkills(botId), name);
  }

  /** Files next to a `SKILL.md` (K-b). Resolved from the cached index, listed from disk on every call. */
  listSkillFiles(botId: string, name: string): SkillFileListing {
    const found = findSkill(this.listSkills(botId), name);
    if (found.ok === false) return found;
    return { ok: true, ...skillFileListing(found.skill) };
  }

  /** One helper file of a skill (K-b): same path rules as `skill_save`'s `files`, resolved before any read. */
  readSkillFile(botId: string, name: string, file: string): SkillFileReadResult {
    const found = findSkill(this.listSkills(botId), name);
    if (found.ok === false) return { ok: false, reason: found.reason, path: file };
    return readSkillHelper(found.skill, file);
  }

  /**
   * `skill_save` (K-d): write into this bot's private root only, then one `skill_events` row. Every check and
   * the disk write live in `domain/skill-save.ts`; the audit row is here because the DB is the platform's.
   * No cache call afterwards: the new `SKILL.md` moves its own mtime/size, so the index key self-heals.
   */
  saveSkill(input: SkillSaveInput & { botId: string; conversationId?: string }): SkillSaveResult {
    const { botId, conversationId, ...rest } = input;
    const result = savePrivateSkill({ botId, ...rest });
    if (result.ok === false) return result;
    const description = collapseWhitespace(rest.description ?? '').slice(0, 60);
    this.db.recordSkillEvent({
      botId,
      name: result.name,
      op: 'save',
      overwrite: !result.created,
      conversationId: conversationId ?? null,
      summary: `${result.created ? '新建' : '覆盖'}技能 ${result.name}（私有）：写入 ${result.written.join('、')}；描述「${description}」${result.overridesShared ? '；共享目录有同名技能，本 Bot 改用私有这份' : ''}`,
    });
    return result;
  }

  // ---------------------------------------------------------------- status
  botStatuses(): Record<string, 'idle' | 'busy'> {
    const statuses: Record<string, 'idle' | 'busy'> = {};
    for (const bot of this.store.listBots()) {
      statuses[bot.id] =
        this.db.countRunning(bot.id) > 0 || this.db.countRunningSchedules(bot.id) > 0 ? 'busy' : 'idle';
    }
    return statuses;
  }

  // --------------------------------------------------------- scheduled tasks
  listScheduledTasks(botId?: string): ScheduledTask[] {
    return this.scheduler.list(botId);
  }

  getScheduledTask(id: string): ScheduledTask | undefined {
    return this.scheduler.get(id);
  }

  listScheduledTaskRuns(scheduleId: string, limit = 30): ScheduledTaskRun[] {
    return this.scheduler.listRuns(scheduleId, limit);
  }

  getScheduledTaskRun(runId: string): ScheduledTaskRun | undefined {
    return this.scheduler.getRun(runId);
  }

  async createScheduledTask(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.create(input);
  }

  async updateScheduledTask(
    id: string,
    patch: UpdateScheduledTaskPatch,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.update(id, patch, actorBotId);
  }

  pauseScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.pause(id, actorBotId);
  }

  resumeScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }> {
    return this.scheduler.resume(id, actorBotId);
  }

  triggerScheduledTaskNow(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun } | { ok: false; message: string }> {
    return this.scheduler.triggerNow(id, actorBotId);
  }

  cancelScheduledTaskRun(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; schedule: ScheduledTask; message: string } | { ok: false; message: string }> {
    return this.scheduler.cancelCurrentRun(id, actorBotId);
  }

  /**
   * 「让它跟进」（S-a / D151）：把一条已经直投的运行变成一次叫醒。幂等靠 `sched-notify:<runId>` 这个 requestId。
   * 卡片没写上（`notified_at` 为 null）的返回 409：没东西可跟进。
   */
  followScheduledRun(
    scheduleId: string,
    runId: string,
  ): Promise<{ ok: true } | { ok: false; status: 404 | 409 | 500; message: string }> {
    return this.scheduler.followScheduledRun(scheduleId, runId);
  }

  deleteScheduledTask(
    id: string,
    actorBotId?: string,
  ): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
    return this.scheduler.delete(id, actorBotId);
  }

  deleteScheduledTasksForBot(botId: string): Promise<number> {
    return this.scheduler.deleteForBot(botId);
  }

  get harnessInstance(): Harness {
    return this.harness;
  }

  /**
   * P-e 前半（D176）：终态工单 / 分身的回收站。规格 `docs/refactor/10-spec-phase3.md` §4。
   *
   * 两步，各自独立（一步失败不跳过另一步，也不会让 `start()` / 24 小时扫因为一行数据停住）：
   *
   * 1. **物理删**：trash 里 `trashed_at` 满 7 天的行。删之前 `VACUUM INTO` 一份 `bot.db`（留 2 份）；
   *    备份失败这一轮一条都不删（`deferred`），下一轮再试。
   * 2. **搬进 trash**：每 Bot 终态行超过 500 的溢出部分，且 `completed_at` 早于 90 天，且 harness 里不活着。
   *    harness 读不到 = 这一轮不搬（`liveHarnessTaskIds()` 抛错 → 整个 step 记失败），绝不「读不到就当没有」。
   *
   * 不碰 `routine_run`（定时运行有自己的每计划 50 条窗口），不删会话正文（`runtime.db` 没有 GC 合同）。
   */
  async applyWorkItemRetention(
    options: {
      now?: number;
      /** 注入点：harness 里还活着的任务 id。缺省读 `inspect()`；测试与 24 小时扫可以显式给。 */
      liveHarnessTaskIds?: ReadonlySet<string>;
      /** 注入点：物理删除之前的备份。缺省 `VACUUM INTO` 到 `<data>/backups/retention/`。 */
      backup?: () => Promise<void> | void;
    } = {},
  ): Promise<WorkItemRetentionResult> {
    const now = options.now ?? Date.now();
    const result: WorkItemRetentionResult = {
      ok: true,
      trashed: 0,
      purged: 0,
      deferred: 0,
      candidates: 0,
      failures: [],
    };
    const step = async (label: string, run: () => Promise<void> | void): Promise<void> => {
      try {
        await run();
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${label}: ${message}`);
        log.warn(`retention: ${label} failed`, error);
      }
    };
    // 1）物理删：只读 trash 表，不需要 harness。
    await step('workItemsTrash', async () => {
      const pruned = await pruneWorkItemTrash(this.db.db, {
        now,
        backup: options.backup ?? (() => this.backupBeforeWorkItemPurge(now)),
      });
      result.purged = pruned.removed.length;
      result.deferred = pruned.deferred;
      // 备份失败不是抛错（行还在，什么都没丢），但它是**要报出来的失败**：否则「备份一直失败、一条都没删」
      // 会在 `/health` 与日志里静静躺着。
      if (pruned.deferred > 0) {
        result.ok = false;
        result.failures.push(`workItemsTrash: 备份失败，${pruned.deferred} 条过期行这一轮没有物理删：${pruned.error ?? 'unknown'}`);
      }
    });
    // 2）搬进 trash：先按年龄 + 条数选，再按 harness 状态排。
    await step('workItemsRetention', async () => {
      const picked = selectWorkItemTrashCandidates(this.db.db, { now });
      result.candidates = picked.candidates.length;
      if (picked.candidates.length === 0) return;
      const live = options.liveHarnessTaskIds ?? (await this.liveHarnessTaskIds());
      const movable = picked.candidates.filter((row) => row.runtimeTaskId === null || !live.has(row.runtimeTaskId));
      if (movable.length === 0) return;
      const moved = moveWorkItemsToTrash(
        this.db.db,
        movable.map((row) => row.id),
        { now },
      );
      result.trashed = moved.moved.length;
      log.info(
        `retention: ${moved.moved.length} 条终态工单 / 分身移进回收站（保留 ${WORK_ITEM_TRASH_RETENTION_DAYS} 天），` +
          `涉及 ${picked.perBot.length} 个 Bot，跳过 ${picked.candidates.length - movable.length} 条 harness 仍在推进的`,
      );
    });
    return result;
  }

  /**
   * harness 里还能推进的任务 id（`LIVE_HARNESS_STATES`）。读失败就抛：调用方把整步记为失败、这一轮一条都不搬。
   *
   * 只取 id + `state.kind`，与 `staleRunningWork()` 同一份判据来源（`inspect()`），不另开一条读法。
   */
  private async liveHarnessTaskIds(): Promise<Set<string>> {
    const inspection = await this.harness.inspect(ctx);
    const live = new Set<string>();
    for (const task of inspection.tasks) {
      if ((LIVE_HARNESS_STATES as readonly string[]).includes(task.state.kind)) live.add(String(task.record.id));
    }
    return live;
  }

  /**
   * 物理删回收站行之前的那一份 `bot.db`（规格 §4：「第一次物理删除之前 `VACUUM INTO`，留最近 2 份；备份失败就跳过物理删除」）。
   *
   * 目录是 `<data>/backups/retention`：**不能**和升级备份（`backups/`，按份数留 5）或每日备份（`backups/daily`，
   * 按天数留 7）混放——`pruneBackups` 扫它拿到的整个目录，三种保留策略混在一起会互相删对方的文件。
   * 走 `backupDatabases`（`VACUUM INTO` + 子进程 `integrity_check`），与升级 / 每日备份同一条路径。
   */
  private async backupBeforeWorkItemPurge(now: number): Promise<void> {
    const report = await backupDatabases({
      dataDir: PATHS.data,
      dir: path.join(PATHS.data, 'backups', 'retention'),
      targets: ['bot.db'],
      keep: 2,
      cleanupOnFailure: true,
      now: () => now,
    });
    if (report.files.length === 0) throw new Error('bot.db 的备份文件为空，这一轮不物理删');
  }

  /**
   * Retention (D43). Three tables grow without bound and none of them is a source of truth: `memory.db`'s
   * `chunks` (a derived search index — rebuildable from the transcript), `bot.db`'s `audit` (a log) and its
   * answered `approvals` (history). Trim them once per start.
   *
   * Each step is isolated: a failing prune only warns and never aborts the start, and one bad table does not
   * skip the others. `runtime.db` is deliberately absent — it belongs to the harness, which has no GC contract.
   */
  async applyRetention(): Promise<{
    ok: boolean;
    chunks: number;
    audit: number;
    approvals: number;
    /** P-e：这一轮搬进回收站的工单 / 分身行数（`retention-trash.ts`）。 */
    workItemsTrashed: number;
    /** P-e：这一轮从回收站里物理删掉的行数。 */
    workItemsPurged: number;
    failures: string[];
  }> {
    const result = {
      ok: true,
      chunks: 0,
      audit: 0,
      approvals: 0,
      workItemsTrashed: 0,
      workItemsPurged: 0,
      failures: [] as string[],
    };
    const step = (label: string, run: () => void) => {
      try {
        run();
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${label}: ${message}`);
        log.warn(`retention: pruning ${label} failed`, error);
      }
    };
    let conversations = 0;
    step('chunks', () => {
      const pruned = this.memoryDb.pruneChunks();
      result.chunks = pruned.removed;
      conversations = pruned.conversations;
    });
    step('audit', () => {
      result.audit = this.db.pruneAudit();
    });
    step('approvals', () => {
      result.approvals = this.db.pruneTerminalApprovals();
    });
    let scheduleRuns = 0;
    step('scheduleRuns', () => {
      scheduleRuns = this.db.pruneScheduledTaskRuns();
    });
    // P-e（D176）：工单 / 分身的回收站。异步（要先问 harness 哪些行还活着），所以不走上面的同步 `step`；
    // 它自己内部逐步隔离（备份失败不删、harness 读不到不搬），返回的失败并进同一份 `failures`。
    const workItems = await this.applyWorkItemRetention();
    result.workItemsTrashed = workItems.trashed;
    result.workItemsPurged = workItems.purged;
    if (workItems.ok !== true) {
      result.ok = false;
      result.failures.push(...workItems.failures);
    }
    if (result.chunks || result.audit || result.approvals || scheduleRuns) {
      log.info(
        `retention: pruned ${result.chunks} chunk(s) across ${conversations} conversation(s), ` +
          `${result.audit} audit row(s), ${result.approvals} approval(s), ${scheduleRuns} scheduled run(s)`,
      );
    }
    return result;
  }

  /**
   * Startup reconciliation between the board and the harness.
   *
   * A phase that throws (target bot deleted, its `home` unreadable) leaves the board row `running` forever, and
   * `runtime.concurrency` counts those rows — so stale rows silently lock a bot out of new work. Here every
   * non-terminal row is checked against the harness' live tasks; rows with no live task are marked failed.
   *
   * Deliberately conservative:
   * - rows without `runtimeTaskId` are **skipped**: `assignTask` writes the board first and the runtime id right
   *   after the create commit, so an empty id cannot be judged from here (a crash inside that window looks the
   *   same as a row about to be dispatched);
   * - terminal rows are never touched, so this is idempotent and safe to run on every start;
   * - any failure (inspect or write) only logs: a reconciliation bug must not keep the platform from starting.
   */
  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    return this.work.reconcileBoardTasks();
  }

  /** Startup pass for `subagent_runs` left `running` after the harness task is gone (D131). */
  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    return this.work.reconcileSubagentRuns();
  }

  /**
   * 「看板说在跑、但已经没人能推进」的行（G-31）。`/health` 读快照、`GET /api/system/stale-work` 取实时结果，
   * 两处共用这一份判定（实现在 `WorkService.staleRunningWork()`，阈值见 `src/runtime/stale-work.ts`）。
   */
  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    return this.work.staleRunningWork(options);
  }

  async tasks(): Promise<BoardTask[]> {
    return this.work.tasks();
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

