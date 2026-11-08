/**
 * Sidebar unread badges, computed in the browser only.
 *
 * The server tells us one thing per bot: the newest entry ids of its DM (`GET /api/unread`). What is "read" is
 * per-window state that nobody else can know about, so it lives in `localStorage` as a watermark per bot — the
 * newest entry seq that this window has already shown. Everything below is pure (except the two storage helpers,
 * which swallow every failure) so the rules are testable without React or a DOM.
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
