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

/** 主窗往上加载更早一页的条数，与首屏窗口（TRANSCRIPT_WINDOW_DEFAULT）对齐。 */
export const EARLIER_PAGE = 100;

/** 消息区那一格状态的三个字段（`store.threads` 的子集，多带的字段不参与这里的判断）。 */
export interface TranscriptWindow {
  entries: ThreadEntry[];
  truncated: boolean;
  live: LiveStateView | null;
  /** 主窗往更早翻页的游标；`null` = 当前话题已经到头（或首屏未截断）。 */
  entriesCursor?: string | null;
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
  live: LiveStateView | null;
  entriesCursor?: string | null;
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
  const absorbed = applyTranscriptEntries(current, load.entries, now).window;
  const superseded = sseLiveConversationId !== null && sseLiveConversationId === load.conversationId;
  const incomingIds = new Set(load.entries.map((entry) => entry.id));
  const incomingMinSeq = load.entries.reduce(
    (min, entry) => Math.min(min, entry.seq),
    Number.POSITIVE_INFINITY,
  );
  const hasOlderLoaded =
    Boolean(current.entriesCursor) ||
    current.entries.some(
      (entry) =>
        !incomingIds.has(entry.id) &&
        typeof entry.seq === 'number' &&
        Number.isFinite(entry.seq) &&
        entry.seq < Number.MAX_SAFE_INTEGER &&
        entry.seq < incomingMinSeq,
    );
  return {
    entries: absorbed.entries,
    truncated: hasOlderLoaded ? current.truncated : Boolean(load.truncated),
    live: superseded ? current.live : load.live ?? null,
    entriesCursor: hasOlderLoaded ? (current.entriesCursor ?? null) : (load.entriesCursor ?? null),
  };
}
