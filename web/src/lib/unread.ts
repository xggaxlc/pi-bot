/**
 * Sidebar unread badges, computed in the browser only.
 *
 * The server tells us one thing per bot: the newest entry ids of its DM (`GET /api/unread`). What is "read" is
 * per-window state that nobody else can know about, so it lives in `localStorage` as a watermark per bot — the
 * newest entry seq that this window has already shown. Everything below is pure (except the two storage helpers,
 * which swallow every failure) so the rules are testable without React or a DOM.
 *
 * 两条来路（R-07 / R-08，D198 / D200）：`GET /api/unread` 的**整表**，和 SSE `activity` 事件里「受影响的那几只
 * Bot」的行 —— 两者同形（`UnreadRow`），所以合并规则只有一条：**替换行 + 用本窗口水线重算**（`foldUnread()`）。
 * 推送算出来的数字因此与「刚好又拉了一次」逐字相同，不存在第二套口径。
 */

export const UNREAD_STORAGE_KEY = 'pibot:last_read_watermarks';

/** One bot's DM activity, as `/api/unread` returns it. */
export interface BotActivity {
  latestSeq: number;
  recentSeqs: number[];
}

/**
 * How many entries the badge counts at most. `dmActivities()` reads 30 entries per conversation, so a full window
 * means "30 or more"; the UI renders `30+` rather than a number it cannot know.
 */
export const UNREAD_COUNT_CAP = 30;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `localStorage` unless a test injects its own; `undefined` in a non-browser context (never throws). */
function resolveStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    // Access to `localStorage` itself throws in blocked-cookie modes.
    return undefined;
  }
}

/**
 * The stored watermarks, or an empty table. A corrupt value is never a reason to lose the whole sidebar, so bad
 * JSON / an array / a non-finite number all degrade to "no watermark" (which means "everything is unread").
 */
export function readWatermarks(storage?: Storage): Record<string, number> {
  const store = resolveStorage(storage);
  if (!store) return {};
  let raw: string | null = null;
  try {
    raw = store.getItem(UNREAD_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) return {};
  const marks: Record<string, number> = {};
  for (const [botId, value] of Object.entries(parsed)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) marks[botId] = value;
  }
  return marks;
}

/** Persist the watermarks. A full quota or a private-mode `setItem` must not break switching bots. */
export function writeWatermarks(next: Record<string, number>, storage?: Storage): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(UNREAD_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignored on purpose: the badge is an affordance, not state anything else depends on.
  }
}

/** Raise one bot's watermark to `seq` (never lowered — a stale read must not resurrect old messages) and persist. */
export function markWatermark(botId: string, seq: number, storage?: Storage): Record<string, number> {
  const marks = readWatermarks(storage);
  const previous = marks[botId];
  const next = Number.isFinite(previous) ? Math.max(previous, seq) : seq;
  marks[botId] = Number.isFinite(next) && next >= 0 ? next : 0;
  writeWatermarks(marks, storage);
  return marks;
}

/**
 * Unread count for one bot against its watermark.
 *
 * A missing watermark means "never read this bot here", so every entry in the window counts. When the newest seq is
 * past the watermark but every entry in the 30-entry window is already read (the window moved on without this
 * window seeing it, e.g. a burst of writes elsewhere), we cannot count — but there *is* something new, so return 1
 * rather than 0: "at least show a marker" is the requirement, an exact number is not.
 */
export function unreadCount(activity: BotActivity, watermark: number | undefined): number {
  const mark = typeof watermark === 'number' && Number.isFinite(watermark) ? watermark : 0;
  const count = activity.recentSeqs.filter((seq) => seq > mark).length;
  if (count > 0) return count;
  return activity.latestSeq > mark ? 1 : 0;
}

/** `GET /api/unread` 的一行，也是 `activity` 事件 `bots[]` 的一行（**同形**，两条投递路径）。 */
export interface UnreadRow extends BotActivity {
  botId: string;
  conversationId: string;
  /** 最新一条用户或未读口径回复的毫秒时间戳；无消息时省略。 */
  latestAt?: number;
  /** 服务端已存储的已读水线（`bot_read_watermarks`）；未写过时省略。 */
  readSeq?: number;
}

/** 未读表的三样东西：本地已知的行、本窗口的水线、算好的条数（store 的 `unread` 片就是它）。 */
export interface UnreadState {
  rows: Record<string, UnreadRow>;
  marks: Record<string, number>;
  byBotId: Record<string, number>;
}

export interface ReadSyncTarget {
  botId: string;
  seq: number;
}

export interface FoldUnreadInput extends UnreadState {
  incoming: readonly UnreadRow[];
  /**
   * `true`：`incoming` 是整表（`GET /api/unread`）→ 本地表换成它；
   * `false`：`incoming` 只有**受影响**的 Bot（`activity`）→ 逐行替换，其它行留着。
   */
  replaceAll: boolean;
  /** 当前打开的 Bot。 */
  activeBotId: string | null;
  /**
   * 是否允许自动将当前活跃 Bot 的水线推到最新并把条数归零（默认 `true`，保持纯函数默认语义）。
   * 页面退后台、窗口失焦、挂机闲置、切入有未读尚未看底、或用户上滑看历史时传 `false`，
   * 仅更新 `rows`、保留原有水线与未读条数，避免误吞未读或误推跨端水线。
   */
  autoMarkActiveRead?: boolean;
  /**
   * 当前活跃 Bot 在本地聊天窗口已实际加载并可确认的最大 entry seq（#467）。
   * 传入时（含 `0` 表示正文尚未加载），自动已读最多只把水线推进到 `min(latestSeq, activeLoadedSeq)`，
   * 尚未加载到本地窗口的回复保留未读，不提前清零。
   */
  activeLoadedSeq?: number;
}

/**
 * 收到一批行之后的新表：**替换行 + 重算条数**，不做别的。
 *
 * 条数仍走 `unreadCount()`（与服务端水线 / 本地缓存水线同一套口径）：
 * - 若服务端带有 `readSeq`，优先以服务端水线为真值（只在本地已有更高有效水线 `<= latestSeq` 时保留乐观值/待迁移的旧缓存）；
 * - 若服务端尚无记录（`readSeq === undefined`），保留本地已有水线；两边都没有时才把现有历史记为已读，避免新库或升级首屏满窗 `30+`。
 */
export function foldUnread({
  rows,
  marks,
  incoming,
  replaceAll,
  activeBotId,
  autoMarkActiveRead = true,
  activeLoadedSeq,
}: FoldUnreadInput): UnreadState {
  const nextRows: Record<string, UnreadRow> = replaceAll ? {} : { ...rows };
  const incomingBotIds = new Set(incoming.map((r) => r.botId));
  const nextMarks: Record<string, number> = replaceAll
    ? Object.fromEntries(
        Object.entries(marks).filter(([botId]) => incomingBotIds.has(botId) || botId === activeBotId),
      )
    : { ...marks };
  for (const row of incoming) {
    nextRows[row.botId] = row;
    if (typeof row.readSeq === 'number' && Number.isFinite(row.readSeq) && row.readSeq >= 0) {
      const serverRead = Math.trunc(row.readSeq);
      const prev = nextMarks[row.botId];
      if (typeof prev === 'number' && Number.isFinite(prev) && prev >= 0) {
        nextMarks[row.botId] =
          prev > row.latestSeq && serverRead <= row.latestSeq ? serverRead : Math.max(prev, serverRead);
      } else {
        nextMarks[row.botId] = serverRead;
      }
    } else if (!(row.botId in nextMarks)) {
      nextMarks[row.botId] = row.latestSeq;
    }
  }
  const hasLoadedBound = typeof activeLoadedSeq === 'number' && Number.isFinite(activeLoadedSeq);
  if (autoMarkActiveRead && activeBotId && nextRows[activeBotId]) {
    const prev = nextMarks[activeBotId];
    const activeLatest = nextRows[activeBotId].latestSeq;
    const targetSeq = hasLoadedBound
      ? Math.min(activeLatest, Math.max(0, Math.trunc(activeLoadedSeq!)))
      : activeLatest;
    if (!hasLoadedBound || targetSeq > 0) {
      nextMarks[activeBotId] =
        typeof prev === 'number' && Number.isFinite(prev) ? Math.max(prev, targetSeq) : targetSeq;
    }
  }
  return {
    rows: nextRows,
    marks: nextMarks,
    byBotId: countRows(nextRows, nextMarks, activeBotId, autoMarkActiveRead && !hasLoadedBound),
  };
}

/**
 * 收到 SSE `read` 事件或 `POST /api/bots/:id/read` 回执：单调推进对应 Bot 的水线并重算未读条数。
 * 忽略非法或未比当前水线更大的值（返回原引用，不触发无意义重渲染）。
 */
export function applyReadMark(
  state: UnreadState,
  botId: string,
  readSeq: number,
  activeBotId: string | null,
  autoMarkActiveRead = true,
): UnreadState {
  if (!botId || typeof readSeq !== 'number' || !Number.isFinite(readSeq) || readSeq < 0) {
    return state;
  }
  const normalized = Math.trunc(readSeq);
  const prev = state.marks[botId];
  const next = typeof prev === 'number' && Number.isFinite(prev) ? Math.max(prev, normalized) : normalized;
  if (prev === next) return state;
  const nextMarks = { ...state.marks, [botId]: next };
  return {
    rows: state.rows,
    marks: nextMarks,
    byBotId: countRows(state.rows, nextMarks, activeBotId, autoMarkActiveRead),
  };
}

/**
 * 批量将指定 Bot 的已读水线单调推进到各自的 `latestSeq`（用于侧栏「全部已读」）。
 * 没有任何变更时返回原 `state` 引用；有变更时用 `countRows` 重算 `byBotId`。
 */
export function markManyRead(
  state: UnreadState,
  botIds: readonly string[],
  activeBotId: string | null,
  autoMarkActiveRead = false,
): UnreadState {
  let nextMarks: Record<string, number> | null = null;
  for (const botId of botIds) {
    if (!botId) continue;
    const row = state.rows[botId];
    if (!row || !Number.isFinite(row.latestSeq) || row.latestSeq <= 0) continue;
    const target = Math.trunc(row.latestSeq);
    const prev = state.marks[botId];
    const current = nextMarks ? nextMarks[botId] : prev;
    const next = typeof current === 'number' && Number.isFinite(current) ? Math.max(current, target) : target;
    if (next === current) continue;
    if (!nextMarks) nextMarks = { ...state.marks };
    nextMarks[botId] = next;
  }
  if (!nextMarks) return state;
  return {
    rows: state.rows,
    marks: nextMarks,
    byBotId: countRows(state.rows, nextMarks, activeBotId, autoMarkActiveRead),
  };
}

/**
 * 找出本地水线领先于服务端已确认水线（`serverMarks`）的 Bot，供客户端幂等补推 `POST /api/bots/:id/read`。
 */
export function pendingReadSyncs(
  marks: Record<string, number>,
  serverMarks: Record<string, number>,
  rows: Record<string, UnreadRow>,
  validBotIds?: Iterable<string>,
): ReadSyncTarget[] {
  const validSet = validBotIds ? (validBotIds instanceof Set ? validBotIds : new Set(validBotIds)) : null;
  const pending: ReadSyncTarget[] = [];
  for (const [botId, seq] of Object.entries(marks)) {
    if (validSet && !validSet.has(botId)) continue;
    if (!(botId in rows)) continue;
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) continue;
    const normalized = Math.trunc(seq);
    const confirmed = serverMarks[botId];
    if (typeof confirmed === 'number' && Number.isFinite(confirmed) && confirmed >= normalized) continue;
    pending.push({ botId, seq: normalized });
  }
  return pending;
}

/**
 * 丢掉已经不存在的 Bot 的行与水线（别的窗口删了 Bot）：残留的行会让侧栏徽标与标题栏总数挂着幽灵数字。
 *
 * 水线也一起丢：同一个 id 重建的 Bot 会话是空的、seq 从 1 重来，留着旧水线（比新 seq 大）会让它永远不亮。
 * 没有可丢的就返回同一个对象（订阅者一次也不被通知）。
 */
export function pruneUnread(
  state: UnreadState,
  keepBotIds: readonly string[],
  activeBotId: string | null,
  autoMarkActiveRead = true,
): UnreadState {
  const keep = new Set(keepBotIds);
  const rows = Object.fromEntries(Object.entries(state.rows).filter(([botId]) => keep.has(botId)));
  const marks = Object.fromEntries(Object.entries(state.marks).filter(([botId]) => keep.has(botId)));
  const before = Object.keys(state.rows).length + Object.keys(state.marks).length;
  const after = Object.keys(rows).length + Object.keys(marks).length;
  if (before === after) return state;
  return { rows, marks, byBotId: countRows(rows, marks, activeBotId, autoMarkActiveRead) };
}

/**
 * 标题栏那个数字：所有已知 Bot 的条数之和（负数与脏数据按 0，与侧栏同口径）。
 * 传入 `excludeBotId` 时排除当前正在查看的 Bot，保证「其他智能体还有 N 条未读」只数别的 Bot。
 */
export function totalUnread(byBotId: Record<string, number>, excludeBotId?: string | null): number {
  let total = 0;
  for (const [botId, count] of Object.entries(byBotId)) {
    if (excludeBotId && botId === excludeBotId) continue;
    total += Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  }
  return total;
}

/** 行 + 水线 → 每只 Bot 的条数（`foldUnread` / `pruneUnread` 共用；口径只在 `unreadCount()` 里）。 */
function countRows(
  rows: Record<string, UnreadRow>,
  marks: Record<string, number>,
  activeBotId: string | null,
  autoMarkActiveRead = true,
): Record<string, number> {
  const byBotId: Record<string, number> = {};
  for (const [botId, row] of Object.entries(rows)) {
    byBotId[botId] = autoMarkActiveRead && botId === activeBotId ? 0 : unreadCount(row, marks[botId]);
  }
  return byBotId;
}