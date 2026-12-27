import type { Conversation, Cursor, EntryRecord } from '@earendil-works/pi-durable';
import { isProcessThreadEntry } from '../../contracts/thread.js';
import { conversationIdOf, entryIdOf } from '../../domain/conversation-id.js';
import type { createLiveView, ThreadEntry } from '../live-view.js';
import {
  SPEC_CACHE_MAX,
  TOPIC_MARK_MAX,
  TRANSCRIPT_LIMIT,
  TRANSCRIPT_MAX_PAGES,
  TRANSCRIPT_PAGE,
  TRANSCRIPT_PAGE_MAX,
} from './constants.js';
import { cursorBeyond, entriesPage, warmPrecedingToolCallsIfNeeded } from './entries.js';
import { ctx, log } from './internal.js';
import type { ThreadQueryState, TopicMark } from './internal.js';
import type { TranscriptPage } from './types.js';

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
 * The active context only. A reset or a compaction moves the head, so earlier entries stay in
 * storage and in the recall index, but they are not this topic anymore.
 */
function sliceChronologicalByVisible(
  chronological: ThreadEntry[],
  limit: number,
  reachedStart: boolean,
): { sliced: ThreadEntry[]; cut: boolean } {
  let totalVisible = 0;
  for (const entry of chronological) {
    if (!isProcessThreadEntry(entry)) totalVisible += 1;
  }

  if (totalVisible > limit) {
    let visible = 0;
    let cutIndex = chronological.length;
    for (let i = chronological.length - 1; i >= 0; i -= 1) {
      if (!isProcessThreadEntry(chronological[i]!)) {
        visible += 1;
        if (visible === limit) {
          cutIndex = i;
          break;
        }
      }
    }
    const anchor = chronological[cutIndex];
    if (anchor && anchor.role !== 'user' && anchor.kind !== 'pi.reset') {
      while (cutIndex > 0 && isProcessThreadEntry(chronological[cutIndex - 1]!)) {
        cutIndex -= 1;
      }
    }
    return { sliced: chronological.slice(cutIndex), cut: cutIndex > 0 };
  }

  if (!reachedStart) {
    const firstVisibleIdx = chronological.findIndex((entry) => !isProcessThreadEntry(entry));
    if (firstVisibleIdx > 0) {
      const firstVisible = chronological[firstVisibleIdx]!;
      if (firstVisible.role === 'user' || firstVisible.kind === 'pi.reset') {
        return { sliced: chronological.slice(firstVisibleIdx), cut: true };
      }
      if (totalVisible >= 2) {
        return { sliced: chronological.slice(firstVisibleIdx + 1), cut: true };
      }
    }
  }

  return { sliced: chronological, cut: false };
}

function countDisplayUnits(
  live: ReturnType<typeof createLiveView>,
  records: readonly EntryRecord[],
  unit: 'entry' | 'visible',
): number {
  let count = 0;
  for (const record of records) {
    const entry = live.toThreadEntry(record);
    if (entry === undefined) continue;
    if (unit === 'entry' || !isProcessThreadEntry(entry)) count += 1;
  }
  return count;
}

export async function transcript(state: ThreadQueryState, conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
  return (await transcriptWindow(state, conversationId, limit)).entries;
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
export async function transcriptWindow(
  state: ThreadQueryState,
  conversationId: string,
  limit = TRANSCRIPT_LIMIT,
  options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return { entries: [], truncated: false, resumeCursor: null };

  const unit = options?.unit ?? 'entry';
  const scanTarget = unit === 'visible' ? limit + 1 : limit;

  // Scan **newest first**: the window is the current topic, so the newest page either contains the last reset
  // (topic found, stop) or is entirely inside the topic. Reading from the head instead would walk the whole
  // 5,000-entry topic on every call, and both `GET /api/threads/:id` and the SSE snapshot call this.
  const newestFirst: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  let boundaryFound = false;
  let reachedStart = false;
  let resume: Cursor | null = null;
  // 累计的计数：**只算新进来的这一页**。每轮重扫一遍已累计的数组（`countDisplayable(newestFirst)`）
  // 在稀疏记录下是平方级的（50 轮 × 最多 1 万条 → 每请求几十万次 `toThreadEntry`）。
  let counted = 0;
  // Hard cap: 50 pages × 200 = 10,000 records. Only a topic longer than that is cut by it; nothing older
  // than the topic boundary is scanned anyway, because the scan stops as soon as the reset is seen.
  for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
    const chunk = await entriesPage(state, conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
    // 会话不在库里了（见 `entriesPage` 的注释）：没有正文可返回。
    if (!chunk) return { entries: [], truncated: false, resumeCursor: null };
    const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
    // The reset starts this topic and belongs to it; everything older is another topic.
    const take = resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items;
    newestFirst.push(...take);
    counted += countDisplayUnits(state.live, take, unit);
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
    if (counted >= scanTarget) break;
  }

  // Warm the deletion index **before** mapping (D115): a tombstone (`app.bot-file-removed`) is appended after the
  // entry it removes, so mapping in display order on a cold process would render the deleted attachment once
  // before the tombstone was ever read. Two passes over an in-memory array, no extra IO.
  state.live.warmAttachmentTombstones(newestFirst);
  const rawChronological = [...newestFirst].reverse();
  state.live.warmToolCalls(rawChronological);
  await warmPrecedingToolCallsIfNeeded(state, conversation, rawChronological);
  const entries = rawChronological
    .map((record) => state.live.toThreadEntry(record))
    .filter((entry): entry is ThreadEntry => entry !== undefined);

  if (options?.sliceBySeq) {
    // 分页首屏：先按原始时间序（`seq`）裁出窗口上限，再统计 `shown` 清理越界 `anchorSeq` 并重排显示序，
    // 避免排序把压缩分隔条挪进被切掉的前半段而与后续 `transcriptPage`（按 min seq 续扫）出现漏条。
    const { sliced, cut } =
      unit === 'visible'
        ? sliceChronologicalByVisible(entries, limit, boundaryFound || reachedStart)
        : { sliced: entries.length > limit ? entries.slice(-limit) : entries, cut: entries.length > limit };
    const truncated = cut || (!boundaryFound && !reachedStart);
    const shown = new Set(sliced.map((entry) => entry.id));
    for (const entry of sliced) {
      if (entry.anchorSeq !== undefined && !shown.has(String(entry.anchorSeq))) entry.anchorSeq = undefined;
    }
    return {
      entries: orderEntries(sliced),
      truncated,
      resumeCursor: boundaryFound || reachedStart ? null : resume,
      cut,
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
export async function transcriptPage(
  state: ThreadQueryState,
  conversationId: string,
  options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return { ok: false, reason: 'conversation' };

  const cursorAfter =
    options.cursor && typeof options.cursor.after === 'number' && Number.isFinite(options.cursor.after)
      ? Math.trunc(options.cursor.after)
      : null;
  if (cursorAfter !== null && cursorAfter > 0) {
    const mark = await topicMark(state, conversation, conversationId);
    // 会话已删（`null`）：沿用旧行为，不给更早的页。拿不准（水位没扫到游标那么深）时**放行** —— 见
    // {@link topicMark}：宁可让一次迟到的旧游标多翻一页，也不能把合法游标判成过期把历史锁死。
    if (mark === null || resetsSince(state, mark, cursorAfter) === 'yes') {
      return { ok: true, page: { entries: [], nextCursor: null } };
    }
  }

  const limit = Math.min(Math.max(1, Math.trunc(options.limit) || TRANSCRIPT_PAGE), TRANSCRIPT_PAGE_MAX);
  const unit = options.unit ?? 'entry';
  const scanTarget = unit === 'visible' ? limit + 1 : limit;
  const scanned: EntryRecord[] = [];
  let cursor = options.cursor;
  let reachedStart = false;
  // Where the scan stopped, for the degenerate "a page of records with nothing displayable" case.
  let resume: Cursor | null = cursor ?? null;
  // 累计的计数：只算刚取回的这一页。每轮对已累计数组重跑 `countDisplayable(scanned)` 是平方级的
  // （稀疏记录下最多 50 轮 × 最多 1 万条 → 每请求约 25 万次 `toThreadEntry`：附件解析、决定卡投影）。
  let counted = 0;
  for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
    const chunk = await entriesPage(state, conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
    if (!chunk) return { ok: false, reason: 'conversation' };
    const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
    // The reset **starts** this topic and belongs to it; everything older is another execution (D25).
    const take = resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items;
    scanned.push(...take);
    counted += countDisplayUnits(state.live, take, unit);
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
    if (counted >= scanTarget) break;
  }

  // Same warming order as `transcriptWindow` (D115): tombstones before mapping, never after.
  state.live.warmAttachmentTombstones(scanned);
  const rawChronological = [...scanned].reverse();
  state.live.warmToolCalls(rawChronological);
  await warmPrecedingToolCallsIfNeeded(state, conversation, rawChronological);
  const chronological = rawChronological
    .map((record) => state.live.toThreadEntry(record))
    .filter((entry): entry is ThreadEntry => entry !== undefined);
  // 先按原始时间序切一页，再重排显示序，避免 `anchorSeq` 前移把压缩分隔条挤进被裁掉的前半段而漏页。
  const { sliced, cut } =
    unit === 'visible'
      ? sliceChronologicalByVisible(chronological, limit, reachedStart)
      : { sliced: chronological.length > limit ? chronological.slice(-limit) : chronological, cut: chronological.length > limit };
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
        reachedStart && !cut
          ? null
          : !cut && resume
            ? resume
            : await cursorBeyond(state, conversation, 'descending', entryIdOf(String(oldestSeq))),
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
export async function topicStartSeq(state: ThreadQueryState, conversationId: string): Promise<number | null> {
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return null;
  const mark = await topicMark(state, conversation, conversationId);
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
export async function specEntry(
  state: ThreadQueryState,
  conversationId: string,
  boardTaskId?: string,
  requestedConversationId?: string,
): Promise<ThreadEntry | null> {
  const cacheKey = `${conversationId}\u0000${boardTaskId ?? ''}`;
  const conversation = await state.harness().conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) {
    evictSpecCacheForConversation(state, conversationId);
    return null;
  }
  const cached = state.specCache.get(cacheKey);
  if (cached) {
    const mark = await topicMark(state, conversation, conversationId);
    // 只有**确知**游标之后没有新的 `pi.reset` 才认缓存；拿不准时按「重置过」处理 —— 重扫一遍能给出当前话题的
    // 正确首条指令，比留一张旧话题的 Spec 卡安全。
    if (mark !== null && resetsSince(state, mark, cached.checkedSeq + 1) === 'no') {
      if (mark.scannedTo > cached.checkedSeq) cached.checkedSeq = mark.scannedTo;
      return cached.entry;
    }
    evictSpecCacheForConversation(state, conversationId);
  }
  let candidate: ThreadEntry | null = null;
  let own: ThreadEntry | null = null;
  let cursor: Cursor | undefined;
  let latestSeq = 0;
  for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page += 1) {
    const chunk = await entriesPage(state, conversation, { order: 'descending' }, TRANSCRIPT_PAGE, cursor);
    if (!chunk) return null;
    if (page === 0 && chunk.items[0]) {
      latestSeq = Number(chunk.items[0].id) || 0;
    }
    const resetAt = chunk.items.findIndex((record) => record.kind === 'pi.reset');
    for (const record of resetAt >= 0 ? chunk.items.slice(0, resetAt + 1) : chunk.items) {
      if (!isInstructionRecord(record)) continue;
      const entry = state.live.toThreadEntry(record);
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
      if (found) rememberSpec(state, cacheKey, found, Math.max(latestSeq, found.seq));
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
export function resetsSince(state: ThreadQueryState, mark: TopicMark, minSeq: number): 'yes' | 'no' | 'unknown' {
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
export async function topicMark(state: ThreadQueryState, conversation: Conversation, conversationId: string): Promise<TopicMark | null> {
  const cached = state.topicMarks.get(conversationId);
  // 只读最新一条：两次轮询之间没有新记录时，这就是全部代价。
  const head = await entriesPage(state, conversation, { order: 'descending' }, 1, undefined);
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
    const chunk = await entriesPage(
      state,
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
  state.topicMarks.set(conversationId, { scannedTo: headSeq, floor, newestReset });
  if (state.topicMarks.size > TOPIC_MARK_MAX) state.topicMarks.clear();
  return { scannedTo: headSeq, floor, newestReset };
}

export function evictSpecCacheForConversation(state: ThreadQueryState, conversationId: string): void {
  const prefix = `${conversationId}\u0000`;
  for (const key of state.specCache.keys()) {
    if (key.startsWith(prefix)) state.specCache.delete(key);
  }
}

export function rememberSpec(state: ThreadQueryState, cacheKey: string, entry: ThreadEntry, checkedSeq: number): void {
  if (state.specCache.size >= SPEC_CACHE_MAX) state.specCache.clear();
  state.specCache.set(cacheKey, { entry, checkedSeq });
}

/** How many of these records would survive `toThreadEntry` — the count `limit` is compared against. */
export function countDisplayable(state: ThreadQueryState, records: readonly EntryRecord[]): number {
  let count = 0;
  for (const record of records) if (state.live.toThreadEntry(record) !== undefined) count += 1;
  return count;
}
