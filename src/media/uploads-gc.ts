import fs from 'node:fs';
import path from 'node:path';
import { botUploadsDir } from '../config.js';
import { resolveSettings } from '../domain/settings.js';
import { moveUploadsToTrash } from '../domain/uploads-trash.js';
import type { MoveUploadsToTrashResult, TrashedUploadOrigin, UploadForTrash } from '../domain/uploads-trash.js';
import { createLogger } from '../log.js';

const log = createLogger('uploads-gc');

/**
 * Lifecycle of the files under `bots/<id>/uploads/` (D115/D116), the store `send_file` and the user's own
 * attachments both write into.
 *
 * Two things live here, and they are the same story from two ends:
 *
 * - **the sweep** (`UploadsGc`): retention + quota. It only ever *moves* files out of `uploads/` into the trash
 *   (`domain/uploads-trash.ts`, D180) — since P-e it never unlinks an original path. The trash keeps them 7 days,
 *   and the daily round purges what is older. The transcript is never touched — history is immutable (pi-durable
 *   appends, it does not edit), so "this attachment expired" is expressed by the file being gone from `uploads/`
 *   and decided at read time (`isStoredUploadPresent`).
 * - **the presence check** (`isStoredUploadPresent`): what `live-view` asks per rendered attachment. One
 *   `readdir` per bot per `INDEX_TTL_MS`, plus a `stat` on a miss (a file written after the listing was built),
 *   instead of one `stat` per attachment per message. Explicit invalidation on delete/GC keeps it honest.
 *
 * Nothing here touches `memory/`, `skills/`, a workspace or the data dir outside `bots/<id>/uploads/`.
 */

/** One regular file found under a bot's uploads directory (or one leftover inside its `.staging/`). */
export interface UploadEntry {
  botId: string;
  /** Stored name (`<32 hex><ext>`, i.e. the last URL segment — or the staged `<storedName>.part` for a leftover). */
  storedName: string;
  /** Absolute path. Never logged. */
  path: string;
  bytes: number;
  /** Last modification time; uploads are written once and never rewritten, so this is "when it arrived". */
  mtimeMs: number;
}

/**
 * The `/api/bots/:id/uploads/:name` URL a stored file is served under, split back into its two halves.
 * Anything else returns `undefined`: a foreign URL (external link, another route) is not ours to hide.
 */
export function parseUploadUrl(url: unknown): { botId: string; storedName: string } | undefined {
  if (typeof url !== 'string') return undefined;
  const match = /^\/api\/bots\/([^/]+)\/uploads\/([^/?#]+)$/.exec(url.trim());
  if (!match) return undefined;
  let botId: string;
  let storedName: string;
  try {
    botId = decodeURIComponent(match[1] as string);
    storedName = decodeURIComponent(match[2] as string);
  } catch {
    return undefined;
  }
  if (!botId || !storedName) return undefined;
  if (storedName === '.' || storedName === '..' || storedName !== path.basename(storedName)) return undefined;
  if (botId === '.' || botId === '..' || botId.includes('/') || botId.includes('\\')) return undefined;
  return { botId, storedName };
}

// --------------------------------------------------------------------- staging & in-flight guards

/**
 * Unfinished outbound deliveries stream into `<uploadsDir>/.staging/<storedName>.part` first and are atomically
 * renamed to `<uploadsDir>/<storedName>` only after every chunk is validated and flushed to disk (#466).
 *
 * **Isolation is by namespace, not by name shape** (#486). A staging file must never be served as a finished
 * attachment, never count as present in `isStoredUploadPresent`, and never enter `listBotUploads` / `UploadsGc`
 * quota or retention candidates while the transfer is still running — a separate directory gives all three for
 * free, because `resolveUpload` refuses any name carrying a path separator.
 *
 * #481/#484 instead *recognised* the staging name (`<32 hex>[.<ext>].part`, the shape `randomStoredName` produces).
 * That test can never be complete: inbound uploads keep the user's own file name (`uniqueName`), so a user may send
 * a file that legitimately *is* `<32 hex>.part` — it would 404 on download, be missing from
 * `isStoredUploadPresent`, and the sweep would eventually move it to the trash as a "stale leftover". A directory
 * cannot be mistaken for a file name, so no such file can be misjudged again.
 *
 * The `.part` suffix stays on staged names only because it makes a stray file self-describing while debugging; it
 * carries no meaning any more — the directory does.
 */
export const STAGING_UPLOAD_SUFFIX = '.part';

/** The one subdirectory of `uploads/` that holds unfinished deliveries. Never a published attachment. */
export const STAGING_DIRNAME = '.staging';

/** A staging file older than this is a crash/orphan leftover: abandoned uploads expire after 2 hours. */
export const STAGING_UPLOAD_STALE_MS = 2 * 60 * 60 * 1000;
/** Periodic sweep cadence for `.staging/` orphans so abandoned staged files do not sit until tomorrow's GC. */
export const STAGING_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

/** `<uploadsDir>/.staging` — the only place a half-written delivery may sit. */
export function stagingDirOf(uploadsDir: string): string {
  return path.join(uploadsDir, STAGING_DIRNAME);
}

/**
 * Is this name reserved for the staging namespace itself (`resolveUpload` must refuse it)?
 *
 * Belt and braces: the staging entry is a *directory*, so `entry.isFile()` already filters it out everywhere, and
 * no inbound upload can be named exactly `.staging` (`uniqueName` always appends an extension). Reserving the name
 * keeps a hand-placed file from ever standing in for the directory.
 */
export function isReservedUploadName(name: string): boolean {
  return name === STAGING_DIRNAME;
}

const inFlightUploadPaths = new Set<string>();

/**
 * Hold a newly-published upload path off the GC candidate list across the window between atomic `rename`
 * (`<uploadsDir>/.staging/<storedName>.part` → `<uploadsDir>/<storedName>`) and
 * `conversation.submit(botFileSubmission(...))` settling (#466).
 */
export function markUploadInFlight(filePath: string): () => void {
  const normalized = path.resolve(filePath);
  inFlightUploadPaths.add(normalized);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightUploadPaths.delete(normalized);
  };
}

export function isUploadInFlight(filePath: string): boolean {
  return inFlightUploadPaths.has(path.resolve(filePath));
}

// --------------------------------------------------------------------- presence index

/** How long a bot's uploads listing is trusted before it is read again. */
export const INDEX_TTL_MS = 30_000;
/** Bots are few; this only guards against an unbounded map if ids ever churn. */
const INDEX_CACHE_MAX = 64;

interface CachedIndex {
  names: Set<string>;
  at: number;
}

const indexCache = new Map<string, CachedIndex>();

function uploadsDirOf(botId: string, dirOf?: (botId: string) => string): string {
  return dirOf ? dirOf(botId) : botUploadsDir(botId);
}

/** `readdir` of one bot's uploads dir; an absent directory is an empty one, not an error. */
function readUploadsNames(dir: string): Set<string> {
  const names = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    // Only regular files: symlinks are not servable, and `.staging/` (a directory — in-progress copies live in
    // there) is not a published attachment, so the download route sees neither.
    if (entry.isFile() && !isReservedUploadName(entry.name)) names.add(entry.name);
  }
  return names;
}

function cachedIndex(botId: string, now: number, dirOf?: (botId: string) => string): CachedIndex {
  const hit = indexCache.get(botId);
  if (hit && now - hit.at < INDEX_TTL_MS) return hit;
  const fresh: CachedIndex = { names: readUploadsNames(uploadsDirOf(botId, dirOf)), at: now };
  if (indexCache.size >= INDEX_CACHE_MAX && !indexCache.has(botId)) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  indexCache.set(botId, fresh);
  return fresh;
}

/**
 * Is this stored file still on disk?
 *
 * Cache hit answers without touching the filesystem; a miss falls back to one `stat`, so a file copied after
 * the listing was built (every `send_file`, every upload) is never hidden by a stale index. Negative answers
 * therefore cost a `stat` — acceptable, because they are the rare case (deleted / expired files only).
 */
export function isStoredUploadPresent(
  botId: string,
  storedName: string,
  options?: { now?: number; dirOf?: (botId: string) => string },
): boolean {
  if (isReservedUploadName(storedName)) return false;
  const now = options?.now ?? Date.now();
  const index = cachedIndex(botId, now, options?.dirOf);
  if (index.names.has(storedName)) return true;
  let present = false;
  try {
    present = fs.statSync(path.join(uploadsDirOf(botId, options?.dirOf), storedName)).isFile();
  } catch {
    present = false;
  }
  if (present) index.names.add(storedName);
  return present;
}

/** Is the attachment (as the transcript records it) still backed by a file? Unknown URLs stay visible. */
export function isAttachmentPresent(attachment: { url?: unknown }): boolean {
  const parsed = parseUploadUrl(attachment?.url);
  // 未知 URL 默认照旧可见（`blob:` 与老的相对路径不该被一条都不剩地隐藏），但**可执行的 scheme** 例外：
  // `javascript:` / `data:` / `vbscript:` 进了渲染层就是一个可点 / 可执行的链接（B1 的兜底闸门）。
  if (!parsed) return !hasExecutableUrlScheme(attachment?.url);
  return isStoredUploadPresent(parsed.botId, parsed.storedName);
}

/** 会把 `href` 变成可执行 / 可外跳的 scheme。归一后比：大小写与内嵌控制字符都能绕过直接比较。 */
const EXECUTABLE_URL_SCHEMES = ['javascript', 'data', 'vbscript', 'file'];

/** `url` 是不是可执行 / 不可信 scheme（见 {@link EXECUTABLE_URL_SCHEMES}）。非字符串一律 `false`。 */
export function hasExecutableUrlScheme(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  // 去掉所有 C0 空白（含 `\t` / `\n` / `\r`）：`java\tscript:` 在部分引擎里仍然被当成 `javascript:`。
  // oxlint-disable-next-line eslint/no-control-regex -- 要剥掉的正是 C0 控制字符
  const normalized = url.replace(/[\u0000-\u0020]/g, '').toLowerCase();
  const colon = normalized.indexOf(':');
  if (colon <= 0) return false;
  return EXECUTABLE_URL_SCHEMES.includes(normalized.slice(0, colon));
}

/** Drop the attachments whose file is gone. Returns `undefined` when nothing is left. */
export function visibleAttachments<T extends { url?: unknown }>(items: readonly T[] | undefined): T[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const kept = items.filter((item) => isAttachmentPresent(item));
  return kept.length > 0 ? kept : undefined;
}

/** Forget a cached listing: after a delete, after a GC sweep, and whenever a name's fate is known. */
export function invalidateUploadsIndex(botId?: string): void {
  if (botId === undefined) indexCache.clear();
  else indexCache.delete(botId);
}

// --------------------------------------------------------------------- planning

export interface CleanupOptions {
  nowMs: number;
  /** Files older than this are removed regardless of the quota. */
  retentionMs: number;
  /** Ceiling for the **total** size of every bot's uploads dir. */
  quotaBytes: number;
}

export interface CleanupPlan {
  /** Oldest first: what the sweep moves out of `uploads/` (into the trash since D180). */
  remove: UploadEntry[];
  freedBytes: number;
  /** How many of them expired by age. */
  byAge: number;
  /** How many extra ones the quota forced out (always the oldest of what is left). */
  byQuota: number;
  /** Total size before the sweep. */
  totalBytes: number;
  /** Total size the plan leaves behind. */
  keptBytes: number;
}

/**
 * Decide what to delete. Two independent rules, in this order (D116):
 *
 * 1. anything older than `retentionMs` goes — that is the promise the setting makes;
 * 2. if the survivors still exceed `quotaBytes`, the **oldest** survivors go until the total fits, so a burst
 *    of uploads evicts what nobody is looking at any more instead of refusing new files.
 *
 * Pure: no filesystem, no clock. The caller does the unlinking, which is what makes this testable.
 */
export function planUploadsCleanup(files: readonly UploadEntry[], options: CleanupOptions): CleanupPlan {
  const totalBytes = files.reduce((sum, file) => sum + Math.max(0, file.bytes), 0);
  const expired = files.filter((file) => options.nowMs - file.mtimeMs > options.retentionMs);
  const expiredSet = new Set(expired);
  const survivors = files.filter((file) => !expiredSet.has(file));

  const keptBytesAfterAge = survivors.reduce((sum, file) => sum + Math.max(0, file.bytes), 0);
  const byQuota: UploadEntry[] = [];
  if (options.quotaBytes > 0 && keptBytesAfterAge > options.quotaBytes) {
    let remaining = keptBytesAfterAge;
    // Oldest first: a stable sort on `mtimeMs`, ties broken by name so the plan is deterministic.
    const oldestFirst = [...survivors].sort(
      (a, b) => a.mtimeMs - b.mtimeMs || a.storedName.localeCompare(b.storedName),
    );
    for (const file of oldestFirst) {
      if (remaining <= options.quotaBytes) break;
      byQuota.push(file);
      remaining -= Math.max(0, file.bytes);
    }
  }

  const remove = [...expired, ...byQuota].sort((a, b) => a.mtimeMs - b.mtimeMs || a.storedName.localeCompare(b.storedName));
  const freedBytes = remove.reduce((sum, file) => sum + Math.max(0, file.bytes), 0);
  return {
    remove,
    freedBytes,
    byAge: expired.length,
    byQuota: byQuota.length,
    totalBytes,
    keptBytes: totalBytes - freedBytes,
  };
}

// --------------------------------------------------------------------- disk scan

/**
 * Every finished regular file under one bot's uploads dir. The `.staging/` subdirectory (in-progress copies, #486) and
 * in-flight commits are excluded (#466).
 */
export function listBotUploads(
  botId: string,
  options?: { dirOf?: (botId: string) => string; olderThanMs?: number; now?: number },
): UploadEntry[] {
  const dir = uploadsDirOf(botId, options?.dirOf);
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: UploadEntry[] = [];
  for (const entry of names) {
    // `entry.isDirectory()` is what drops `.staging/`; a reserved name would be a file standing in for it.
    if (!entry.isFile() || isReservedUploadName(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (isUploadInFlight(file)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    out.push({ botId, storedName: entry.name, path: file, bytes: stat.size, mtimeMs: stat.mtimeMs });
  }
  return out;
}

/** Uploads of every given bot, for a quota decision that spans all of them. */
export function listAllUploads(botIds: readonly string[], dirOf?: (botId: string) => string): UploadEntry[] {
  return botIds.flatMap((botId) => listBotUploads(botId, { dirOf }));
}

/**
 * Staging files nobody is writing any more — **inside `.staging/` only** (#486).
 *
 * A staged copy normally lives for the length of one delivery — but a killed process (a restart mid-delivery)
 * leaves the half-written file behind, and `listBotUploads` never looks into `.staging/` **by design**, so it would
 * sit there forever: invisible, uncounted, never swept. Age is the only signal there is — a copy in progress has a
 * fresh mtime, a leftover from a crash a day ago does not.
 *
 * Published attachments are deliberately out of reach here: no file at the top of `uploads/` is judged by its name
 * any more (a user's own `<32 hex>.part` is an ordinary attachment, #486).
 */
export function listStaleStagingUploads(
  botIds: readonly string[],
  options: { dirOf?: (botId: string) => string; now?: number; staleMs?: number } = {},
): UploadEntry[] {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? STAGING_UPLOAD_STALE_MS;
  const out: UploadEntry[] = [];
  for (const botId of botIds) {
    const dir = stagingDirOf(uploadsDirOf(botId, options.dirOf));
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || now - stat.mtimeMs <= staleMs) continue;
      out.push({ botId, storedName: entry.name, path: file, bytes: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return out;
}

export interface UploadsUsage {
  bots: Array<{ botId: string; files: number; bytes: number }>;
  totalFiles: number;
  totalBytes: number;
}

/** Read-only size report for the settings screen. */
export function uploadsUsage(botIds: readonly string[], dirOf?: (botId: string) => string): UploadsUsage {
  const bots = botIds.map((botId) => {
    const files = listBotUploads(botId, { dirOf });
    return { botId, files: files.length, bytes: files.reduce((sum, file) => sum + Math.max(0, file.bytes), 0) };
  });
  return {
    bots,
    totalFiles: bots.reduce((sum, bot) => sum + bot.files, 0),
    totalBytes: bots.reduce((sum, bot) => sum + bot.bytes, 0),
  };
}

// --------------------------------------------------------------------- the sweep

/** First run this long after start: late enough not to compete with the boot, early enough to matter. */
export const GC_FIRST_DELAY_MS = 2 * 60 * 1000;
export const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface UploadsGcPolicy {
  retentionDays: number;
  quotaMb: number;
}

/** The settings, read at each run so a change takes effect without a restart. */
export function uploadsGcPolicy(): UploadsGcPolicy {
  const values = resolveSettings().values;
  const days = Number(values['uploads.retentionDays']);
  const quota = Number(values['uploads.quotaMb']);
  return {
    retentionDays: Number.isFinite(days) && days > 0 ? days : 30,
    quotaMb: Number.isFinite(quota) && quota > 0 ? quota : 10240,
  };
}

export interface UploadsGcResult {
  ok: boolean;
  /** Files that left `uploads/`. Since D180 they went to `<data>/trash/uploads/`, not to `unlink`. */
  removed: number;
  freedBytes: number;
  failed: number;
  byAge: number;
  byQuota: number;
  /** How many of `removed` were stale `.staging/` leftovers rather than finished uploads. */
  stagingRemoved: number;
  /** `quotaMb` at the time of the run, echoed for the log line. */
  quotaMb: number;
  retentionDays: number;
  error?: string;
}

export interface UploadsGcDeps {
  /** Bot ids to sweep, read at each run (bots come and go). */
  botIds: () => string[];
  /** Settings; overridable so a test does not have to write `settings.yaml`. */
  policy?: () => UploadsGcPolicy;
  dirOf?: (botId: string) => string;
  now?: () => number;
  /** Data dir the trash lives under; defaults to `PATHS.data` (see `moveUploadsToTrash`). */
  dataDir?: string;
  /** Test seam for the move step; defaults to `moveUploadsToTrash`. Each file carries its `origin` (see #490). */
  trash?: (files: readonly UploadForTrash[], now: number) => MoveUploadsToTrashResult;
}

/**
 * Retention + quota sweep over `bots/<id>/uploads/`.
 *
 * Scheduling is a chained `setTimeout` (not `setInterval`): a run that takes minutes must not queue the next
 * one behind it, and the handle is `unref()`ed so a pending sweep never keeps the process alive. `runOnce()`
 * never throws — housekeeping that can take the service down is worse than housekeeping that is late.
 */
export class UploadsGc {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stagingTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;

  constructor(private readonly deps: UploadsGcDeps) {}

  start(firstDelayMs = GC_FIRST_DELAY_MS, intervalMs = GC_INTERVAL_MS, stagingIntervalMs = STAGING_SWEEP_INTERVAL_MS): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.arm(firstDelayMs, intervalMs);
    this.armStaging(stagingIntervalMs, stagingIntervalMs);
  }

  stop(): void {
    this.running = false;
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stagingTimer) {
      clearTimeout(this.stagingTimer);
      this.stagingTimer = null;
    }
  }

  private arm(delayMs: number, intervalMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runOnce();
      if (this.stopped) return;
      this.arm(intervalMs, intervalMs);
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  private armStaging(delayMs: number, intervalMs: number): void {
    if (!this.running) return;
    if (this.stagingTimer) clearTimeout(this.stagingTimer);
    this.stagingTimer = setTimeout(() => {
      this.stagingTimer = null;
      this.sweepStaleStagingOnce();
      if (this.stopped) return;
      this.armStaging(intervalMs, intervalMs);
    }, Math.max(0, delayMs));
    this.stagingTimer.unref?.();
  }

  /** Periodic `.staging/` orphan sweep (runs more frequently than the 24h full GC). Never throws. */
  sweepStaleStagingOnce(): number {
    const at = this.deps.now ? this.deps.now() : Date.now();
    let staleStaging: UploadEntry[] = [];
    try {
      staleStaging = listStaleStagingUploads(this.deps.botIds(), { dirOf: this.deps.dirOf, now: at });
    } catch (error) {
      log.warn('uploads gc: periodic stale staging listing failed', error);
      return 0;
    }
    if (staleStaging.length === 0) return 0;
    const dummy: UploadsGcResult = {
      ok: true,
      removed: 0,
      freedBytes: 0,
      failed: 0,
      byAge: 0,
      byQuota: 0,
      stagingRemoved: 0,
      quotaMb: 0,
      retentionDays: 0,
    };
    const moved = this.trashBatch(staleStaging, at, dummy, 'staging');
    if (moved > 0) {
      invalidateUploadsIndex();
      log.info(`uploads gc: swept ${moved} stale .staging/ leftover(s) to trash (${dummy.freedBytes} bytes)`);
    }
    return moved;
  }

  /**
   * Move one batch out of `uploads/` into the trash, folding the outcome into `result`, and return how many files
   * actually moved.
   *
   * **Never `unlink`** (D180): the file is renamed into `<data>/trash/uploads/<stamp>/<bot>/` and only the trash
   * purge deletes it, 7 days later. A move that fails leaves the file where it was (the safe side).
   *
   * `origin` travels with every file (`#490`): a stale `.staging/` leftover lands in the trash's own `.staging/`
   * layer, so a restore can tell it apart from a published attachment without looking at its name.
   */
  private trashBatch(
    files: readonly UploadEntry[],
    at: number,
    result: UploadsGcResult,
    origin: TrashedUploadOrigin,
  ): number {
    if (files.length === 0) return 0;
    const batch: UploadForTrash[] = files.map((file) => ({ ...file, origin }));
    const move = this.deps.trash?.(batch, at) ?? moveUploadsToTrash(batch, { dataDir: this.deps.dataDir, now: at });
    for (const entry of move.moved) {
      result.removed += 1;
      result.freedBytes += Math.max(0, entry.bytes);
    }
    // ENOENT (someone else removed it — a delete endpoint, a repeated sweep) is not a failure; anything else is.
    for (const entry of move.failed) {
      result.failed += 1;
      log.warn(`uploads gc: moving ${entry.storedName} of bot ${entry.botId} to the trash failed (${entry.error})`);
    }
    return move.moved.length;
  }

  /** One sweep. Returns what it did; never throws, and never lets a failure stop the timer chain. */
  runOnce(): UploadsGcResult {
    const policy = (this.deps.policy ?? uploadsGcPolicy)();
    const result: UploadsGcResult = {
      ok: true,
      removed: 0,
      freedBytes: 0,
      failed: 0,
      byAge: 0,
      byQuota: 0,
      stagingRemoved: 0,
      quotaMb: policy.quotaMb,
      retentionDays: policy.retentionDays,
    };
    let plan: CleanupPlan;
    try {
      const now = this.deps.now ? this.deps.now() : Date.now();
      const files = listAllUploads(this.deps.botIds(), this.deps.dirOf);
      plan = planUploadsCleanup(files, {
        nowMs: now,
        retentionMs: policy.retentionDays * 24 * 60 * 60 * 1000,
        quotaBytes: policy.quotaMb * 1024 * 1024,
      });
    } catch (error) {
      // Reading a directory may fail (permissions, a removed data dir). Report it, keep the service up.
      result.ok = false;
      result.error = error instanceof Error ? error.message : String(error);
      log.warn('uploads gc: planning the sweep failed; nothing removed', error);
      return result;
    }

    result.byAge = plan.byAge;
    result.byQuota = plan.byQuota;
    const at = this.deps.now ? this.deps.now() : Date.now();
    this.trashBatch(plan.remove, at, result, 'published');
    // Crash leftovers are not part of the plan (`listBotUploads` never looks inside `.staging/`), so they are reaped
    // separately — same route out (the trash), but they keep their origin and come back out as nothing: a fragment was
    // never published, so the restore endpoint refuses it (#490). A fresh mtime means a copy is still running.
    let staleStaging: UploadEntry[] = [];
    try {
      staleStaging = listStaleStagingUploads(this.deps.botIds(), { dirOf: this.deps.dirOf, now: at });
    } catch (error) {
      // Same rule as planning: a directory we cannot read must not take the sweep down.
      result.ok = false;
      result.error = error instanceof Error ? error.message : String(error);
      log.warn('uploads gc: listing stale staging files failed', error);
    }
    result.stagingRemoved = this.trashBatch(staleStaging, at, result, 'staging');
    // The listing changed under the presence index; every bot that lost a file must be re-read.
    invalidateUploadsIndex();

    if (result.removed > 0) {
      log.info(
        `uploads gc: moved ${result.removed} file(s) to the trash (${result.freedBytes} bytes) — ` +
          `${result.byAge} past ${policy.retentionDays} day(s), ${result.byQuota} over the ${policy.quotaMb} MB quota; ` +
          `${plan.keptBytes} bytes kept` +
          (result.stagingRemoved > 0 ? `; ${result.stagingRemoved} stale .staging/ leftover(s) moved to the trash as fragments` : ''),
      );
    } else {
      log.info(
        `uploads gc: nothing to remove (${plan.totalBytes} bytes, ${policy.retentionDays} day retention, ` +
          `${policy.quotaMb} MB quota)`,
      );
    }
    if (result.failed > 0) {
      result.ok = false;
      result.error = `${result.failed} file(s) could not be moved to the trash`;
      log.warn(`uploads gc: ${result.failed} file(s) could not be moved to the trash`);
    }
    return result;
  }
}
