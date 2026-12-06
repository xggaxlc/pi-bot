import { entryMinSeq } from '../../../src/contracts/thread.js';
import type { LiveStateView, ThreadEntry } from '../types';
import { mergeThreadEntries } from '../store/reducers';

/**
 * 对话窗口的「只增不删」写入 + 断线补拉（W-q / D211）。
 *
 * 为什么单独一个模块：这个 bug 的现场是**两个数据源抢同一格状态** —— 首屏 `GET /api/threads/:cid` 与这个会话的
 * SSE。谁后到谁赢的写法在「页面刚打开就发消息」时会把已经渲染的助手回复擦掉（真浏览器实测 5 次里 2 次），
 * 而这段判断原先埋在 `App.tsx` 的 `onLoaded` / `connected` 回调里，只能靠手点验证。规则搬出来之后
 * `test/web-lost-reply.test.ts` 按**实测的事件时序**喂进去，删掉任何一条规则都会红。
 *
 * 两条纪律：
 * - 纯函数：不改入参，一律返回新数组；`URL.revokeObjectURL` 那种副作用交给调用方（拿返回的 `dropped`）。
 * - 窗口里**只增不删**：已经在屏幕上的条目不会因为「一次更早的读」或「一次重复送达」消失。
 */

/** 补拉一页的条数（服务端 `/entries` 的默认页也是 200）。只取「错过的那些」，不是整页重拉。 */
export const CATCH_UP_LIMIT = 200;

/** 断很久（手机切后台）之后错过的条目可能超过一页：往新方向翻，但封顶，别在一次重连里打爆接口。 */
export const CATCH_UP_MAX_PAGES = 5;

/** 主窗往上加载更早一页的可见消息条数，与首屏窗口（TRANSCRIPT_WINDOW_DEFAULT = 50）对齐（D281）。 */
export const EARLIER_PAGE = 50;

/** 消息区那一格状态的三个字段（`store.threads` 的子集，多带的字段不参与这里的判断）。 */
export interface TranscriptWindow {
  entries: ThreadEntry[];
  truncated: boolean;
  live: LiveStateView | null;
  /** 主窗往更早翻页的游标；`null` = 当前话题已经到头（或首屏未截断）。 */
  entriesCursor?: string | null;
  /** 当前话题起点（`pi.reset` 的 seq，`0` = 从未重置）。缺失则按窗口里的分隔线启发式判断。 */
  topicSeq?: number | null;
}

/**
 * 本地已经渲染到的最高 `seq` —— 补拉的起点。
 *
 * 乐观气泡的 `seq` 是 `Number.MAX_SAFE_INTEGER`（它要排在所有真实条目之后），拿它当水位会让补拉**永远**返回空，
 * 所以这里把它排除掉。空窗口返回 0。
 */
export function transcriptWatermark(entries: readonly ThreadEntry[]): number {
  let watermark = 0;
  for (const entry of entries) {
    const seq = entry.seq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
    if (seq >= Number.MAX_SAFE_INTEGER) continue;
    if (seq > watermark) watermark = seq;
  }
  return watermark;
}

/**
 * `/api/threads/:cid/entries` 的 cursor：与服务端 `decodeHistoryCursor` 同形（base64url 的 JSON）。
 * `order: 'ascending'` 是「从 `after` 之后往新方向读」，返回的 `prevCursor` 继续往新翻。
 */
export function catchUpCursor(after: number): string {
  const json = JSON.stringify({ after, order: 'ascending' });
  return btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 增量补拉的请求路径。第一页用本地水位，之后每页用服务端给的 `prevCursor`。 */
export function catchUpPath(conversationId: string, after: number, cursor?: string | null): string {
  const query = new URLSearchParams({ limit: String(CATCH_UP_LIMIT) });
  query.set('cursor', cursor || catchUpCursor(after));
  return `/api/threads/${encodeURIComponent(conversationId)}/entries?${query.toString()}`;
}

/** 主窗往上加载更早：停在当前话题（`withinTopic=1`），不跨 `pi.reset`。 */
export function earlierPath(conversationId: string, cursor: string): string {
  const query = new URLSearchParams({
    limit: String(EARLIER_PAGE),
    cursor,
    withinTopic: '1',
  });
  return `/api/threads/${encodeURIComponent(conversationId)}/entries?${query.toString()}`;
}

/** 折叠过程组展开时按真实序号区间 `[fromSeq, toSeq]` 懒加载明细步骤（D281）。 */
export function processRangePath(
  conversationId: string,
  fromSeq: number,
  toSeq: number,
  limit = 200,
): string {
  const query = new URLSearchParams({
    fromSeq: String(fromSeq),
    toSeq: String(toSeq),
    limit: String(limit),
  });
  return `/api/threads/${encodeURIComponent(conversationId)}/entries?${query.toString()}`;
}

/**
 * 一批条目并进窗口（SSE `entries`、连上之后的补拉、首屏加载都用它）。
 *
 * 按 id 并集（`mergeThreadEntries`）：同一个 id 不会出现两条，已经在窗口里的条目不会消失，乐观气泡被认领 /
 * 超时丢弃。**不要**用「整表替换」写这一格 —— 那就是本 bug 的形状。
 */
export function applyTranscriptEntries(
  current: TranscriptWindow,
  incoming: readonly ThreadEntry[],
  now: number,
): { window: TranscriptWindow; dropped: ThreadEntry[] } {
  if (incoming.length === 0) return { window: current, dropped: [] };
  const merged = mergeThreadEntries(current.entries, incoming, now);
  return { window: { ...current, entries: merged.entries }, dropped: merged.dropped };
}

/** 首屏 `GET /api/threads/:cid` 的返回体（只取这里用到的字段）。 */
export interface TranscriptLoad {
  conversationId: string;
  entries: readonly ThreadEntry[];
  truncated?: boolean;
  delta?: boolean;
  live: LiveStateView | null;
  entriesCursor?: string | null;
  topicSeq?: number | null;
}

/**
 * 首屏（切 Bot / 点重试）那一条加载结果落进窗口。
 *
 * 第三个参数是**这个会话的 SSE 有没有送过权威当前态**（`snapshot` 或 `live` 事件落地时就记下来）。
 * 送过 = 加载结果只是一次**更早的读**：它读的是发出请求那一刻的库，而 SSE 已经把它们之后发生的事推过来了。
 *
 * 现场（真浏览器 + 脚本化模型，实测 5 次里 2 次）：页面刚打开就发消息 → `POST` 先回、SSE 先建 →
 * 助手回复 49ms 后经 `entries` 到达、`live` 随即变 `running: false` → **140ms 之前发出的首屏加载**这才回来
 * （entries 只有 user、`live.running === true`）→ 一句话把回复擦掉、把「正在生成回复…」按回去，
 * 而库里那条回复一直都在。
 *
 * 所以：
 * - `entries` 一律**并集**，不整表替换 —— 换了就是丢；
 * - `live` 在 SSE 已经给过之后**丢掉**：`LiveStateView` 没有序号，比不了新旧，只能比来源顺序。
 *   反过来（SSE 还没说话）它必须照写 —— 那是切 Bot 之后 `live` 的唯一来源。
 */
export function applyTranscriptLoad(
  current: TranscriptWindow,
  load: TranscriptLoad,
  sseLiveConversationId: string | null,
  now: number,
): TranscriptWindow {
  const superseded = sseLiveConversationId !== null && sseLiveConversationId === load.conversationId;
  const nextLive = superseded ? current.live : load.live ?? null;

  // `?sinceSeq=` 被服务端因墓碑 / 跨 reset / 超页明确回退成权威完整窗口（`delta === false`）时，
  // 不得继续保留比新窗口更早的缓存条目或旧附件版本，只保留请求在途期间到达的更大 seq 新消息与乐观占位。
  if (load.delta === false) {
    const fallback = applyTranscriptFallbackWindow(current, load, now);
    if (fallback.stale) return current;
    return {
      ...fallback.window,
      live: nextLive,
    };
  }

  // 增量响应（`?sinceSeq=` 命中 `delta: true`）不携带 `entriesCursor` / `truncated`，保留本地缓存窗口的游标。
  const incoming: TranscriptIncomingWindow = load.delta
    ? { entries: load.entries, topicSeq: load.topicSeq }
    : load;
  const absorbed = applyTranscriptTopicWindow(current, incoming, now);
  return {
    ...absorbed.window,
    live: nextLive,
  };
}

/** `topicSeq` 归一化：只有非负整数算已知标识。`null` / 缺失 / 脏值一律当未知。 */
export function normalizeTopicSeq(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function maxTopicResetSeq(entries: readonly ThreadEntry[]): number | null {
  let max: number | null = null;
  for (const entry of entries) {
    if (entry.kind === 'pi.reset' && isRealSeq(entry.seq)) {
      if (max === null || entry.seq > max) max = entry.seq;
    }
  }
  return max;
}

/**
 * 本地点 Reset 之后要写回的 topicSeq：窗口里还没有新的 `pi.reset` 时，不要用 `null` 覆盖
 * 已经更大的标识（否则一份不带 topicSeq、也没有分隔线的旧 snapshot 会把旧消息重新并回来）。
 */
export function nextTopicSeqAfterLocalReset(
  currentTopicSeq: number | null | undefined,
  entries: readonly ThreadEntry[],
): number | null {
  const resetSeq = maxTopicResetSeq(entries);
  const current = normalizeTopicSeq(currentTopicSeq);
  if (resetSeq === null) return current;
  if (current === null || resetSeq >= current) return resetSeq;
  return current;
}


function isRealSeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isFinite(seq) && seq < Number.MAX_SAFE_INTEGER;
}

function minRealSeq(entries: readonly ThreadEntry[]): number | null {
  let min: number | null = null;
  for (const entry of entries) {
    const seq = entryMinSeq(entry);
    if (!isRealSeq(seq)) continue;
    if (min === null || seq < min) min = seq;
  }
  return min;
}

function cropToTopic(entries: readonly ThreadEntry[], topicSeq: number | null): ThreadEntry[] {
  if (topicSeq === null || topicSeq <= 0) return [...entries];
  return entries.filter((entry) => !isRealSeq(entry.seq) || entryMinSeq(entry) >= topicSeq);
}

export type TranscriptIncomingWindow = {
  entries: readonly ThreadEntry[];
  truncated?: boolean;
  entriesCursor?: string | null;
  topicSeq?: number | null;
};

/**
 * 判断一份进来的窗口相对本地是「过期的旧话题」还是「按这个话题起点落地」。
 *
 * 优先用服务端稳定标识 `topicSeq`：incoming < local 视为迟到的旧话题（整份丢弃，保住当前窗口与游标）；
 * incoming >= local 则按 incoming 的起点裁。但窗口里若已有更新的 `pi.reset`，以分隔线为准 ——
 * 增量 entries / catch-up 往往不带 topicSeq，调用方也不得把本地旧标识伪装成 incoming 的话题声明
 * （否则会走进「双方相等」分支，看不见这次 reset）。
 *
 * 双方都没有标识、窗口里也没有 `pi.reset` 的升级瞬间旧 payload：无法判断话题是否已换，保持并集
 * （不在这里做额外猜测）。
 */
export function resolveIncomingTopic(
  current: { entries: readonly ThreadEntry[]; topicSeq?: number | null },
  incoming: { entries: readonly ThreadEntry[]; topicSeq?: number | null },
): { kind: 'stale' } | { kind: 'apply'; topicSeq: number | null } {
  const localTopic = normalizeTopicSeq(current.topicSeq);
  const incomingTopic = normalizeTopicSeq(incoming.topicSeq);
  const loadedReset = maxTopicResetSeq(current.entries);
  const incomingReset = maxTopicResetSeq(incoming.entries);
  const observedReset =
    loadedReset !== null && incomingReset !== null
      ? Math.max(loadedReset, incomingReset)
      : (incomingReset ?? loadedReset);

  if (localTopic !== null && incomingTopic !== null) {
    if (incomingTopic < localTopic) return { kind: 'stale' };
    const start =
      observedReset !== null && observedReset > incomingTopic ? observedReset : incomingTopic;
    return { kind: 'apply', topicSeq: start };
  }

  const incomingReals = incoming.entries.filter((entry) => isRealSeq(entry.seq));
  if (loadedReset !== null && incomingReals.length > 0 && incomingReals.every((entry) => entry.seq < loadedReset)) {
    return { kind: 'stale' };
  }
  if (localTopic !== null && localTopic > 0) {
    const incomingMax = incomingReals.reduce((max, entry) => Math.max(max, entry.seq), 0);
    if (incomingReals.length > 0 && incomingMax < localTopic) return { kind: 'stale' };
    const start =
      incomingReset !== null && incomingReset > localTopic
        ? incomingReset
        : incomingTopic !== null && incomingTopic > localTopic
          ? incomingTopic
          : localTopic;
    return { kind: 'apply', topicSeq: start };
  }
  if (incomingReset !== null && (loadedReset === null || incomingReset > loadedReset)) {
    return { kind: 'apply', topicSeq: incomingReset };
  }
  if (incomingTopic !== null) return { kind: 'apply', topicSeq: incomingTopic };
  if (loadedReset !== null && incomingReset !== null) {
    return { kind: 'apply', topicSeq: Math.max(loadedReset, incomingReset) };
  }
  if (loadedReset !== null) return { kind: 'apply', topicSeq: loadedReset };
  return { kind: 'apply', topicSeq: null };
}

/**
 * 权威完整窗口回退（`?sinceSeq=` 超页 / 跨 reset / 墓碑 回退、SSE `snapshot (delta: false)`、
 * 或 catch-up 达到页数上限后整窗重拉）：丢弃可能制造中间断层的更早本地缓存条与旧附件版本，
 * 只保留尚未实化的乐观条以及严格晚于新窗口末尾（`> loadMax`）的在途增量条，并用新窗口重置游标与截断状态。
 */
export function applyTranscriptFallbackWindow(
  current: TranscriptWindow,
  incoming: TranscriptIncomingWindow,
  now: number,
): { window: TranscriptWindow; dropped: ThreadEntry[]; stale: boolean } {
  const decision = resolveIncomingTopic(current, incoming);
  if (decision.kind === 'stale') {
    return { window: current, dropped: [], stale: true };
  }
  const topicSeq = decision.topicSeq ?? normalizeTopicSeq(incoming.topicSeq) ?? null;
  const croppedIncoming = cropToTopic(incoming.entries, topicSeq);
  const loadMax = croppedIncoming.reduce<number | null>(
    (max, entry) => (isRealSeq(entry.seq) && (max === null || entry.seq > max) ? entry.seq : max),
    null,
  );
  const keptFromCurrent = current.entries.filter(
    (entry) =>
      !isRealSeq(entry.seq) ||
      (loadMax !== null && entry.seq > loadMax && (topicSeq === null || entry.seq >= topicSeq)),
  );
  const keptIds = new Set(keptFromCurrent.map((entry) => entry.id));
  const pruned = current.entries.filter((entry) => !keptIds.has(entry.id));
  const mergeResult =
    croppedIncoming.length === 0
      ? { entries: keptFromCurrent, dropped: [] as ThreadEntry[] }
      : mergeThreadEntries(keptFromCurrent, croppedIncoming, now);
  return {
    window: {
      entries: mergeResult.entries,
      truncated: Boolean(incoming.truncated),
      entriesCursor: incoming.entriesCursor ?? null,
      topicSeq,
      live: current.live,
    },
    dropped: [...pruned, ...mergeResult.dropped],
    stale: false,
  };
}

/**
 * 把首屏 / snapshot / 刷新窗口落到本地：同一话题内并集（W-q），换话题时裁掉上一话题。
 *
 * - 迟到的旧话题窗口：一个字段都不写，已渲染的新话题回复与已加载的更早页都保留；
 * - 话题向前推进：丢掉 `seq < 新 topicSeq` 的旧条目，再与进来的窗口并集（新话题里已经渲染的更新回复仍在）；
 * - 同一话题：并集，且若本地已经有比窗口更早的页，则保留 `entriesCursor` / `truncated`。
 */
export function applyTranscriptTopicWindow(
  current: TranscriptWindow,
  incoming: TranscriptIncomingWindow,
  now: number,
): { window: TranscriptWindow; dropped: ThreadEntry[] } {
  const decision = resolveIncomingTopic(current, incoming);
  if (decision.kind === 'stale') {
    return { window: current, dropped: [] };
  }

  const topicSeq = decision.topicSeq;
  const localTopic = normalizeTopicSeq(current.topicSeq);
  const croppedLocal = cropToTopic(current.entries, topicSeq);
  const croppedIncoming = cropToTopic(incoming.entries, topicSeq);
  const topicAdvanced = localTopic !== null && topicSeq !== null && topicSeq > localTopic;
  const topicChanged = topicAdvanced || croppedLocal.length !== current.entries.length;
  const croppedCurrent: TranscriptWindow = {
    ...current,
    entries: croppedLocal,
    ...(topicChanged ? { entriesCursor: null, truncated: Boolean(incoming.truncated) } : {}),
  };
  const absorbed =
    croppedIncoming.length === 0
      ? { window: croppedCurrent, dropped: [] as ThreadEntry[] }
      : applyTranscriptEntries(croppedCurrent, croppedIncoming, now);

  const currentMin = minRealSeq(croppedLocal);
  const incomingMin = minRealSeq(croppedIncoming);
  const nextMin = minRealSeq(absorbed.window.entries);
  const hasOlderEntries = nextMin !== null && incomingMin !== null && nextMin < incomingMin;
  const sameOrNewerIncoming =
    currentMin !== null && incomingMin !== null && incomingMin >= currentMin;
  const hasOlderLoaded =
    !topicChanged &&
    (hasOlderEntries || (Boolean(current.entriesCursor) && sameOrNewerIncoming && incoming.entriesCursor !== null));

  const oldest = minRealSeq(absorbed.window.entries);
  const windowReachedStart =
    topicSeq !== null &&
    topicSeq > 0 &&
    oldest !== null &&
    oldest <= topicSeq;

  let entriesCursor = current.entriesCursor ?? null;
  let truncated = current.truncated;
  if (topicChanged || windowReachedStart) {
    entriesCursor = windowReachedStart ? null : (incoming.entriesCursor ?? null);
    truncated = windowReachedStart ? false : Boolean(incoming.truncated);
  } else if (!hasOlderLoaded && 'entriesCursor' in incoming) {
    entriesCursor = incoming.entriesCursor ?? null;
    if (incoming.truncated !== undefined) truncated = Boolean(incoming.truncated);
  } else if (!hasOlderLoaded && incoming.truncated !== undefined) {
    truncated = Boolean(incoming.truncated);
  }

  const croppedAway = current.entries.filter((entry) => !croppedLocal.some((kept) => kept.id === entry.id));

  return {
    window: {
      ...absorbed.window,
      truncated,
      entriesCursor,
      topicSeq: topicSeq ?? normalizeTopicSeq(incoming.topicSeq) ?? normalizeTopicSeq(current.topicSeq),
    },
    dropped: [...croppedAway, ...absorbed.dropped],
  };
}

/**
 * 主窗「往上加载更早」一页落地。服务端带了与本地不一致的 `topicSeq`，或整页都在本地 `pi.reset` 之前，
 * 说明请求发出之后话题已经换了：这一页整份丢掉，不得把上一话题重新并进新窗口。
 */
export function applyEarlierTranscriptPage(
  state: { entries: ThreadEntry[]; entriesCursor: string | null; topicSeq?: number | null; truncated?: boolean },
  page: { entries?: ThreadEntry[]; nextCursor?: string | null; topicSeq?: number | null },
  options?: { requestedTopicSeq?: number | null },
  now: number = Date.now(),
): { entries: ThreadEntry[]; entriesCursor: string | null; topicSeq: number | null; truncated: boolean } {
  const localTopic = normalizeTopicSeq(state.topicSeq);
  const unchanged = {
    entries: state.entries,
    entriesCursor: state.entriesCursor,
    topicSeq: localTopic,
    truncated: Boolean(state.truncated),
  };
  if (options && 'requestedTopicSeq' in options && normalizeTopicSeq(options.requestedTopicSeq) !== localTopic) {
    return unchanged;
  }
  const pageTopic = normalizeTopicSeq(page.topicSeq);
  if (localTopic !== null && pageTopic !== null && pageTopic !== localTopic) {
    return unchanged;
  }
  const incoming = page.entries ?? [];
  const loadedReset = maxTopicResetSeq(state.entries);
  if (loadedReset !== null && incoming.length > 0 && incoming.every((entry) => !isRealSeq(entry.seq) || entry.seq < loadedReset)) {
    return { ...unchanged, entriesCursor: null, truncated: false };
  }
  const topicSeq = localTopic ?? pageTopic;
  const absorbed = applyTranscriptTopicWindow(
    {
      entries: state.entries,
      truncated: Boolean(state.truncated),
      live: null,
      entriesCursor: state.entriesCursor,
      topicSeq,
    },
    { entries: incoming, entriesCursor: page.nextCursor ?? null, topicSeq },
    now,
  );
  const atTopicStart = maxTopicResetSeq(absorbed.window.entries) !== null;
  const nextCursor = atTopicStart ? null : (page.nextCursor ?? null);
  return {
    entries: absorbed.window.entries,
    entriesCursor: nextCursor,
    topicSeq: absorbed.window.topicSeq ?? topicSeq,
    truncated: nextCursor === null ? false : true,
  };
}
