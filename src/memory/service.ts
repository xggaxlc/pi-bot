/**
 * 记忆的读写门面：`saveUserProfile` / `scheduleTaskMemoryDistill` / `memoryView` / `searchMemory` /
 * `sessionRead`（M-g，纯搬移）。
 *
 * `MemoryStore`（`store.ts`）**一行没改**：本文件只是把 `platform.ts` 里那几个方法的正文原样挪过来，
 * 检索句子、命中格式、`bodyLength` 都不动——那些是 M-b 之后的项。
 *
 * 留在 `Platform` 的三样东西：
 *
 * - `refreshMemory`（已转 `threads.ts`）与 `enqueueDmDistill`：它们是「重冻快照」的入口，`saveUserProfile`
 *   只是它的一个调用方，所以以函数字段注入。
 * - `searchMemory` 那组插件闭包（`platform.ts` 的 `services` 表）：仍指 `Platform` 的转发，插件调用形状不变。
 * - `lastUserMessage` / `toThreadEntry`：会话侧读取，与 `transcript` 同一口径，注入进来而不是复制一份。
 *
 * 本文件不 import `platform.ts`（规格 §3）；`src/routes/**` 仍只 import `Platform`。
 */

import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ThreadDoc } from '../runtime/docs.js';
import { conversationIdOf, entryIdOf } from '../runtime/ids.js';
import type { ThreadEntry } from '../runtime/live-view.js';
import type { ThreadSummary } from '../runtime/threads.js';
import { CHUNKS_PER_CONVERSATION, MemoryDb } from './db.js';
import { createMemoryDistillTask, distillStateKey } from './distill.js';
import { journalDayOfPath, journalHitLine, journalWithinWindow } from './journal.js';
import { MemoryStore, type MemoryScope } from './store.js';

// 日志分类跟着文件走（`platform` → `memory`，与 C1-i 三刀同一种做法）。搬移不改日志口径以外的东西。
const log = createLogger('memory');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * `MemoryService` 的依赖（M-g）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` / 蒸馏任务定义都由 `start()` 装上，所以走取值函数（与
 * `WorkService` / `ConversationService` / `CollabService` 同一种写法）。剩下的函数字段分两类：
 *
 * - `whoIs` / `listThreads` / `toThreadEntry` / `thread`：**会话侧**的能力。本文件在 `src/memory/` 下，不
 *   import 任何会话服务的类（规格 §3 的成环规则），一律以函数字段注入。
 * - `refreshMemory`：`saveUserProfile` 改完 profile 要把每个 Bot 的 DM 重冻一次；实现已转 `threads.ts`，
 *   `Platform` 上那一行是转发，注入转发而不是让本文件去摸 `threads`。
 */
export interface MemoryServiceDeps {
  store: DomainStore;
  /** `MemoryStore` 本身（`memoryView` 的 `read`）；`store` 是 `DomainStore`，两者不要混。 */
  memory: MemoryStore;
  memoryDb: MemoryDb;
  db: BotDb;
  harness: () => Harness;
  /** `app.memory.distill` 的任务定义：`start()` 里才建，所以是取值函数。 */
  memoryDistillTask: () => ReturnType<typeof createMemoryDistillTask>;
  listThreads: (botId?: string) => Promise<ThreadSummary[]>;
  refreshMemory: (conversationId: string) => Promise<void>;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  /** `ThreadService.thread` 的点查（P-b 之后是主键查索引）：`session_read` 判「是不是你的会话」用它。 */
  thread: (conversationId: string) => Promise<ThreadSummary | undefined>;
  /** 与 UI 同一份 `ThreadEntry` 口径（`live-view.ts` 的映射），`session_read` 的输出靠它。 */
  toThreadEntry: (record: EntryRecord) => ThreadEntry | undefined;
}

/** 记忆的写路径 / 检索 / 展开（M-g 从 `platform.ts` 原样搬出，函数体逐字未改）。 */
export class MemoryService {
  constructor(private readonly deps: MemoryServiceDeps) {}

  // ---------------------------------------------------------------- profile
  async saveUserProfile(text: string): Promise<void> {
    // `writeUserProfile` already notifies ('settings') from inside the store; this wrapper is the write path the
    // route calls, and it also pushes the change into the prompt.
    this.deps.store.writeUserProfile(text);
    // `<user-profile>` renders `app.memory.user`, a **frozen** snapshot. Before D47 every user message re-froze
    // it, so an edit reached the next turn by accident; now nothing would. Same loop as a bot change
    // (`PATCH /api/bots/:id`): re-freeze every thread, warn and carry on when one fails.
    for (const bot of this.deps.store.listBots()) {
      for (const thread of await this.deps.listThreads(bot.id)) {
        try {
          await this.deps.refreshMemory(thread.conversationId);
        } catch (error) {
          log.warn(`refreshing ${thread.conversationId} after a user-profile edit failed`, error);
        }
      }
    }
  }

  // ---------------------------------------------------------------- distill
  /**
   * Enqueue background post-task memory distillation (`app.memory.distill`) owned by the executor's DM (D61).
   * Non-blocking (`background: true`) and never marks the DM `running: true`; skipped immediately when already
   * distilled or when the board row did not settle as `completed`.
   */
  async scheduleTaskMemoryDistill(taskId: string): Promise<void> {
    if (this.deps.memoryDb.state(distillStateKey(taskId))) return;
    const board = this.deps.db.getTask(taskId);
    if (!board || board.status !== 'completed' || !board.conversationId) return;
    const ownerDm = board.conversationId;
    try {
      await this.deps.harness().commit(
        async (tx) => {
          await tx.createTask(
            this.deps.memoryDistillTask(),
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

  // ---------------------------------------------------------------- memory
  async memoryView(input: { conversationId: string; scope: MemoryScope }) {
    const { bot } = await this.deps.whoIs(input.conversationId);
    return this.deps.memory.read(input.scope, bot);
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
    const { bot } = await this.deps.whoIs(input.conversationId);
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
    this.deps.memoryDb.recordEvent({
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
    const atLimit = this.deps.memoryDb.conversationsAtChunkLimit(bot.id);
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
    for (const hit of this.deps.memoryDb.searchDocs(query, owners, limit, since)) {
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
    return this.deps.memoryDb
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
    const { bot } = await this.deps.whoIs(input.conversationId);
    const thread = await this.deps.thread(input.targetConversationId);
    if (!thread) return `会话 ${input.targetConversationId} 不在可访问范围内。`;
    if (thread.botId !== bot.id) return '这个会话不属于你，无法读取。';
    const conversation = await this.deps.harness().conversation(conversationIdOf(input.targetConversationId), ctx);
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
      const entry = this.deps.toThreadEntry(record);
      if (!entry) continue;
      lines.push(`[${entry.role}${entry.toolName ? `:${entry.toolName}` : ''}] ${entry.text.slice(0, 800)}`);
    }
    return lines.join('\n\n');
  }
}
