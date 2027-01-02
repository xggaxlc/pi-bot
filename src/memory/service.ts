/**
 * 记忆的读写门面：`scheduleTaskMemoryDistill` / `memoryView` / `searchMemory` / `sessionRead`（M-g，纯搬移；
 * `saveUserProfile` 已随 #655 删除 —— 写 `USER.md` 只剩 `PUT /api/memory/user` 一条路径，写正文一律经
 * `MemoryStore`，不再有绕开索引与审计的第二条路）。
 *
 * `MemoryStore`（`store.ts`）**一行没改**：本文件只是把 `platform.ts` 里那几个方法的正文原样挪过来，
 * 检索句子、命中格式、`bodyLength` 都不动——那些是 M-b 之后的项。
 *
 * 留在 `Platform` 的三样东西：
 *
 * - `refreshMemory`（已转 `threads.ts`）与 `enqueueDmDistill`：它们是「重冻快照」的入口；`MemoryService`
 *   自己不再需要 `refreshMemory` —— #655 之后 `USER.md` 的写入口 `PUT /api/memory/user` 在路由层重冻所有会话。
 * - `searchMemory` 那组插件闭包（`platform.ts` 的 `services` 表）：仍指 `Platform` 的转发，插件调用形状不变。
 * - `lastUserMessage` / `toThreadEntry`：会话侧读取，与 `transcript` 同一口径，注入进来而不是复制一份。
 *
 * 本文件不 import `platform.ts`（规格 §3）；`src/routes/**` 仍只 import `Platform`。
 */

import path from 'node:path';
import { createHash } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ThreadDoc } from '../domain/docs.js';
import { conversationIdOf, entryIdOf } from '../domain/conversation-id.js';
import type { ThreadEntry } from '../runtime/live-view.js';
import type { ThreadSummary } from '../runtime/threads.js';
import { MemoryDb } from './db.js';
import type { ChunkSearchHit, DocSearchHit, RecallSignalInput } from '../contracts/memory.js';
import { createMemoryDistillTask, distillStateKey } from './distill.js';
import { journalDayOfPath, journalHitLine, journalWithinWindow } from './journal.js';
import { MemoryStore, type MemoryScope } from './store.js';

// 日志分类跟着文件走（`platform` → `memory`，与 C1-i 三刀同一种做法）。搬移不改日志口径以外的东西。
const log = createLogger('memory');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * 检索融合排序（Phase 0）：DB 只按 bm25/时间给出候选池（limit×4），最终顺序在这里算：
 *   score = 相关度权重×归一化 BM25 + 时间衰减权重×时间衰减 + 层级权重×文档层级（仅 memory 文档）
 * 三项都在 [0,1]，权重和为 1，分数高的在前；分数相同比时间（新的在前）。
 */
const DOC_RANK_WEIGHTS = { relevance: 0.55, recency: 0.25, tier: 0.2 };
const CHUNK_RANK_WEIGHTS = { relevance: 0.7, recency: 0.3 };
/** 文档层级权重：user/bot L1 主文件（USER.md / MEMORY.md）> topics > journal。 */
const DOC_TIER_WEIGHTS = { l1: 1, topic: 0.5, journal: 0.2 };
/** 时间衰减半衰期：文档看 updated_at，会话块看入索引时间 ts。 */
const DOC_RECENCY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const CHUNK_RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
/** LIKE 回退行没有 bm25 分：给中性相关度，顺序交给时间与层级决定。 */
const LIKE_RELEVANCE = 0.5;

/** 写入 `recall_signals.query_hashes` 的查询指纹：短且不可逆——绝不存原查询文本。 */
function queryFingerprint(query: string): string {
  return createHash('sha256').update(query).digest('hex').slice(0, 16);
}

/** FTS5 `bm25()` 越负越相关：取候选池里最强的那个归一化到 [0,1]，LIKE 回退行给中性值。 */
function normalizeRelevance(hits: readonly { bm25: number | null }[]): number[] {
  let best = 0;
  for (const hit of hits) if (hit.bm25 !== null) best = Math.max(best, -hit.bm25);
  return hits.map((hit) => {
    if (hit.bm25 === null) return LIKE_RELEVANCE;
    return best > 0 ? Math.min(1, Math.max(0, -hit.bm25 / best)) : 0;
  });
}

/** 指数时间衰减（半衰期）：刚写的 = 1，越旧越接近 0；未来时间戳按 0 岁算。 */
function recencyScore(ts: number, now: number, halfLifeMs: number): number {
  return 0.5 ** (Math.max(0, now - ts) / halfLifeMs);
}

/** 文档层级：`topics/` 下是主题文件，`journal/` 下是日志，其余是 L1 主文件。 */
function docTierWeight(file: string): number {
  const dir = path.basename(path.dirname(file));
  if (dir === 'journal') return DOC_TIER_WEIGHTS.journal;
  if (dir === 'topics') return DOC_TIER_WEIGHTS.topic;
  return DOC_TIER_WEIGHTS.l1;
}

function rankDocHits(hits: readonly DocSearchHit[], limit: number, now: number): DocSearchHit[] {
  const relevance = normalizeRelevance(hits);
  return hits
    .map((hit, index) => ({
      hit,
      score:
        DOC_RANK_WEIGHTS.relevance * (relevance[index] ?? 0) +
        DOC_RANK_WEIGHTS.recency * recencyScore(hit.updatedAt, now, DOC_RECENCY_HALF_LIFE_MS) +
        DOC_RANK_WEIGHTS.tier * docTierWeight(hit.path),
    }))
    .sort((a, b) => b.score - a.score || b.hit.updatedAt - a.hit.updatedAt)
    .slice(0, limit)
    .map((entry) => entry.hit);
}

function rankChunkHits(hits: readonly ChunkSearchHit[], limit: number, now: number): ChunkSearchHit[] {
  const relevance = normalizeRelevance(hits);
  return hits
    .map((hit, index) => ({
      hit,
      score:
        CHUNK_RANK_WEIGHTS.relevance * (relevance[index] ?? 0) +
        CHUNK_RANK_WEIGHTS.recency * recencyScore(hit.ts, now, CHUNK_RECENCY_HALF_LIFE_MS),
    }))
    .sort((a, b) => b.score - a.score || b.hit.ts - a.hit.ts)
    .slice(0, limit)
    .map((entry) => entry.hit);
}

/**
 * `MemoryService` 的依赖（M-g）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` / 蒸馏任务定义都由 `start()` 装上，所以走取值函数（与
 * `WorkService` / `ConversationService` / `CollabService` 同一种写法）。剩下的函数字段是**会话侧**的能力
 * （`whoIs` / `toThreadEntry` / `thread`）：本文件在 `src/memory/` 下，不 import 任何会话服务的类
 * （规格 §3 的成环规则），一律以函数字段注入。
 *
 * #655 之后这里不再有 `store` / `listThreads` / `refreshMemory`：它们只服务被删掉的 `saveUserProfile`
 * （一条绕开 `MemoryStore` 写 `USER.md` 的路）。
 */
export interface MemoryServiceDeps {
  /** `MemoryStore` 本身（`memoryView` 的 `read`）。 */
  memory: MemoryStore;
  memoryDb: MemoryDb;
  db: BotDb;
  harness: () => Harness;
  /** `app.memory.distill` 的任务定义：`start()` 里才建，所以是取值函数。 */
  memoryDistillTask: () => ReturnType<typeof createMemoryDistillTask>;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  /** `ThreadService.thread` 的点查（P-b 之后是主键查索引）：`session_read` 判「是不是你的会话」用它。 */
  thread: (conversationId: string) => Promise<ThreadSummary | undefined>;
  /** 与 UI 同一份 `ThreadEntry` 口径（`live-view.ts` 的映射），`session_read` 的输出靠它。 */
  toThreadEntry: (record: EntryRecord) => ThreadEntry | undefined;
}

/** 记忆的写路径 / 检索 / 展开（M-g 从 `platform.ts` 原样搬出，函数体逐字未改）。 */
export class MemoryService {
  constructor(private readonly deps: MemoryServiceDeps) {}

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

  async searchMemory(
    input: (
      | { conversationId: string; bot?: BotConfig }
      | { bot: BotConfig; conversationId?: string }
    ) & {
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
    },
  ): Promise<string> {
    const bot = input.bot ?? (await this.deps.whoIs(input.conversationId!)).bot;
    const query = input.query.trim();
    if (!query) return '请给出检索关键词。';
    const rawLimit = input.limit ?? 8;
    const normalizedLimit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 8;
    const limit = Math.min(Math.max(normalizedLimit, 1), 30);
    const parts: string[] = [];
    let docHits = 0;
    let chunkHits = 0;
    const signals: RecallSignalInput[] = [];

    if (input.scope !== 'conversations') {
      const memoryHits = this.searchMemoryDocs(query, bot, limit, input.since);
      docHits = memoryHits.lines.length;
      if (memoryHits.lines.length > 0) parts.push(`【记忆文件】\n${memoryHits.lines.join('\n')}`);
      signals.push(...memoryHits.signals);
    }
    if (input.scope !== 'memory') {
      const hits = this.searchChunks(query, bot, limit, input.since);
      chunkHits = hits.lines.length;
      if (hits.lines.length > 0) parts.push(`【历史会话】\n${hits.lines.join('\n')}`);
      signals.push(...hits.signals);
    }

    // 召回账本（派生数据）：命中后批量记一笔。失败只告警——记账失败不能把一次检索变成报错。
    if (signals.length > 0) {
      try {
        this.deps.memoryDb.recordRecallSignals(signals);
      } catch (error) {
        log.warn('recording recall signals failed', error);
      }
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
      conversationId: input.conversationId ?? null,
    });

    if (parts.length > 0) return parts.join('\n\n');

    return `没有找到与「${query}」相关的记忆。`;
  }

  private searchMemoryDocs(
    query: string,
    bot: BotConfig,
    limit: number,
    since?: number,
  ): { lines: string[]; signals: RecallSignalInput[] } {
    const owners: { scope: string; owner: string }[] = [
      { scope: 'user', owner: 'global' },
      { scope: 'bot', owner: bot.id },
    ];
    const now = Date.now();
    const queryHash = queryFingerprint(query);
    // Journal files (M-d) older than the 90-day window stay on disk but are never returned: drop them before
    // the fusion cut, otherwise an out-of-window hit would eat one of the `limit` slots.
    const candidates = this.deps.memoryDb.searchDocs(query, owners, limit, since).filter((hit) => {
      const day = journalDayOfPath(hit.path);
      return day === undefined || journalWithinWindow(day);
    });
    const lines: string[] = [];
    const signals: RecallSignalInput[] = [];
    for (const hit of rankDocHits(candidates, limit, now)) {
      const day = journalDayOfPath(hit.path);
      if (day !== undefined) {
        // Journal files (M-d) get their own hit shape: the day, then the one line that matched.
        const line = journalHitLine(hit.text, query);
        if (!line) continue;
        lines.push(`· [journal ${day}] ${line}`);
      } else {
        lines.push(`· [${hit.scope}] ${path.basename(hit.path)}\n  ${hit.text.slice(0, 300).replace(/\n/g, ' ')}`);
      }
      signals.push({
        scope: hit.scope,
        owner: hit.scope === 'user' ? 'global' : bot.id,
        kind: 'doc',
        key: hit.path,
        queryHash,
        at: now,
      });
    }
    return { lines, signals };
  }

  private searchChunks(
    query: string,
    bot: BotConfig,
    limit: number,
    since?: number,
  ): { lines: string[]; signals: RecallSignalInput[] } {
    const now = Date.now();
    const queryHash = queryFingerprint(query);
    const ranked = rankChunkHits(this.deps.memoryDb.searchChunks(query, [bot.id], limit, since), limit, now);
    // `c<conversationId>#e<entryId>`: the two arguments `session_read` needs, written as one locator (M-b).
    const lines = ranked.map(
      (hit) => `· [会话 c${hit.conversationId}#e${hit.entryId}] ${hit.text.slice(0, 400).replace(/\n/g, ' ')}`,
    );
    const signals = ranked.map((hit) => ({
      scope: 'bot',
      owner: bot.id,
      kind: 'chunk' as const,
      key: `${hit.conversationId}#${hit.entryId}`,
      queryHash,
      at: now,
    }));
    return { lines, signals };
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
