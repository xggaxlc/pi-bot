/**
 * 库行的保留与清理：删 Bot 的会话级联（R-17 / D204）、回收站过期清库、终态工单 / 分身的回收站（P-e / D176），
 * 以及每次启动跑一遍的 `applyRetention()`（D43：audit / approvals 等，回忆索引 chunks 不再裁剪）。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。`Platform` 上的同名公开
 * 方法是一行转发，`MaintenanceService` / 路由 / 测试的入口不变。uploads 那一份保留在 `uploads-service.ts`，
 * 这里经 `deps.applyUploadsRetention` 调它。
 */
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type { BotDb } from '../db.js';
import {
  claimTrashEntryForPurge,
  hasNewerTrashEntry,
  isSafeBotId,
  type TrashEntry,
} from '../domain/trash.js';
import { createLogger } from '../log.js';
import type { MemoryDb } from '../memory/db.js';
import { backupDatabases } from '../cli/upgrade-guard.js';
import { botConversationIds, markWorkItemsPurged, purgeRuntimeConversationsAsync } from './delete-cascade.js';
import type { BotPurgeResult } from './delete-cascade.js';
import { deleteDmTopicsForConversations } from './dm-topics-index.js';
import {
  LIVE_HARNESS_STATES,
  WORK_ITEM_TRASH_RETENTION_DAYS,
  moveWorkItemsToTrash,
  pruneWorkItemTrash,
  selectWorkItemTrashCandidates,
} from '../db/retention-trash.js';
import type { WorkItemRetentionResult } from '../db/retention-trash.js';
import type { ThreadService } from './threads.js';
import type { UploadsRetentionResult } from './uploads-service.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

function hasLiveBotDir(botId: string): boolean {
  if (!isSafeBotId(botId)) return true;
  return fs.lstatSync(path.join(PATHS.bots, botId), { throwIfNoEntry: false }) !== undefined;
}

function shouldSkipTrashPurge(entry: TrashEntry): boolean {
  // Check trash before bots/ and re-check trash after (synchronously, with no await in between)
  // so neither restore (trash -> live) nor delete (live -> trash) can slip through the window.
  return hasNewerTrashEntry(entry) || hasLiveBotDir(entry.botId) || hasNewerTrashEntry(entry);
}

export interface RetentionDeps {
  readonly db: BotDb;
  readonly memoryDb: MemoryDb;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  /** `start()` 之后才有：取值函数。 */
  threads(): ThreadService;
  /** 摘订阅（`ConversationService.unsubscribe`）：删正文之前要先停 watch。 */
  unsubscribe(conversationId: string): void;
  applyUploadsRetention(options: { purge?: boolean }): Promise<UploadsRetentionResult>;
  deleteWebhookSecretsForBot?(botId: string): void;
  deleteBackgroundJobsForBot?(botId: string, createdBefore?: number): Promise<number>;
  pruneBackgroundJobs?(): number;
  clearTelemetryConversation?(conversationId: string): void;
  purgeBotPluginData?(botId: string, conversationIds: readonly string[], options?: { purgeBotScope?: boolean }): void;
  onBotPurged?(botId: string, reason: 'deleted' | 'trash_expired'): Promise<void> | void;
  runPluginRetention?(): Promise<{ pruned: number; failures: Array<{ pluginId: string; error: string }> }>;
}

export class RetentionService {
  constructor(private readonly deps: RetentionDeps) {}

  /**
   * R-17 段 2（D204）：删 Bot 时勾了「连同对话一起删」的级联。口径与理由见 `delete-cascade.ts` 的头注。
   *
   * 四步，顺序有意义，每一步都可重试（全部幂等）：
   *
   * 1. **算会话集**：`thread_index.bot_id` ∪ `work_items`（它执行过的会话）—— 不能在 `conversations` 上找
   *    `bot_id`，那张表没有这一列（§10.2）。
   * 2. **先标记**（`bot.db`）：标记是「同 id 重建不复活」的唯一依据，必须写在正文消失之前。
   * 3. **再摘线程索引文档**（`app.thread-index`）：权威在文档那边，走 harness 的 commit。
   * 4. **最后删正文**（`runtime.db`）：一个事务；有轮次在跑的会话进 `deferred`，这一轮不动它们。
   *    `beforeDelete` 里只摘订阅——`watch.stop()` 会读会话，不能等它没了再停；召回索引等 COMMIT 之后才摘。
   *
   * `createdBefore` 只给回收站过期清理用（见 {@link applyTrashRetention}）。
   */
  async purgeBotConversations(
    botId: string,
    options: { at?: number; createdBefore?: number } = {},
  ): Promise<BotPurgeResult> {
    const at = options.at ?? Date.now();
    const set = botConversationIds(this.deps.db.db, botId, { createdBefore: options.createdBefore });
    const workItems = markWorkItemsPurged(this.deps.db.db, {
      botId,
      conversationIds: set.conversationIds,
      at,
      createdBefore: options.createdBefore,
    });
    const threads = await this.deps.threads().forgetThreads(set.conversationIds, at);
    const runtime = await purgeRuntimeConversationsAsync({
      file: PATHS.runtimeDb,
      conversationIds: set.conversationIds,
      beforeDelete: (victims) => {
        for (const conversationId of victims) {
          this.deps.unsubscribe(conversationId);
        }
      },
    });
    // Only remove recall chunks after runtime.db COMMIT succeeds so a failed/rolled-back purge
    // never leaves live transcript entries without their recall index.
    for (const conversationId of runtime.conversationIds) {
      this.deps.memoryDb.forgetConversation(conversationId);
      if (!this.deps.purgeBotPluginData) {
        this.deps.clearTelemetryConversation?.(conversationId);
      }
    }
    deleteDmTopicsForConversations(this.deps.db.db, runtime.conversationIds);
    this.deps.purgeBotPluginData?.(botId, runtime.conversationIds, {
      purgeBotScope: options.createdBefore === undefined,
    });
    this.deps.db.deleteSecretRequestsForBot(botId, options.createdBefore);
    this.deps.db.deleteFollowUpsForBot(botId, options.createdBefore);
    await this.deps.deleteBackgroundJobsForBot?.(botId, options.createdBefore);
    if (options.createdBefore === undefined) {
      this.deps.deleteWebhookSecretsForBot?.(botId);
      await this.deps.onBotPurged?.(botId, 'deleted');
    }
    this.deps.db.deleteWebhooksForBot(botId, options.createdBefore);
    this.deps.db.deleteAcpPendingWakesForBot(botId, options.createdBefore);
    this.deps.db.deleteSwarmsForBot(botId, options.createdBefore);
    if (runtime.conversationIds.length > 0 || threads.rows > 0) {
      log.info(
        `删 Bot 级联 ${botId}：thread_index 标记 ${threads.rows} 行 / 文档摘掉 ${threads.entries} 条 / ` +
          `work_items 标记 ${workItems} 行 / runtime.db 删 ${runtime.conversationIds.length} 个会话`,
      );
    }
    return {
      botId,
      at,
      conversationIds: set.conversationIds,
      fromThreadIndex: set.fromThreadIndex,
      fromWorkItems: set.fromWorkItems,
      threadIndexRows: threads.rows,
      threadIndexEntries: threads.entries,
      workItems,
      runtime,
    };
  }

  /**
   * R-17 段 2（D204）：回收站过期清理时把库行一并处理（D195 第 4 条「过期随 `MaintenanceService` 清库」）。
   *
   * 升级前允许同 ID 在回收站里时重建，新实例会复用创建时间早于旧删除时间的 DM 会话（`openDmThread`）等行，
   * 因此单靠 `created_at < entry.deletedAt` **无法**判断归属。清理前若同 ID 仍存在存活 Bot 或更新的回收站条目，
   * 就跳过库行清理、不把该条目记入 `blocked`（让旧目录照常清除，不卡住回收站）；等最后一个同 ID 条目到期且没有
   * 存活 Bot 时，再用 `createdBefore: entry.deletedAt` 把保留的数据一并清掉。读回收站 / `bots/` 失败时按失败封闭处理。
   *
   * 一条失败不影响其他条目；有会话还带着未终态的轮次时，那一条进 `blocked`，调用方（`MaintenanceService`）
   * 会把它的目录留着当重试的令牌。
   */
  async applyTrashRetention(entries: readonly TrashEntry[]): Promise<{
    ok: boolean;
    purged: number;
    blocked: string[];
    failures: string[];
  }> {
    const result: { ok: boolean; purged: number; blocked: string[]; failures: string[] } = {
      ok: true,
      purged: 0,
      blocked: [],
      failures: [],
    };
    for (const entry of entries) {
      let releasePurge: (() => void) | undefined;
      try {
        if (shouldSkipTrashPurge(entry)) {
          log.info(`回收站：${entry.dirname} 仍存在同 ID 的存活 Bot 或更新的回收站条目，跳过库行清理，仅移除旧目录`);
          continue;
        }
        const claim = claimTrashEntryForPurge(entry.dirname);
        if (claim.status === 'missing') continue;
        if (claim.status === 'busy') {
          result.blocked.push(entry.dirname);
          continue;
        }
        releasePurge = claim.release;
        // Re-check after acquiring `.purging` in case a newer entry or live bot appeared in between.
        if (shouldSkipTrashPurge(entry)) {
          log.info(`回收站：${entry.dirname} 仍存在同 ID 的存活 Bot 或更新的回收站条目，跳过库行清理，仅移除旧目录`);
          continue;
        }
        const purge = await this.purgeBotConversations(entry.botId, {
          at: Date.now(),
          createdBefore: entry.deletedAt,
        });
        if (purge.runtime.deferred.length > 0) {
          result.blocked.push(entry.dirname);
          result.failures.push(`${entry.dirname}: ${purge.runtime.deferred.length} 个会话还有轮次在跑`);
          continue;
        }
        await this.deps.onBotPurged?.(entry.botId, 'trash_expired');
        result.purged += 1;
      } catch (error) {
        result.ok = false;
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push(`${entry.dirname}: ${message}`);
        result.blocked.push(entry.dirname);
        log.warn(`回收站：${entry.dirname} 的库行清理失败，这一轮先不删目录`, error);
      } finally {
        releasePurge?.();
      }
    }
    return result;
  }

  /**
   * P-e 前半（D176）：终态工单 / 分身的回收站。规格 10-spec-phase3 §4。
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
      const pruned = await pruneWorkItemTrash(this.deps.db.db, {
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
      const picked = selectWorkItemTrashCandidates(this.deps.db.db, { now });
      result.candidates = picked.candidates.length;
      if (picked.candidates.length === 0) return;
      const live = options.liveHarnessTaskIds ?? (await this.liveHarnessTaskIds());
      const movable = picked.candidates.filter((row) => row.runtimeTaskId === null || !live.has(row.runtimeTaskId));
      if (movable.length === 0) return;
      const moved = moveWorkItemsToTrash(
        this.deps.db.db,
        movable.map((row) => row.id),
        { now },
      );
      result.trashed = moved.moved.length;
      log.info(
        `retention: ${moved.moved.length} 条终态任务 / 分身移进回收站（保留 ${WORK_ITEM_TRASH_RETENTION_DAYS} 天），` +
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
    const inspection = await this.deps.harness().inspect(ctx);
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
   * Retention (D43). `bot.db`'s `audit` (a log) and its answered `approvals` (history) grow without bound and
   * are not the source of anything; trim them once per start. `memory.db`'s `chunks` recall index is **not**
   * pruned here: every conversation's full history stays searchable (the old per-conversation 2000-chunk cap
   * was removed, and `reindexThreads` backfills what it had trimmed).
   *
   * Each step is isolated: a failing prune only warns and never aborts the start, and one bad table does not
   * skip the others. `runtime.db` is deliberately absent — it belongs to the harness, which has no GC contract.
   */
  async applyRetention(): Promise<{
    ok: boolean;
    audit: number;
    approvals: number;
    /** P-e：这一轮搬进回收站的工单 / 分身行数（`retention-trash.ts`）。 */
    workItemsTrashed: number;
    /** P-e：这一轮从回收站里物理删掉的行数。 */
    workItemsPurged: number;
    /** P-e 后半：这一轮从 `uploads/` 移进回收站的文件数。 */
    uploadsTrashed: number;
    failures: string[];
  }> {
    const result = {
      ok: true,
      audit: 0,
      approvals: 0,
      workItemsTrashed: 0,
      workItemsPurged: 0,
      uploadsTrashed: 0,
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
    step('audit', () => {
      result.audit = this.deps.db.pruneAudit();
    });
    step('approvals', () => {
      result.approvals = this.deps.db.pruneTerminalApprovals();
    });
    let scheduleRuns = 0;
    step('scheduleRuns', () => {
      scheduleRuns = this.deps.db.pruneScheduledTaskRuns();
    });
    let bgJobs = 0;
    step('backgroundJobs', () => {
      bgJobs = this.deps.pruneBackgroundJobs?.() ?? 0;
    });
    let pluginRows = 0;
    if (this.deps.runPluginRetention) {
      const pluginRes = await this.deps.runPluginRetention();
      pluginRows = pluginRes.pruned;
      for (const failure of pluginRes.failures) {
        result.ok = false;
        result.failures.push(`plugin:${failure.pluginId}: ${failure.error}`);
      }
    }
    // P-e（D176）：工单 / 分身的回收站。异步（要先问 harness 哪些行还活着），所以不走上面的同步 `step`；
    // 它自己内部逐步隔离（备份失败不删、harness 读不到不搬），返回的失败并进同一份 `failures`。
    const workItems = await this.applyWorkItemRetention();
    result.workItemsTrashed = workItems.trashed;
    result.workItemsPurged = workItems.purged;
    if (workItems.ok !== true) {
      result.ok = false;
      result.failures.push(...workItems.failures);
    }
    // P-e 后半（D180）：uploads 先进回收站。启动这一轮只搬不删（物理删要带当轮备份，见 `applyUploadsRetention`）。
    const uploads = await this.deps.applyUploadsRetention({ purge: false });
    result.uploadsTrashed = uploads.trashed;
    if (uploads.ok !== true) {
      result.ok = false;
      result.failures.push(...uploads.failures);
    }
    if (result.audit || result.approvals || scheduleRuns || bgJobs || pluginRows) {
      log.info(
        `retention: pruned ${result.audit} audit row(s), ${result.approvals} approval(s), ` +
          `${scheduleRuns} scheduled run(s), ${bgJobs} background job(s), ${pluginRows} plugin row(s)`,
      );
    }
    return result;
  }
}
