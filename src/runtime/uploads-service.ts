import fs from 'node:fs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { InboxDoc } from '@earendil-works/pi-durable';
import type { Conversation, Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { resolveUpload } from '../media/inbound-attachments.js';
import type { BotDb } from '../db.js';
import { resolveBotMaxAttachmentBytes } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import {
  BOT_FILE_REMOVED_KIND,
  OutboundFileError,
  auditDetail,
  botFileRemovedSubmission,
  botFileSubmission,
  describeDelivery,
  parseBotFileRemoved,
  prepareOutboundBytesAsync,
  prepareOutboundFileAsync,
  prepareRemoteOutboundFileAsync,
  removeQuietly,
  roundUsage,
} from '../media/outbound-files.js';
import type { OutboundCode, OutboundDelivery, OutboundSourceBytes, RoundUsage } from '../media/outbound-files.js';
import {
  UploadsGc,
  invalidateUploadsIndex,
  markUploadInFlight,
  parseUploadUrl,
  uploadsUsage,
} from '../media/uploads-gc.js';
import type { UploadsGcResult, UploadsUsage } from '../media/uploads-gc.js';
import { pruneUploadsTrash } from '../domain/uploads-trash.js';
import { AppThread } from '../domain/docs.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { createLiveView } from './live-view.js';
import type { ThreadService } from './threads.js';

const log = createLogger('uploads');
const ctx: Context = BACKGROUND_CONTEXT;

/** `send_file` 的单轮配额扫描：新到旧翻页，遇到本轮开头的输入就停（原生看 model 用户消息，ACP 看 wake 标记与输入类 kind；见 `roundUsage`）。 */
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
 * `uploads-service.ts` 的依赖（C1-i 第一刀）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` 由 `start()` 装上，所以这两个走取值函数（与 `WorkService` 同一
 * 种写法）。`entryOf` 是 `Platform` 上的私有读取，决定卡的回答（`answerWorkDecision`）与删附件共用一处实现，
 * 本刀不搬它，注入进来。
 */
export interface UploadsServiceDeps {
  db: BotDb;
  store: DomainStore;
  harness: () => Harness;
  threads: ThreadService;
  live: ReturnType<typeof createLiveView>;
  entryOf: (conversation: Conversation, entryId: string) => Promise<EntryRecord | undefined>;
}

/** `applyRetention` 的一轮结果（P-e 后半，D180）。全部是计数，不含路径与文件名。 */
export interface UploadsRetentionResult {
  /** 两步都成功才是 `true`；失败的那一步已经写进 `failures`。 */
  ok: boolean;
  /** 这一轮从 `uploads/` 移进回收站的文件数。 */
  trashed: number;
  /** 这一轮从回收站里物理删掉的文件数（只有满 7 天的）。 */
  purged: number;
  /** 该物理删、但备份失败而留在回收站里的文件数（下一轮再试）。 */
  deferred: number;
  failures: string[];
}

/** `send_file` / 删附件 / 上传目录 GC（C1-i 第一刀从 `platform.ts` 原样搬出，函数体逐字未改）。 */
export class UploadsService {
  /** Retention + quota sweep over `bots/<id>/uploads/` (D116). Started last, stopped first. */
  private gc: UploadsGc | null = null;

  constructor(private readonly deps: UploadsServiceDeps) {}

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
     * 相对路径的解析根（R-f 的老朋友）：默认是 Bot 工作区。ACP 会话传外部智能体自己的 cwd——相对路径跟着它跑，
     * 否则智能体刚写下的 `report.md` 在 `send_file` 里会“找不到”。绝对路径与越界判定不受影响。
     */
    root?: string;
    /**
     * Remote execution environment (R-f): streamed directly into `uploads/` in 1 MB chunks after archived and
     * round-quota checks, never reading this server's local filesystem.
     */
    remote?: { env: ExecutionEnv; root: string; context: Context };
    /**
     * Pre-read bytes (for direct programmatic callers/tests).
     */
    source?: OutboundSourceBytes;
  }): Promise<{ ok: boolean; code: OutboundCode; message: string }> {
    const bot = this.deps.store.getBot(input.botId);
    const conversation = await this.deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
    if (!bot || !conversation) {
      return { ok: false, code: 'not_found', message: '会话或 Bot 不存在，无法投递文件。' };
    }
    const thread = await this.deps.harness().snapshot(AppThread, conversationIdOf(input.conversationId), ctx);

    let delivery: OutboundDelivery;
    try {
      const archived = thread?.archived === true;
      const round = await this.currentRoundUsage(conversation, bot.id);
      const maxFileBytes = resolveBotMaxAttachmentBytes();
      delivery = input.remote
        ? await prepareRemoteOutboundFileAsync({
            botId: bot.id,
            env: input.remote.env,
            root: input.remote.root,
            rawPath: input.rawPath,
            context: input.remote.context,
            archived,
            round,
            maxFileBytes,
          })
        : input.source
          ? await prepareOutboundBytesAsync({ botId: bot.id, archived, round, source: input.source, maxFileBytes })
          : await prepareOutboundFileAsync({
              botId: bot.id,
              root: input.root ?? this.deps.store.resolveCwd(bot),
              rawPath: input.rawPath,
              archived,
              round,
              maxFileBytes,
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

    const releaseInFlight = markUploadInFlight(delivery.path);
    try {
      let publishedStat: fs.Stats | undefined;
      try {
        publishedStat = fs.lstatSync(delivery.path);
      } catch {
        publishedStat = undefined;
      }
      if (!publishedStat?.isFile() || publishedStat.size !== delivery.bytes) {
        removeQuietly(delivery.path);
        this.auditSendFile(input, 'denied', 'disk_error', delivery);
        log.warn(
          `send_file destination missing before submit bot=${bot.id} conversation=${input.conversationId} ${auditDetail({ code: 'disk_error', ext: delivery.ext, bytes: delivery.bytes, displayName: delivery.displayName })}`,
        );
        return {
          ok: false,
          code: 'disk_error',
          message: `文件「${delivery.displayName}」在写入会话前已不在上传目录，没有投递成功。`,
        };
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
        invalidateUploadsIndex(bot.id);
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
    } finally {
      releaseInFlight();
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
    const conversation = await this.deps.harness().conversation(cid, ctx);
    if (!conversation) {
      return { ok: false, code: 'conversation_not_found', message: `会话不存在：${conversationId}` };
    }
    // Ownership, the same way every other route decides it: the conversation belongs to a bot, and an attachment
    // of *that* bot's uploads dir is the only thing deletable from it.
    const botId =
      this.deps.threads.botIdOf(conversationId) ?? (await this.deps.threads.thread(conversationId))?.botId ?? undefined;
    if (!botId) {
      return { ok: false, code: 'conversation_not_found', message: `会话没有归属的 Bot，不能删除附件：${conversationId}` };
    }

    const target = await this.deps.entryOf(conversation, input.entryId);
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
      this.deps.live.markAttachmentHidden(conversationId, input.entryId, input.index);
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
    this.deps.live.markAttachmentHidden(conversationId, input.entryId, input.index);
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

    this.deps.db.audit({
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
      const inbox = await this.deps.harness().snapshot(InboxDoc, conversationIdOf(target.conversationId), ctx);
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
    return uploadsUsage(this.deps.store.listBots().map((bot) => bot.id));
  }

  /** Start the uploads sweep: first run after a short delay, then once a day (`uploads-gc.ts`). */
  startUploadsGc(firstDelayMs?: number, intervalMs?: number): void {
    if (this.gc) return;
    this.gc = new UploadsGc({ botIds: () => this.deps.store.listBots().map((bot) => bot.id) });
    this.gc.start(firstDelayMs, intervalMs);
  }

  /** Run one sweep now (the scheduled one, or a test driving it directly). Never throws. */
  runUploadsGcNow(): UploadsGcResult {
    const gc = this.gc ?? new UploadsGc({ botIds: () => this.deps.store.listBots().map((bot) => bot.id) });
    return gc.runOnce();
  }

  /**
   * 一轮 uploads 保留策略（P-e 后半，D180）：先扫（把过期 / 超配额的文件**移进**回收站），再物理删回收站里满 7 天的。
   *
   * 两步各自隔离、互不牵连：扫描失败不影响回收站里的清理，反过来也一样。与
   * `Platform.applyWorkItemRetention` 同一份形状（`ok` + 计数 + `failures`），调用方照同一处接。
   *
   * `purge: false`：启动剪枝只搬不删——物理删要带一份当轮备份（规格 §4「备份失败就跳过物理删」），而启动时还没有
   * 新备份，等每日那轮（`MaintenanceService.runOnce` 把这一步排在备份成功之后）再删。
   */
  async applyRetention(
    options: { now?: number; purge?: boolean; backup?: () => Promise<void> | void } = {},
  ): Promise<UploadsRetentionResult> {
    const now = options.now ?? Date.now();
    const result: UploadsRetentionResult = { ok: true, trashed: 0, purged: 0, deferred: 0, failures: [] };
    try {
      const sweep = this.runUploadsGcNow();
      result.trashed = sweep.removed;
      if (!sweep.ok) {
        result.ok = false;
        result.failures.push(`uploadsSweep: ${sweep.error ?? '扫描失败'}`);
      }
    } catch (error) {
      // `runOnce()` 自己说不抛，但这里仍然兜一层：一条保留策略不该把启动 / 每日那一轮整体变红。
      result.ok = false;
      result.failures.push(`uploadsSweep: ${error instanceof Error ? error.message : String(error)}`);
      log.warn('uploads 保留：扫描这一步失败了，回收站清理照跑', error);
    }
    if (options.purge !== false) {
      try {
        const pruned = await pruneUploadsTrash({ now, backup: options.backup });
        result.purged = pruned.removed.length;
        result.deferred = pruned.deferred;
        // 备份失败不是抛错（文件还在，什么都没丢），但它**确实是要报出来的失败**：否则「备份一直失败、
        // 一个都没删」会在日志里静静躺着（与 `pruneWorkItemTrash` 同一条口径）。
        if (pruned.deferred > 0) {
          result.ok = false;
          result.failures.push(
            `uploadsTrash: 备份失败，${pruned.deferred} 个过期文件这一轮没有物理删：${pruned.error ?? 'unknown'}`,
          );
        }
      } catch (error) {
        result.ok = false;
        result.failures.push(`uploadsTrash: ${error instanceof Error ? error.message : String(error)}`);
        log.warn('uploads 保留：回收站清理这一步失败了', error);
      }
    }
    return result;
  }

  /** 停掉 `startUploadsGc` 起的那个钟（`Platform.stop()` 里叫；没起过就是空操作）。 */
  stop(): void {
    this.gc?.stop();
  }

  /** One audit row per attempt, in the existing table and without the absolute path. */
  private auditSendFile(
    input: { botId: string; conversationId: string },
    decision: 'allowed' | 'denied',
    code: OutboundCode,
    delivery?: OutboundDelivery,
  ): void {
    this.deps.db.audit({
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
   * model-facing user message, or in an ACP direct chat a no-model wake/input entry — see `roundUsage`) and
   * count the `app.bot-file` entries in between. Paging is capped, so a long conversation without a single
   * input cannot make this scan unbounded.
   */
  private async currentRoundUsage(conversation: Conversation, botId: string): Promise<RoundUsage> {
    const usage: RoundUsage = { count: 0, bytes: 0 };
    let cursor: Cursor | undefined;
    for (let page = 0; page < SEND_FILE_ROUND_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'descending' }, SEND_FILE_ROUND_SCAN_PAGE, cursor, ctx);
      const scanned = roundUsage(chunk.items, { botId });
      usage.count += scanned.count;
      usage.bytes += scanned.bytes;
      if (scanned.stopped) break;
      cursor = chunk.next;
      if (!cursor) break;
    }
    return usage;
  }
}
