/**
 * Read-only thread views: the current topic window, raw-history paging and the topic list (D127).
 *
 * Scope: display reads only — nothing here writes or subscribes. `transcriptForTask` stays on `Platform`
 * because it first resolves a board row or a subagent run to a conversation (D131). `subscribe` / `liveState`
 * stay there because they own watches and the subscription table.
 *
 * Every body below was cut from `platform.ts` verbatim. The only mechanical edits are `this.toThreadEntry(...)`
 * -> `this.live.toThreadEntry(...)` (the wrapper it used to call) and the lazy `this.harness()` getter.
 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Cursor, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import { conversationIdOf, conversationKey, entryIdOf } from '../domain/conversation-id.js';
import { isUnknownConversation } from './delete-cascade.js';
import {
  applyDmTopicUpdates,
  decodeTopicsCursor,
  encodeTopicsCursor,
  filterAndPageMemoryTopics,
  foldRecordsIntoDmTopics,
  getDmTopicState,
  getTailDmTopic,
  listAllDmTopics,
  queryDmTopicsPage,
  type DmTopicRow,
} from './dm-topics-index.js';
import type { createLiveView } from './live-view.js';
import type { ThreadEntry } from './live-view.js';

// Tag stays `platform`: the bodies moved verbatim, so every log line must read the same as before.
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * Display order for the chat window: `anchorSeq ?? seq`, and on a tie the divider (the one carrying
 * `anchorSeq`) comes first, so a compaction hairline lands **above** the first entry it kept.
 *
 * `web/src/lib/entryOrder.ts` implements the same rule for the client, which re-sorts when live entries
 * arrive; keep the two in sync (a tie-break mismatch makes the divider jump on the next message, D39).
 */
function orderEntries(entries: ThreadEntry[]): ThreadEntry[] {
  return [...entries].sort((a, b) => {
    const left = a.anchorSeq ?? a.seq;
    const right = b.anchorSeq ?? b.seq;
    if (left !== right) return left - right;
    const leftDivider = a.anchorSeq === undefined ? 1 : 0;
    const rightDivider = b.anchorSeq === undefined ? 1 : 0;
    return leftDivider - rightDivider;
  });
}

/** How many of a topic's newest entries a `transcript()` call returns by default (internal / non-window reads). */
export const TRANSCRIPT_LIMIT = 500;

/**
 * First screen of the DM chat window (`GET /api/threads/:cid`) and the SSE snapshot fallback.
 * Older messages in the same topic are loaded with `GET /api/threads/:cid/entries?withinTopic=1`.
 * Must stay aligned with the HTTP window so a snapshot cannot re-inflate a 100-entry first page to 500 (D264).
 */
export const TRANSCRIPT_WINDOW_DEFAULT = 100;

/** `transcriptForTask` paging: page size, and a cap so a long dm cannot be scanned without bound. */
export const TRANSCRIPT_PAGE = 200;
export const TRANSCRIPT_MAX_PAGES = 50;

/** `historyPage` bounds: the read-back view pages in small chunks (PRD §14.6 M5). */
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 200;

/** `transcriptPage` (the console's "load earlier steps") pages as large as the read-back view. */
export const TRANSCRIPT_PAGE_MAX = HISTORY_PAGE_MAX;

/** `topics()` scan bounds: a conversation can hold tens of thousands of entries (D27). */
export const TOPIC_PAGE = 500;
export const TOPIC_MAX_RECORDS = 50000;

/** `topicsPage()` bounds: the sidebar asks for a window, never the whole list. */
export const TOPIC_LIST_DEFAULT = 50;
export const TOPIC_LIST_MAX = 200;

/** Sidebar preview: one line, at most 40 characters (D27). */
const clipPreview = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 40);

/**
 * 「这条执行收到的指令」—— 与前端 `web/src/lib/taskExecutionView.ts` 的 `isInstructionEntry` **必须同口径**：
 * 用户键入的（`role === 'user'`），或另一个 Bot 派活（`role === 'bot-message' && direction === 'request'`）。
 * 反例：`direction: 'reply'` 是这条执行交回去的结果，不是指令。
 */
export function isInstructionEntry(entry: Pick<ThreadEntry, 'role' | 'direction'>): boolean {
  return entry.role === 'user' || (entry.role === 'bot-message' && entry.direction === 'request');
}

/**
 * {@link isInstructionEntry} 在**原始记录**上的等价判定，给 `specEntry` 的扫描用。
 *
 * 为什么要它：把每条记录都过一遍 `toThreadEntry`（附件解析、决定卡、遥测……）是长会话里最贵的一步，而
 * 「首条指令」的扫描要读完整条执行。先用 `kind` / `model[0].role` / `direction` 筛一遍，命中的那条再映射；
 * 一条 3,000 条记录的执行从 1.2 s 降到几十毫秒。**筛子只是加速，不是判据**：命中的记录仍要映射出来再过
 * `isInstructionEntry`，因为 `formatThreadEntry` 里有一批 kind（决定卡回执、密钥回执……）虽有 user 消息却
 * 刻意不渲染。
 */
function isInstructionRecord(record: EntryRecord): boolean {
  if (record.kind === 'app.bot-message') {
    return (record.data as { direction?: unknown } | undefined)?.direction === 'request';
  }
  const message = record.model?.[0] as { role?: string } | undefined;
  return message?.role === 'user';
}

/**
 * One page of a task's execution trace, chronological (oldest first) like {@link HistoryPage}.
 *
 * `nextCursor` continues toward **older** steps and is `null` once the page reaches the first record of the
 * execution — the console's "load earlier" stops exactly there.
 */
export type TranscriptPage = {
  readonly entries: ThreadEntry[];
  readonly nextCursor: Cursor | null;
};

/** One `pi.reset`-delimited topic, as the sidebar lists it (PRD §14.6, D25). */
export type Topic = {
  /** ID of the segment's first entry — stable, and directly usable as `GET /entries?around=`. */
  id: string;
  /** 1-based, chronological; the newest topic is the last item, so `isCurrent` marks the tail. */
  index: number;
  /**
   * Time of the segment's first displayable entry that carries one, or `null` when none does.
   *
   * `EntryRecord` has no timestamp column, so the time can only come from what the writer put in
   * `data.at`. Entries written before that field existed — and entries the harness writes itself
   * (`pi.reset`, `pi.compaction`, assistant output) — have none, and `null` says so instead of inventing
   * a value. Order by `index` / `id`; never by this.
   */
  startedAt: number | null;
  /** Entries of this segment that survive `toThreadEntry` (i.e. what the viewer will actually show). */
  entryCount: number;
  /** First user message, whitespace collapsed, 40 chars at most; dividers never supply one. */
  preview: string;
  /** The last segment: everything after the most recent `pi.reset`. */
  isCurrent: boolean;
  /** Next chronological topic's first entry id, or `null` for the current topic. */
  nextTopicId?: string | null;
};

export type TopicsResult =
  | { ok: true; topics: Topic[]; truncated: boolean }
  | { ok: false; reason: 'conversation' };

/**
 * One page of the topic list, **newest first**.
 *
 * Why the order lives on the server: a page is a window over a sorted sequence, so whoever sorts has to be the
 * one who pages. Sorting a page in the browser only reorders *that* page — page 1 (the oldest batch, under the
 * legacy ascending order) would show its own newest item first while page 2 still held older topics than
 * everything on page 1. The cursor is taken on the same order, so the two can never disagree.
 *
 * `index` stays the topic's true 1-based chronological position, so "#7" still names the seventh topic of the
 * conversation however the list is paged or displayed.
 */
export type TopicsPage = {
  readonly topics: Topic[];
  /** Continue toward **older** topics (`?cursor=`); `null` once the page holds the oldest one. */
  readonly nextCursor: string | null;
  /** Every topic the scan found, not just this page — the sidebar can say "50 / 137". */
  readonly total: number;
  /** The underlying scan stopped at its cap: topics older than the returned window may be missing. */
  readonly truncated: boolean;
};

export type TopicsPageResult = { ok: true; page: TopicsPage } | { ok: false; reason: 'conversation' };

/**
 * One page of the raw history. `entries` is always chronological (oldest first), whatever direction the
 * underlying scan ran, because the reader prepends older pages above what it already shows.
 */
export type HistoryPage = {
  readonly entries: ThreadEntry[];
  /** Continue toward **older** entries (`?cursor=`); `null` once the page reaches the first entry. */
  readonly nextCursor: Cursor | null;
  /** Continue toward **newer** entries; `null` once the page reaches the latest entry. */
  readonly prevCursor: Cursor | null;
};

/**
 * 一个会话的 `pi.reset` 水位，见 `ThreadQuery.topicMark`：
 * `[floor, scannedTo]` 是已经连续扫过的区间，`newestReset` 是这段区间里（也就是整个历史里）最新一条
 * `pi.reset` 的 seq（`0` = 没有）。
 */
type TopicMark = { readonly scannedTo: number; readonly floor: number; readonly newestReset: number };

/**
 * The read half of the thread model (D127): the current topic window, raw-history paging and the topic list.
 *
 * Built by `Platform` with the same `live` view it uses, and with a lazy `harness` getter because the harness
 * only exists after `start()` (same shape as `WorkService`). No state of its own.
 */
export class ThreadQuery {
  private readonly harness: () => Harness;
  private readonly live: ReturnType<typeof createLiveView>;
  private readonly db?: DatabaseSync;

  constructor(deps: { harness: () => Harness; live: ReturnType<typeof createLiveView>; db?: DatabaseSync }) {
    this.harness = deps.harness;
    this.live = deps.live;
    this.db = deps.db;
  }

  /**
   * {@link specEntry} 的命中缓存：一条执行的首条指令一旦写进去就不再变（entries 只追加），命中即终局。
   *
   * 为什么需要：弹窗每次轮询都会问一遍（`?taskId=` 的首屏与刷新走同一条路由），而一次**未命中**要把会话从最新
   * 往回扫完。缓存把「每次都扫」变成「第一次才扫」。上限裁到 {@link SPEC_CACHE_MAX}，避免长跑的进程给每个会话
   * 留一条。只缓存命中，不缓存 `null`：会话开头还没有指令时（刚建好会话）下一次得能重新找。
   */
  private readonly specCache = new Map<string, { entry: ThreadEntry; checkedSeq: number }>();
  private static readonly SPEC_CACHE_MAX = 512;

  /** {@link topicMark} 的缓存：一个会话的 `pi.reset` 水位，见 `TopicMark`。 */
  private readonly topicMarks = new Map<string, TopicMark>();
  private static readonly TOPIC_MARK_MAX = 512;

  /** 同会话并发话题索引同步去重：同一时刻只允许一条增量扫描写 `dm_topics`。 */
  private readonly topicSyncInflight = new Map<string, Promise<boolean>>();
  /** 未注入 `db` 时的内存兜底话题索引。 */
  private readonly memTopicState = new Map<string, { scannedSeq: number; rows: DmTopicRow[] }>();

  /**
   * 读一页 entries；**会话已经不在库里**时给 `undefined`（R-17 段 2 / D204），别的错误照旧抛。
   *
   * 为什么需要它：删 Bot 时勾了「连同对话一起删」之后，行在 `runtime.db` 里已经没了，但本进程的
   * `CachedStorage` 可能还留着那条会话记录（pi-durable 没有删除 API，缓存也没有失效入口），于是
   * `conversation()` 还给得出手、读到 entries 才抛 `StorageRequestError: Unknown conversation: N`。
   * 重启之后这种会话连 `conversation()` 都拿不到，走各方法自己的早退——两条路给同一个答案：没有正文。
   * 这不是吞错：会话不存在与「没有条目」在显示层是同一件事，而**别的**错误（拿不到库、超时）继续抛。
   */
  private async entriesPage(
    conversation: Conversation,
    query: Parameters<Conversation['entries']>[0],
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Awaited<ReturnType<Conversation['entries']>> | undefined> {
    try {
      return await conversation.entries(query, limit, cursor, ctx);
    } catch (error) {
      if (!isUnknownConversation(error)) throw error;
      return undefined;
    }
  }

  /**
   * The active context only. A reset or a compaction moves the head, so earlier entries stay in
   * storage and in the recall index, but they are not this topic anymore.
   */
  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return (await this.transcriptWindow(conversationId, limit)).entries;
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
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { entries: [], truncated: false, resumeCursor: null };

    // Scan **newest first**: the window is the current topic, so the newest page either contains the last reset
    // (topic found, stop) or is entirely inside the topic. Reading from the head instead would walk the whole
    // 5,000-entry topic on every call, and both `GET /api/threads/:id` and the SSE snapshot call this.
    const newestFirst: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    let boundaryFound = false;
    let reachedStart = false;
    let resume: Cursor | null = null;
    // 累计的可显示条数：**只算新进来的这一页**。每轮重扫一遍已累计的数组（`countDisplayable(newestFirst)`）
    // 在稀疏记录下是平方级的（50 轮 × 最多 1 万条 → 每请求几十万次 `toThreadEntry`）。
    let displayable = 0;
    // Hard cap: 50 pages × 200 = 10,000 records. Only a topic longer than that is cut by it; nothing older
    // than the topic boundary is scanned anyway, because the scan stops as soon as the reset is seen.
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
      // 会话不在库里了（见 `entriesPage` 的注释）：没有正文可返回。
      if (!chunk) return { entries: [], truncated: false, resumeCursor: null };
      const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
      // The reset starts this topic and belongs to it; everything older is another topic.
      const take = resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items;
      newestFirst.push(...take);
      displayable += this.countDisplayable(take);
      if (resetAt >= 0) {
        boundaryFound = true;
        resume = null;
        break;
      }
      cursor = chunk.next;
      if (!cursor) {
        reachedStart = true;
        resume = null;
        break;
      }
      resume = cursor;
      // Enough to fill the window and no boundary in sight: everything older would be cut anyway, so stop.
      if (displayable >= limit) break;
    }

    // Warm the deletion index **before** mapping (D115): a tombstone (`app.bot-file-removed`) is appended after the
    // entry it removes, so mapping in display order on a cold process would render the deleted attachment once
    // before the tombstone was ever read. Two passes over an in-memory array, no extra IO.
    this.live.warmAttachmentTombstones(newestFirst);
    const rawChronological = [...newestFirst].reverse();
    this.live.warmToolCalls(rawChronological);
    await this.warmPrecedingToolCallsIfNeeded(conversation, rawChronological);
    const entries = rawChronological
      .map((record) => this.live.toThreadEntry(record))
      .filter((entry): entry is ThreadEntry => entry !== undefined);

    const truncated = entries.length > limit || (!boundaryFound && !reachedStart);
    if (options?.sliceBySeq) {
      // 分页首屏：先按原始时间序（`seq`）裁出窗口上限，再统计 `shown` 清理越界 `anchorSeq` 并重排显示序，
      // 避免排序把压缩分隔条挪进被切掉的前半段而与后续 `transcriptPage`（按 min seq 续扫）出现漏条。
      const sliced = entries.length > limit ? entries.slice(-limit) : entries;
      const shown = new Set(sliced.map((entry) => entry.id));
      for (const entry of sliced) {
        if (entry.anchorSeq !== undefined && !shown.has(String(entry.anchorSeq))) entry.anchorSeq = undefined;
      }
      return {
        entries: orderEntries(sliced),
        truncated,
        resumeCursor: boundaryFound || reachedStart ? null : resume,
      };
    }

    // `anchorSeq` only means something when the entry it points at is in the same window. An old compaction
    // (head truncated away, or a head that predates the topic) keeps its own position instead.
    const shown = new Set(entries.map((entry) => entry.id));
    for (const entry of entries) {
      if (entry.anchorSeq !== undefined && !shown.has(String(entry.anchorSeq))) entry.anchorSeq = undefined;
    }

    // Return **display order**, not raw id order: a compaction divider goes in front of the entry it compressed
    // (`anchorSeq`), which is where the context was actually cut. The client applies the same comparator when it
    // merges live entries, so the position is stable across the snapshot and every later `entries` event (D39).
    const ordered = orderEntries(entries);

    const orderedTruncated = ordered.length > limit || (!boundaryFound && !reachedStart);
    return {
      entries: orderedTruncated ? ordered.slice(-limit) : ordered,
      truncated: orderedTruncated,
      resumeCursor: boundaryFound || reachedStart ? null : resume,
    };
  }

  /**
   * One page of a task's **execution trace** — what the console's "load earlier steps" reads.
   *
   * Why not `transcriptWindow`: it returns the newest page and *drops the rest*, so a long execution is readable
   * only from its tail (the Spec card itself gets pushed out of the window past 200 entries). Why not reuse
   * `historyPage` directly: that is the **raw history** read-back view — it pages by raw record and walks across
   * topics, and it does not know which records become displayable entries. A console page has to count
   * *displayable* entries and stop at the topic start, so this method drives the same `entriesPage` /
   * `cursorBeyond` primitives itself.
   *
   * Semantics: no `cursor` reads backwards from the newest entry; a cursor continues toward **older** steps (the
   * direction rides in the cursor). A page holds at most `limit` displayable entries in chronological order, and
   * `nextCursor` names the page before it (`null` = this is the first record of the execution). Nothing is
   * dropped: whatever a page is cut at comes back on the next one.
   */
  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };

    const cursorAfter =
      options.cursor && typeof options.cursor.after === 'number' && Number.isFinite(options.cursor.after)
        ? Math.trunc(options.cursor.after)
        : null;
    if (cursorAfter !== null && cursorAfter > 0) {
      const mark = await this.topicMark(conversation, conversationId);
      // 会话已删（`null`）：沿用旧行为，不给更早的页。拿不准（水位没扫到游标那么深）时**放行** —— 见
      // {@link topicMark}：宁可让一次迟到的旧游标多翻一页，也不能把合法游标判成过期把历史锁死。
      if (mark === null || this.resetsSince(mark, cursorAfter) === 'yes') {
        return { ok: true, page: { entries: [], nextCursor: null } };
      }
    }

    const limit = Math.min(Math.max(1, Math.trunc(options.limit) || TRANSCRIPT_PAGE), TRANSCRIPT_PAGE_MAX);
    const scanned: EntryRecord[] = [];
    let cursor = options.cursor;
    let reachedStart = false;
    // Where the scan stopped, for the degenerate "a page of records with nothing displayable" case.
    let resume: Cursor | null = cursor ?? null;
    // 累计的可显示条数：只算刚取回的这一页。每轮对已累计数组重跑 `countDisplayable(scanned)` 是平方级的
    // （稀疏记录下最多 50 轮 × 最多 1 万条 → 每请求约 25 万次 `toThreadEntry`：附件解析、决定卡投影）。
    let displayable = 0;
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
      if (!chunk) return { ok: false, reason: 'conversation' };
      const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
      // The reset **starts** this topic and belongs to it; everything older is another execution (D25).
      const take = resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items;
      scanned.push(...take);
      displayable += this.countDisplayable(take);
      if (resetAt >= 0) {
        reachedStart = true;
        resume = null;
        break;
      }
      cursor = chunk.next;
      if (!cursor) {
        reachedStart = true;
        resume = null;
        break;
      }
      resume = cursor;
      if (displayable >= limit) break;
    }

    // Same warming order as `transcriptWindow` (D115): tombstones before mapping, never after.
    this.live.warmAttachmentTombstones(scanned);
    const rawChronological = [...scanned].reverse();
    this.live.warmToolCalls(rawChronological);
    await this.warmPrecedingToolCallsIfNeeded(conversation, rawChronological);
    const chronological = rawChronological
      .map((record) => this.live.toThreadEntry(record))
      .filter((entry): entry is ThreadEntry => entry !== undefined);
    // 先按原始时间序切一页，再重排显示序，避免 `anchorSeq` 前移把压缩分隔条挤进被裁掉的前半段而漏页。
    const cut = chronological.length > limit;
    const sliced = cut ? chronological.slice(-limit) : chronological;
    if (sliced.length === 0) return { ok: true, page: { entries: [], nextCursor: reachedStart ? null : resume } };
    // Continue older than the oldest entry actually returned; a single probe, so the cursor's shape never leaves
    // this module. `min(seq)`, not `entries[0].seq`: display order moves a compaction divider to `anchorSeq`, so
    // the first item can carry a **larger** seq than entries after it — a cursor issued there would overlap the
    // next page (the first screen uses the same `min(seq)` rule in `routes/threads.ts`).
    const oldestSeq = sliced.reduce((min, entry) => (entry.seq < min ? entry.seq : min), sliced[0].seq);
    const shown = new Set(sliced.map((entry) => entry.id));
    for (const entry of sliced) {
      if (entry.anchorSeq !== undefined && !shown.has(String(entry.anchorSeq))) entry.anchorSeq = undefined;
    }
    const entries = orderEntries(sliced);
    return {
      ok: true,
      page: {
        entries,
        nextCursor:
          reachedStart && !cut ? null : await this.cursorBeyond(conversation, 'descending', entryIdOf(String(oldestSeq))),
      },
    };
  }

  /**
   * 当前话题的**稳定标识**：这条话题起点那条 `pi.reset` 的 seq（`0` = 整个会话没有重置过）。
   *
   * 为什么不从可见窗口里找：`transcriptWindow` 只给最新 200 条，话题长起来之后那条分隔线就滑出窗口，客户端
   * 再没有依据判断「这是另一个话题」，于是把上一个话题的轨迹并进同一条执行（#485）。这里复用 {@link topicMark}
   * 的水位，与窗口大小无关；会话读不到时 `null`（未知，调用方不要拿它判等）。
   *
   * 上限同 `topicMark`：分隔线落在最新 10,000 条原始记录之外时答 `0` —— 那种长度的话题里，客户端翻得到的
   * 窗口本来也全在当前话题之内。
   */
  async topicStartSeq(conversationId: string): Promise<number | null> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return null;
    const mark = await this.topicMark(conversation, conversationId);
    return mark === null ? null : mark.newestReset;
  }

  /**
   * The **first instruction this execution received** — what the console's Spec card shows, independent of any
   * window.
   *
   * The dialog only ever loads a page of the trace, so in a long execution the first instruction is guaranteed to
   * fall out of it (a real subagent session, `#samwroicxzoqhp`, held 265 records: the newest 200 no longer
   * contained it and the Spec card went blank mid-run). This reads it on its own: scan **newest first** to the
   * start of the execution's topic, keeping the oldest instruction seen — one pass yields both the topic start and
   * the first instruction, so the same conclusion is not read twice.
   *
   * `boardTaskId` picks **this** execution's own instruction (the entry carries `data.taskId`): when the read falls
   * back to the executor's dm, the topic may open with an unrelated older instruction, and borrowing it would be
   * worse than showing nothing. A topic instruction that is **stamped with another task** is never borrowed, and
   * neither is any instruction when `requestedConversationId` says the read already fell back to another
   * conversation — in both cases the card stays empty (D-quiet: an empty card beats a borrowed instruction).
   * Only an **unstamped** instruction read from the requested conversation itself may stand in for a missing one
   * (entries written before `data.taskId` existed).
   *
   * `requestedConversationId` is the conversation the **caller asked for** (the dm the card lives in); it is what
   * tells "we are reading another conversation now" from "this is the conversation itself".
   *
   * Cap: `TRANSCRIPT_MAX_PAGES` pages (50 × 200 = 10,000 raw records). Past it, log and answer `null` — an empty
   * card beats an instruction borrowed from another execution.
   */
  async specEntry(
    conversationId: string,
    boardTaskId?: string,
    requestedConversationId?: string,
  ): Promise<ThreadEntry | null> {
    const cacheKey = `${conversationId}\u0000${boardTaskId ?? ''}`;
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) {
      this.evictSpecCacheForConversation(conversationId);
      return null;
    }
    const cached = this.specCache.get(cacheKey);
    if (cached) {
      const mark = await this.topicMark(conversation, conversationId);
      // 只有**确知**游标之后没有新的 `pi.reset` 才认缓存；拿不准时按「重置过」处理 —— 重扫一遍能给出当前话题的
      // 正确首条指令，比留一张旧话题的 Spec 卡安全。
      if (mark !== null && this.resetsSince(mark, cached.checkedSeq + 1) === 'no') {
        if (mark.scannedTo > cached.checkedSeq) cached.checkedSeq = mark.scannedTo;
        return cached.entry;
      }
      this.evictSpecCacheForConversation(conversationId);
    }
    let candidate: ThreadEntry | null = null;
    let own: ThreadEntry | null = null;
    let cursor: Cursor | undefined;
    let latestSeq = 0;
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
      if (!chunk) return null;
      if (page === 0 && chunk.items[0]) {
        latestSeq = Number(chunk.items[0].id) || 0;
      }
      const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
      for (const record of resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items) {
        if (!isInstructionRecord(record)) continue;
        const entry = this.live.toThreadEntry(record);
        // Scanning backwards, every hit is older than the last: the final hit is the first instruction.
        if (entry && isInstructionEntry(entry)) {
          candidate = entry;
          // 本执行自己的那条派活指令（`data.taskId`）：回退到执行方 dm 时，dm 的 topic 开头可能是别的任务。
          if (boardTaskId && entry.taskId === boardTaskId) own = entry;
        }
      }
      if (resetAt >= 0 || !chunk.next) {
        // 借用判据：「空卡好过别人的指令」。`own` 缺失时还能不能拿 topic 最老那条顶上，看两件事：
        // 1) 那条是否已被**别的任务**标记了归属（`data.taskId`）—— 是就一定不能借用；
        // 2) 这次读是不是已经跨了会话（`conversationId !== requestedConversationId`，即回退到执行方 dm 或
        //    读了别处的会话）—— 是的话「本执行的指令」根本没读到，也不能借用。
        // 两条都不成立（读的就是请求指定的会话、那条又是没标记归属的老记录）才回退，保持历史行为。
        // （前提：平台当前只有一把访问密码、没有 per-user ACL，所以这里不做 cid↔taskId 的归属校验；
        //   将来上 ACL 时，这里必须补上「这条执行是否真的属于这个会话」的检查。）
        const claimedByOther =
          boardTaskId !== undefined && candidate !== null && candidate.taskId !== undefined && candidate.taskId !== boardTaskId;
        const fellBack =
          boardTaskId !== undefined &&
          requestedConversationId !== undefined &&
          requestedConversationId !== conversationId;
        const found = own ?? (claimedByOther || fellBack ? null : candidate);
        if (found) this.rememberSpec(cacheKey, found, Math.max(latestSeq, found.seq));
        return found;
      }
      cursor = chunk.next;
    }
    log.warn(`spec scan hit its ${TRANSCRIPT_MAX_PAGES}-page cap in ${conversationId}; no spec shown`);
    return null;
  }

  /**
   * “这条会话在 `minSeq` 之后出现过 `pi.reset` 吗”的三态回答（见 {@link topicMark}）：
   * - `yes`：确定有 —— 游标已过期；
   * - `no`：确定没有（`[from, 最新]` 这段扫过且干净）；
   * - `unknown`：这段水位没扫到，不知道。
   *
   * 两个调用方拿不准时的取舍相反：`transcriptPage` 当成 `no`（不能让一个合法游标把历史锁死），
   * `specEntry` 当成 `yes`（宁可重扫一遍，也不留一张旧话题的 Spec 卡）。
   */
  private resetsSince(mark: TopicMark, minSeq: number): 'yes' | 'no' | 'unknown' {
    const from = Math.max(1, Math.trunc(minSeq));
    if (mark.newestReset >= from) return 'yes';
    if (from >= mark.floor) return 'no';
    return 'unknown';
  }

  /**
   * 一个会话的话题水位：最新一条 `pi.reset` 的 seq（`0` = 还没见到）、已经**连续**扫到的下界 `floor`
   * （`[floor, 最新]` 全部扫过），以及扫到的最高 seq `scannedTo`。
   *
   * 为什么要缓存：`transcriptPage` 每收到一个游标都要问「这条游标之后重置过吗」，而答案在游标**上方** ——
   * 每次从最新往回扫到游标是 O(距离)，一条执行翻 10 页就是二次量级。这里按会话增量维护：第一次扫一遍，之后
   * 每次只扫「上次扫到的位置到现在」这一小段（没有新记录时只读最新一条就返回）。
   *
   * 扫描上限仍是 `TRANSCRIPT_MAX_PAGES` 页（10,000 条），**够不到底就不下否定结论**（`floor` 只摘到真正扫过
   * 的位置）：一个离最新超过 10,000 条的**合法**游标不能被判成「过期游标」，否则客户端拿到 `entries: []` +
   * `nextCursor: null`，更早的历史从此翻不到、按钮消失（#478 复审阻塞项；#473 的稀疏会话正是这个形状）。
   * 安全性不靠这一处：`transcriptPage` 自己往更早扫时遇到 `pi.reset` 会停，客户端的 `applyEarlierPage` 也会
   * 丢弃早于话题起点的迟到分页。
   */
  private async topicMark(conversation: Conversation, conversationId: string): Promise<TopicMark | null> {
    const cached = this.topicMarks.get(conversationId);
    // 只读最新一条：两次轮询之间没有新记录时，这就是全部代价。
    const head = await this.entriesPage(conversation, { order: 'descending' }, 1, undefined);
    if (!head) return null;
    const headSeq = Number(head.items[0]?.id) || 0;
    let scannedTo = cached?.scannedTo ?? 0;
    let floor = cached?.floor ?? 1;
    let newestReset = cached?.newestReset ?? 0;
    if (headSeq <= scannedTo) return { scannedTo, floor, newestReset };
    let cursor: Cursor | undefined;
    let reachedFloor = false;
    let foundReset = 0;
    let lowest = scannedTo + 1;
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
      const chunk = await this.entriesPage(
        conversation,
        { order: 'descending', minEntryId: entryIdOf(String(scannedTo + 1)) },
        TRANSCRIPT_PAGE,
        cursor,
      );
      if (!chunk) return null;
      // 降序读：第一条命中的 `pi.reset` 就是最新那条，比它更早的重置不是「最新」，不用再往下扫。
      for (const record of chunk.items) {
        if (record.kind !== 'pi.reset') continue;
        const seq = Number(record.id) || 0;
        if (seq > foundReset) foundReset = seq;
      }
      const last = chunk.items[chunk.items.length - 1];
      if (last) lowest = Number(last.id) || lowest;
      cursor = chunk.next;
      if (foundReset > 0) break;
      if (!cursor) {
        reachedFloor = true;
        break;
      }
    }
    // 找到边界：`floor` 最少能上提到它（更早的历史与「有没有更新的重置」无关）。
    if (foundReset > 0) {
      newestReset = Math.max(newestReset, foundReset);
      floor = Math.min(floor, foundReset);
    } else if (!reachedFloor) {
      // 被 cap 截断：只摘到真正扫过的位置，更往下「不知道」（`resetsSince` 会答 `unknown`）。
      floor = Math.max(floor, lowest);
      log.warn(
        `topic-boundary scan hit its ${TRANSCRIPT_MAX_PAGES}-page cap in ${conversationId}; ` +
          'the region below it is left unscanned, so no new topic boundary is assumed there',
      );
    }
    this.topicMarks.set(conversationId, { scannedTo: headSeq, floor, newestReset });
    if (this.topicMarks.size > ThreadQuery.TOPIC_MARK_MAX) this.topicMarks.clear();
    return { scannedTo: headSeq, floor, newestReset };
  }

  private evictSpecCacheForConversation(conversationId: string): void {
    const prefix = `${conversationId}\u0000`;
    for (const key of this.specCache.keys()) {
      if (key.startsWith(prefix)) this.specCache.delete(key);
    }
  }

  private rememberSpec(cacheKey: string, entry: ThreadEntry, checkedSeq: number): void {
    if (this.specCache.size >= ThreadQuery.SPEC_CACHE_MAX) this.specCache.clear();
    this.specCache.set(cacheKey, { entry, checkedSeq });
  }

  /** The cursor that continues **older** than `entryId`, for starting the page before a known window. */
  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return null;
    return await this.cursorBeyond(conversation, 'descending', entryIdOf(entryId));
  }

  /** How many of these records would survive `toThreadEntry` — the count `limit` is compared against. */
  private countDisplayable(records: readonly EntryRecord[]): number {
    let count = 0;
    for (const record of records) if (this.live.toThreadEntry(record) !== undefined) count += 1;
    return count;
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
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return { ok: false, reason: 'conversation' };

    const limit = Math.min(Math.max(1, Math.trunc(options.limit) || HISTORY_PAGE_DEFAULT), HISTORY_PAGE_MAX);
    let anchor: EntryId | undefined;
    if (options.around !== undefined) {
      // Ids are numbers, and storage compares them as numbers: a non-numeric `around` cannot name an
      // entry, so it must be rejected here rather than handed down as NaN.
      const parsed = Number(options.around);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false, reason: 'entry' };
      anchor = entryIdOf(options.around);
    }
    // A cursor carries the direction it was issued for, so a continuation never silently flips sides;
    // an `around` anchor always reads forwards, and a fresh read starts at the newest entry.
    const order: 'ascending' | 'descending' =
      anchor !== undefined ? 'ascending' : options.cursor?.order === 'ascending' ? 'ascending' : 'descending';
    const cursor = anchor === undefined ? options.cursor : undefined;

    const page = await this.entriesPage(
      conversation,
      anchor === undefined ? { order } : { order, minEntryId: anchor },
      limit,
      cursor,
    );
    if (!page) return { ok: false, reason: 'conversation' };
    const records = page.items;
    // Bounds are inclusive, so a real anchor is the first record of such a scan. Anything else means that
    // id is not an entry of this conversation — including an id past the end, which scans to nothing.
    if (anchor !== undefined && (records.length === 0 || String(records[0].id) !== options.around)) {
      return { ok: false, reason: 'entry' };
    }
    if (records.length === 0) return { ok: true, page: { entries: [], nextCursor: null, prevCursor: null } };

    const chronological = order === 'descending' ? [...records].reverse() : [...records];
    const oldest = chronological[0];
    const newest = chronological[chronological.length - 1];
    this.live.warmAttachmentTombstones(records);
    this.live.warmToolCalls(chronological);
    await this.warmPrecedingToolCallsIfNeeded(conversation, chronological);
    return {
      ok: true,
      page: {
        entries: chronological
          .map((record) => this.live.toThreadEntry(record))
          .filter((entry): entry is ThreadEntry => entry !== undefined),
        // The scan's own `next` points one way; the other side is derived from a one-entry probe on this
        // page's boundary, so a cursor is never assembled by hand.
        nextCursor: order === 'descending' ? page.next ?? null : await this.cursorBeyond(conversation, 'descending', oldest.id),
        prevCursor: order === 'ascending' ? page.next ?? null : await this.cursorBeyond(conversation, 'ascending', newest.id),
      },
    };
  }

  /**
   * The cursor that continues `order` **past** `boundary`: a one-entry scan starting at it returns the
   * boundary itself plus its continuation, so callers never need to know the storage cursor's shape.
   */
  private async cursorBeyond(
    conversation: Conversation,
    order: 'ascending' | 'descending',
    boundary: EntryId,
  ): Promise<Cursor | null> {
    const probe = await conversation.entries(
      order === 'ascending' ? { order, minEntryId: boundary } : { order, maxEntryId: boundary },
      1,
      undefined,
      ctx,
    );
    return probe.next ?? null;
  }

  /**
   * When a slice starts on a `pi.tool-result` whose preceding `pi.assistant` (`toolCall.arguments`) fell just
   * older than the scan boundary (or on single-entry `/content` reads), peek up to 50 older entries once so
   * `toThreadEntry` still resolves `toolArgs`.
   */
  private async warmPrecedingToolCallsIfNeeded(
    conversation: Conversation,
    chronological: readonly EntryRecord[],
  ): Promise<void> {
    if (chronological.length === 0) return;
    const cid = conversationKey(conversation.id);
    let missing = false;
    for (const record of chronological) {
      const msg = (record as { model?: ReadonlyArray<{ role?: unknown; toolCallId?: unknown }> }).model?.[0];
      if (!msg) continue;
      if (msg.role === 'assistant') break;
      if (msg.role === 'toolResult') {
        const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : '';
        if (callId && !this.live.hasToolCall(cid, callId)) {
          missing = true;
          break;
        }
      }
    }
    if (!missing) return;
    const lookbackCursor = await this.cursorBeyond(conversation, 'descending', chronological[0].id);
    if (!lookbackCursor) return;
    const older = await this.entriesPage(conversation, { order: 'descending' }, 50, lookbackCursor);
    if (older && older.items.length > 0) {
      this.live.warmToolCalls(older.items);
    }
  }

  /**
   * Split the raw history into topics at `pi.reset` boundaries (PRD §14.6 / §14.5 M5, D25/D27).
   *
   * 默认走 `bot.db` 持久化增量索引（`dm_topics` + `dm_topic_state`）：每次只从上次 `scanned_seq + 1` 增量续扫，
   * 零写入时仅 seek 最新 1 条 entry。显式传了 `maxRecords` 时（如测试扫描上限），保留受限降序扫路径。
   */
  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    if (maxRecords !== undefined) {
      const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return { ok: false, reason: 'conversation' };
      const built = await this.scanTopics(conversation, conversationId, maxRecords);
      if (built === undefined) return { ok: false, reason: 'conversation' };
      return { ok: true, topics: built.topics, truncated: built.truncated };
    }
    const synced = await this.syncDmTopics(conversationId);
    if (!synced) return { ok: false, reason: 'conversation' };
    if (this.db) {
      return { ok: true, topics: listAllDmTopics(this.db, conversationId), truncated: false };
    }
    const rows = this.memTopicState.get(conversationId)?.rows ?? [];
    const maxIndex = rows.length > 0 ? rows[rows.length - 1]!.topicIndex : 0;
    return {
      ok: true,
      truncated: false,
      topics: rows.map((row, offset) => ({
        id: row.firstEntryId,
        index: row.topicIndex,
        startedAt: row.startedAt,
        entryCount: row.entryCount,
        preview: row.preview,
        isCurrent: row.topicIndex === maxIndex,
        nextTopicId: rows[offset + 1]?.firstEntryId ?? null,
      })),
    };
  }

  /**
   * One page of the topic list, **newest first** ({@link TopicsPage}), optionally filtered by keyword or `#index`.
   */
  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    const limit = Math.min(Math.max(options.limit ?? TOPIC_LIST_DEFAULT, 1), TOPIC_LIST_MAX);
    const before = decodeTopicsCursor(options.cursor);
    if (options.maxRecords !== undefined) {
      const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return { ok: false, reason: 'conversation' };
      const built = await this.scanTopics(conversation, conversationId, options.maxRecords);
      if (built === undefined) return { ok: false, reason: 'conversation' };
      const needle = options.q?.trim().toLowerCase() ?? '';
      const idxMatch = needle && /^#?(\d+)$/.test(needle) ? Number.parseInt(needle.replace(/^#/, ''), 10) : null;
      const filtered = needle
        ? built.topics.filter(
            (topic) =>
              topic.preview.toLowerCase().includes(needle) ||
              (idxMatch !== null && topic.index === idxMatch),
          )
        : built.topics;
      const newestFirst = [...filtered].reverse();
      const start = before === undefined ? newestFirst : newestFirst.filter((topic) => topic.index < before);
      const page = start.slice(0, limit);
      const tail = start.length > page.length ? page[page.length - 1] : undefined;
      return {
        ok: true,
        page: {
          topics: page,
          nextCursor: tail === undefined ? null : encodeTopicsCursor(tail.index),
          total: filtered.length,
          truncated: built.truncated,
        },
      };
    }

    const synced = await this.syncDmTopics(conversationId);
    if (!synced) return { ok: false, reason: 'conversation' };
    if (this.db) {
      return {
        ok: true,
        page: queryDmTopicsPage(this.db, {
          conversationId,
          limit,
          beforeIndex: before,
          query: options.q,
        }),
      };
    }
    const rows = this.memTopicState.get(conversationId)?.rows ?? [];
    return {
      ok: true,
      page: filterAndPageMemoryTopics(rows, {
        limit,
        beforeIndex: before,
        query: options.q,
      }),
    };
  }

  /**
   * 增量同步单个会话的 `dm_topics` 索引到最新 entry：
   * - 无新增记录时只 seek 头部 1 条即返回；
   * - 有新增记录时仅正序扫描 `(scannedSeq, 最新]` 并原地折叠更新尾段与新增段。
   */
  async syncDmTopics(conversationId: string): Promise<boolean> {
    const inflight = this.topicSyncInflight.get(conversationId);
    if (inflight) return inflight;
    const job = this.runSyncDmTopics(conversationId).finally(() => {
      if (this.topicSyncInflight.get(conversationId) === job) {
        this.topicSyncInflight.delete(conversationId);
      }
    });
    this.topicSyncInflight.set(conversationId, job);
    return job;
  }

  private async runSyncDmTopics(conversationId: string): Promise<boolean> {
    const conversation = await this.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return false;

    const head = await this.entriesPage(conversation, { order: 'descending' }, 1, undefined);
    if (!head) return false;
    const headSeq = Number(head.items[0]?.id) || 0;

    let scannedSeq = this.db
      ? (getDmTopicState(this.db, conversationId)?.scannedSeq ?? 0)
      : (this.memTopicState.get(conversationId)?.scannedSeq ?? 0);

    if (headSeq === 0) {
      if (scannedSeq > 0) {
        if (this.db) {
          applyDmTopicUpdates(this.db, {
            conversationId,
            scannedSeq: 0,
            rows: [],
            resetAll: true,
            now: Date.now(),
          });
        } else {
          this.memTopicState.set(conversationId, { scannedSeq: 0, rows: [] });
        }
      }
      return true;
    }

    if (headSeq === scannedSeq) return true;

    let resetAll = false;
    let tail: DmTopicRow | undefined;
    if (headSeq < scannedSeq) {
      resetAll = true;
      scannedSeq = 0;
    } else if (scannedSeq > 0) {
      if (this.db) {
        tail = getTailDmTopic(this.db, conversationId);
      } else {
        const memRows = this.memTopicState.get(conversationId)?.rows;
        tail = memRows && memRows.length > 0 ? memRows[memRows.length - 1] : undefined;
      }
    }

    let cursor: Cursor | undefined;
    let currentTail = tail;
    let maxSeq = scannedSeq;
    const touchedByIndex = new Map<number, DmTopicRow>();

    for (;;) {
      const query =
        cursor === undefined && scannedSeq > 0
          ? { order: 'ascending' as const, minEntryId: entryIdOf(String(scannedSeq + 1)) }
          : { order: 'ascending' as const };
      const chunk = await this.entriesPage(conversation, query, TOPIC_PAGE, cursor);
      if (!chunk) return false;
      if (chunk.items.length > 0) {
        const folded = foldRecordsIntoDmTopics(
          currentTail,
          chunk.items,
          (record) => this.live.toThreadEntry(record),
        );
        currentTail = folded.tail;
        if (folded.maxSeq > maxSeq) maxSeq = folded.maxSeq;
        for (const row of folded.touched) {
          touchedByIndex.set(row.topicIndex, row);
        }
      }
      cursor = chunk.next;
      if (!cursor) break;
    }

    const touched = [...touchedByIndex.values()].sort((a, b) => a.topicIndex - b.topicIndex);
    const nextScannedSeq = Math.max(maxSeq, headSeq);
    if (this.db) {
      applyDmTopicUpdates(this.db, {
        conversationId,
        scannedSeq: nextScannedSeq,
        rows: touched,
        resetAll,
        now: Date.now(),
      });
    } else {
      const prevRows = resetAll ? [] : [...(this.memTopicState.get(conversationId)?.rows ?? [])];
      const byIndex = new Map<number, DmTopicRow>(prevRows.map((row) => [row.topicIndex, row]));
      for (const row of touched) byIndex.set(row.topicIndex, row);
      this.memTopicState.set(conversationId, {
        scannedSeq: nextScannedSeq,
        rows: [...byIndex.values()].sort((a, b) => a.topicIndex - b.topicIndex),
      });
    }
    return true;
  }

  /** The scan itself: walk the raw history newest-first and cut it at `pi.reset` (used when `maxRecords` is pinned). */
  private async scanTopics(
    conversation: Conversation,
    conversationId: string,
    maxRecords: number,
  ): Promise<{ topics: Topic[]; truncated: boolean } | undefined> {
    type Draft = {
      /** First entry of the segment: its reset, or the oldest entry of the open-ended first topic. */
      firstId: string;
      /** Oldest entry scanned into this draft so far; only used when no reset closes it. */
      oldestId?: string;
      entryCount: number;
      startedAt: number | null;
      fromUser?: string;
      fromAny?: string;
      /** Anything besides resets: what makes a segment worth returning on its own. */
      hasContent: boolean;
    };
    const drafts: Draft[] = [];
    let current: Draft | undefined;
    let truncated = false;
    let scanned = 0;
    let cursor: Cursor | undefined;

    for (;;) {
      const remaining = maxRecords - scanned;
      if (remaining <= 0) break;
      const chunk = await this.entriesPage(conversation, { order: 'descending' }, Math.min(TOPIC_PAGE, remaining), cursor);
      if (!chunk) return undefined;
      for (const record of chunk.items) {
        scanned += 1;
        const id = String(record.id);
        const entry = this.live.toThreadEntry(record);
        if (!current) current = { firstId: id, entryCount: 0, startedAt: null, hasContent: false };
        if (record.kind === 'pi.reset') {
          // A reset heads the segment it opens, so going backwards it is the last entry of the segment
          // being accumulated: that segment is complete right here.
          current.firstId = id;
          if (entry) current.entryCount += 1;
          drafts.push(current);
          current = undefined;
          continue;
        }
        current.oldestId = id;
        current.hasContent = true;
        if (!entry) continue;
        current.entryCount += 1;
        // Reading backwards, the last value written is the earliest one — which is what a topic reports.
        if (entry.ts > 0) current.startedAt = entry.ts;
        if (entry.role === 'divider') continue;
        if (entry.text.trim()) {
          current.fromAny = entry.text;
          if (entry.role === 'user') current.fromUser = entry.text;
        }
      }
      cursor = chunk.next;
      if (!cursor) break;
      if (scanned >= maxRecords) {
        truncated = true;
        log.warn(`topics(${conversationId}): stopped after ${scanned} entries; older topics are missing`);
        break;
      }
    }
    if (current) {
      // The oldest topic: no reset above it, so it starts at the oldest entry we saw. Under `truncated`
      // that is not its real start and `entryCount` only covers the scanned part.
      current.firstId = current.oldestId ?? current.firstId;
      drafts.push(current);
    }

    // An empty (reset-only) segment merges into the newer segment it directly precedes; the merged one
    // keeps the earliest reset as its head, which is what a viewer jump has to land on.
    const merged: Draft[] = [];
    for (const draft of drafts) {
      const newer = merged[merged.length - 1];
      if (!draft.hasContent && newer) {
        newer.entryCount += draft.entryCount;
        newer.firstId = draft.firstId;
        newer.startedAt = draft.startedAt ?? newer.startedAt;
        newer.fromAny = draft.fromAny ?? newer.fromAny;
        newer.fromUser = draft.fromUser ?? newer.fromUser;
        continue;
      }
      merged.push(draft);
    }

    merged.reverse();
    return {
      truncated,
      topics: merged.map((draft, offset) => ({
        id: draft.firstId,
        index: offset + 1,
        startedAt: draft.startedAt,
        entryCount: draft.entryCount,
        preview: clipPreview(draft.fromUser ?? draft.fromAny ?? ''),
        isCurrent: offset === merged.length - 1,
        nextTopicId: merged[offset + 1]?.firstId ?? null,
      })),
    };
  }
}
