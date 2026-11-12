import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { fsStamp } from '../util/files.js';
import { TRASH_DIRNAME, TRASH_RETENTION_DAYS, isSafeBotId } from './trash.js';

const log = createLogger('uploads-trash');

/**
 * 上传文件的回收站（P-e 后半，D180）。
 *
 * 规格 [10-spec-phase3.md](../../docs/archive/refactor/10-spec-phase3.md) §4 的 uploads 那一行：**先移到
 * `<data>/trash/uploads/<日期>/`，7 天后才 unlink**。到了这里，「自动清理」不再是不可逆的：文件离开
 * `bots/<id>/uploads/` 之后还活 7 天，期间能列、能移回。
 *
 * 三条写歪了就会出事：
 *
 * 1. **只搬不拷**。`rename` 在同一个文件系统里是原子的（不产生「半份文件」），而且绝不失败一半——磁盘满的
 *    时候复制会崩在中间，留下两份都不完整的文件。这与 Bot 目录回收站（`domain/trash.ts`）同一条口径：
 *    没有 copy-then-delete 的兜底。
 * 2. **目录名就是元数据**（`<日期>/<botId>/<storedName>`）：恢复 / 计数 / 过保留期都靠路径解析，不写索引文件。
 *    索引会与磁盘不一致，目录名不会。时间从**目录名**读，不看 mtime（一次 `cp -a` / tar 往返就改写 mtime）。
 * 3. **物理删之前可以先备份**（{@link PruneUploadsTrashOptions.backup}）。契约与 P-e 前半
 *    （`retention-trash.ts` 的 `pruneWorkItemTrash`）逐字一致：备份抛错 = 这一轮一条都不删，文件留在回收站里
 *    等下一轮。**日常只进回收站，不每天备份**（规格 §4：不每天 VACUUM）。
 */
export const UPLOADS_TRASH_DIRNAME = 'uploads';

/** 进了回收站之后留多久才物理删。与 Bot 目录回收站同一个数（规格 §4 的 7 天）。 */
export const UPLOADS_TRASH_RETENTION_DAYS = TRASH_RETENTION_DAYS;

/** `<日期>` 目录名：`fsStamp` 的形状，外加 `-<n>` 后缀（同一毫秒里搬两批时用）。 */
const BUCKET_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?$/;

export interface UploadsTrashOptions {
  /** 数据目录；默认 `PATHS.data`。测试传临时目录。 */
  dataDir?: string;
}

function dataDirOf(options: UploadsTrashOptions = {}): string {
  return options.dataDir ?? PATHS.data;
}

/** `<data>/trash/uploads`。 */
export function uploadsTrashRoot(options: UploadsTrashOptions = {}): string {
  return path.join(dataDirOf(options), TRASH_DIRNAME, UPLOADS_TRASH_DIRNAME);
}

/** `bots/` 与 `trash/` 在同一个数据目录下（`botUploadsDir` 钉死在 `PATHS`，测试需要临时目录）。 */
function botUploadsDirUnder(dataDir: string, botId: string): string {
  return path.join(dataDir, 'bots', botId, 'uploads');
}

/** 一个文件名能不能当一个路径段：`<32 hex><ext>` 是应用写的形状，其余一律不认。 */
function isSafeStoredName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  return path.basename(name) === name;
}

/** `<日期>` 目录名 → 进回收站的时间。解析不了返回 `undefined`（不是我们的目录，跳过不删）。 */
export function parseUploadsTrashBucket(name: string): { bucket: string; trashedAt: number } | undefined {
  const match = BUCKET_RE.exec(name);
  if (!match) return undefined;
  const stamp = match[1] as string;
  const at = Date.parse(stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
  if (!Number.isFinite(at)) return undefined;
  return { bucket: name, trashedAt: at };
}

/** 回收站里的一个上传文件。`path` 是绝对路径：永不写日志、不出接口。 */
export interface TrashedUpload {
  /** `trash/uploads/` 下的一级目录名；一次搬运一个（也可能被 `-<n>` 后缀区分）。 */
  bucket: string;
  botId: string;
  storedName: string;
  bytes: number;
  /** 进回收站的时间，来自目录名。 */
  trashedAt: number;
  path: string;
}

export interface MoveUploadsToTrashResult {
  moved: TrashedUpload[];
  /** 搬的一瞬间源文件已经不在了（并发删除 / 上一轮搬过）：跳过，不报错。 */
  missing: string[];
  failed: Array<{ botId: string; storedName: string; error: string }>;
}

export interface MoveUploadsToTrashOptions extends UploadsTrashOptions {
  now?: number;
}

/**
 * 把已经不该留在 `uploads/` 里的文件搬进回收站：`trash/uploads/<日期>/<botId>/<storedName>`。
 *
 * 一个文件一次 `rename`。失败（跨设备、权限、目标被占）只记进 `failed`，**不会**退化成「复制再删」：
 * 复制失败会留下两份都不完整的文件，而且调用方分不清哪一份是真的。
 */
export function moveUploadsToTrash(
  files: ReadonlyArray<{ botId: string; storedName: string; path: string; bytes: number }>,
  options: MoveUploadsToTrashOptions = {},
): MoveUploadsToTrashResult {
  const result: MoveUploadsToTrashResult = { moved: [], missing: [], failed: [] };
  if (files.length === 0) return result;
  const now = options.now ?? Date.now();
  const root = uploadsTrashRoot(options);
  let bucket: string;
  try {
    bucket = reserveBucket(root, fsStamp(now));
  } catch (error) {
    for (const file of files) {
      result.failed.push({
        botId: file.botId,
        storedName: file.storedName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return result;
  }
  for (const file of files) {
    if (!isSafeBotId(file.botId) || !isSafeStoredName(file.storedName)) {
      // 路径段不合法 = 我们不认识的来源；宁可不搬（文件还在原处），也不往回收站里写怪路径。
      result.failed.push({ botId: file.botId, storedName: file.storedName, error: '路径段不合法' });
      continue;
    }
    const target = path.join(root, bucket, file.botId, file.storedName);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(file.path, target);
      result.moved.push({
        bucket,
        botId: file.botId,
        storedName: file.storedName,
        bytes: Math.max(0, file.bytes),
        trashedAt: now,
        path: target,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        result.missing.push(file.storedName);
        continue;
      }
      result.failed.push({
        botId: file.botId,
        storedName: file.storedName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (result.moved.length > 0) {
    log.info(
      `uploads 回收站：搬进 ${result.moved.length} 个文件（留存 ${UPLOADS_TRASH_RETENTION_DAYS} 天）` +
        `，${new Set(result.moved.map((entry) => entry.botId)).size} 个 Bot`,
    );
  }
  return result;
}

/**
 * 拿一个空着的 `<日期>` 目录名并建出来。同一毫秒里搬两批（两轮扫描撞上）时退到 `<日期>-1`、`-2`：
 * 覆盖会毁掉上一批可恢复的文件。
 */
function reserveBucket(root: string, stamp: string): string {
  fs.mkdirSync(root, { recursive: true });
  for (let suffix = 0; suffix <= 100; suffix += 1) {
    const bucket = suffix === 0 ? stamp : `${stamp}-${suffix}`;
    const dir = path.join(root, bucket);
    if (fs.existsSync(dir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    return bucket;
  }
  throw new Error(`回收站里同名的批次太多：${stamp}`);
}

/** 回收站里现在的文件，最新搬进来的在前。解析不了的目录跳过（不是我们建的，不删也不报）。 */
export function listTrashedUploads(options: UploadsTrashOptions = {}): TrashedUpload[] {
  const root = uploadsTrashRoot(options);
  let buckets: fs.Dirent[];
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: TrashedUpload[] = [];
  for (const bucketEntry of buckets) {
    if (!bucketEntry.isDirectory()) continue;
    const parsed = parseUploadsTrashBucket(bucketEntry.name);
    if (!parsed) {
      log.warn(`uploads 回收站里有一个无法解析的目录，忽略：${bucketEntry.name}`);
      continue;
    }
    const bucketDir = path.join(root, bucketEntry.name);
    let botDirs: fs.Dirent[];
    try {
      botDirs = fs.readdirSync(bucketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const botEntry of botDirs) {
      if (!botEntry.isDirectory() || !isSafeBotId(botEntry.name)) continue;
      const botDir = path.join(bucketDir, botEntry.name);
      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(botDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || !isSafeStoredName(file.name)) continue;
        const full = path.join(botDir, file.name);
        let bytes = 0;
        try {
          bytes = fs.statSync(full).size;
        } catch {
          /* 刚被别人删掉：留着这一条会让计数比磁盘多一个 */
          continue;
        }
        entries.push({
          bucket: bucketEntry.name,
          botId: botEntry.name,
          storedName: file.name,
          bytes,
          trashedAt: parsed.trashedAt,
          path: full,
        });
      }
    }
  }
  return entries.sort(
    (a, b) =>
      b.trashedAt - a.trashedAt || a.botId.localeCompare(b.botId) || a.storedName.localeCompare(b.storedName),
  );
}

/** 回收站里有多少个文件、共多少字节（设置页那行只读数字与 `/api/uploads/usage` 用的是这一句）。 */
export function trashedUploadsUsage(options: UploadsTrashOptions = {}): { files: number; bytes: number } {
  const entries = listTrashedUploads(options);
  return { files: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
}

export class UploadsTrashEntryNotFoundError extends Error {
  constructor(readonly name: string) {
    super(`回收站里没有这个上传文件：${name}`);
    this.name = 'UploadsTrashEntryNotFoundError';
  }
}

export class UploadsTrashRestoreConflictError extends Error {
  constructor(readonly botId: string, readonly storedName: string) {
    super(`Bot「${botId}」的 uploads 里已有同名文件，不能从回收站覆盖：${storedName}`);
    this.name = 'UploadsTrashRestoreConflictError';
  }
}

export interface RestoreTrashedUploadResult {
  botId: string;
  storedName: string;
  /** 恢复到的绝对路径（不写日志、不出接口）。 */
  path: string;
}

/**
 * 把一个文件从回收站搬回 `bots/<botId>/uploads/<storedName>`（物理删之前都能这么做）。
 *
 * 目标已有同名文件就**拒绝**（抛 {@link UploadsTrashRestoreConflictError}）：uploads 里的名字是
 * `<32 hex><ext>`，同名意味着「另一份不同的文件」，覆盖它就等于用旧文件换掉新文件。
 */
export function restoreTrashedUpload(
  ref: { bucket: string; botId: string; storedName: string },
  options: UploadsTrashOptions = {},
): RestoreTrashedUploadResult {
  const parsed = parseUploadsTrashBucket(ref.bucket);
  if (!parsed || !isSafeBotId(ref.botId) || !isSafeStoredName(ref.storedName)) {
    throw new UploadsTrashEntryNotFoundError(`${ref.bucket}/${ref.botId}/${ref.storedName}`);
  }
  const root = uploadsTrashRoot(options);
  const source = path.join(root, parsed.bucket, ref.botId, ref.storedName);
  if (!fs.existsSync(source)) {
    throw new UploadsTrashEntryNotFoundError(`${parsed.bucket}/${ref.botId}/${ref.storedName}`);
  }
  const dataDir = dataDirOf(options);
  const target = path.join(botUploadsDirUnder(dataDir, ref.botId), ref.storedName);
  if (fs.existsSync(target)) throw new UploadsTrashRestoreConflictError(ref.botId, ref.storedName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(source, target);
  pruneEmptyBucketDirectories(root, parsed.bucket);
  log.info(`uploads 回收站：恢复 ${ref.botId}/${ref.storedName}`);
  return { botId: ref.botId, storedName: ref.storedName, path: target };
}

export interface PruneUploadsTrashOptions extends UploadsTrashOptions {
  now?: number;
  retentionDays?: number;
  /**
   * 物理删除**之前**的备份。抛错 = 这一轮一条都不删（与 `pruneWorkItemTrash` 同一份契约）。
   *
   * 默认不备份：日常只进回收站，不每天备份（规格 §4）。生产由调用方决定用哪一份备份（`MaintenanceService`
   * 把这一步排在当轮备份成功之后，备份失败的那一轮根本走不到这里）。
   */
  backup?: () => Promise<void> | void;
}

export interface PruneUploadsTrashResult {
  /** 物理删掉的文件，`<日期>/<botId>/<storedName>` 形状（只进日志，不是路径）。 */
  removed: string[];
  /** 还没到 7 天、留在回收站里的文件数。 */
  kept: number;
  /** 这一轮要删、但因为备份失败没删的文件数（下一轮再试）。 */
  deferred: number;
  removedBytes: number;
  /** `deferred > 0` 时的原因（调用方据此把 ok 置 false，否则「备份一直失败、一个都没删」会静静躺着）。 */
  error?: string;
}

/**
 * 物理删进回收站超过 `retentionDays`（默认 7）天的文件。只碰 `trash/uploads/`，一个字节都不碰 `uploads/`。
 *
 * 删完顺手把空的批次目录收掉（`rmdir` 非递归，非空就留着）：回收站干净，计数也好对。
 */
export async function pruneUploadsTrash(
  options: PruneUploadsTrashOptions = {},
): Promise<PruneUploadsTrashResult> {
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? UPLOADS_TRASH_RETENTION_DAYS;
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const entries = listTrashedUploads(options);
  const expired = entries.filter((entry) => entry.trashedAt <= cutoff);
  const kept = entries.length - expired.length;
  if (expired.length === 0) return { removed: [], kept, deferred: 0, removedBytes: 0 };
  if (options.backup) {
    try {
      await options.backup();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(
        `uploads 回收站：删除 ${expired.length} 个过期文件之前备份失败，这一轮不删（文件还在回收站里）：${message}`,
        error,
      );
      return { removed: [], kept, deferred: expired.length, removedBytes: 0, error: message };
    }
  }
  const removed: string[] = [];
  let removedBytes = 0;
  for (const entry of expired) {
    try {
      fs.rmSync(entry.path, { force: true });
      removed.push(`${entry.bucket}/${entry.botId}/${entry.storedName}`);
      removedBytes += entry.bytes;
    } catch (error) {
      log.warn(`uploads 回收站：删除 ${entry.botId}/${entry.storedName} 失败，下次再试`, error);
    }
  }
  for (const bucket of new Set(expired.map((entry) => entry.bucket))) {
    pruneEmptyBucketDirectories(uploadsTrashRoot(options), bucket);
  }
  if (removed.length > 0) {
    log.info(
      `uploads 回收站：物理删除 ${removed.length} 个超过 ${retentionDays} 天的文件（释放 ${removedBytes} 字节）` +
        `，${removed[0]} … ${removed[removed.length - 1]}`,
    );
  }
  return { removed, kept, deferred: 0, removedBytes };
}

/** 收掉空的 `<日期>/<botId>` 与 `<日期>`：非空就留着（`rmdir` 只删空目录）。 */
function pruneEmptyBucketDirectories(root: string, bucket: string): void {
  const bucketDir = path.join(root, bucket);
  let botDirs: fs.Dirent[];
  try {
    botDirs = fs.readdirSync(bucketDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const botEntry of botDirs) {
    if (!botEntry.isDirectory()) continue;
    try {
      fs.rmdirSync(path.join(bucketDir, botEntry.name));
    } catch {
      /* 非空 / 权限：留着，下次再收 */
    }
  }
  try {
    fs.rmdirSync(bucketDir);
  } catch {
    /* 同上 */
  }
}
