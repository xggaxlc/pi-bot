import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDir } from '../../config.js';
import { uploadsGcPolicy, uploadsUsage } from '../../media/uploads-gc.js';
import { formatSpaceBytes } from '../backup-space.js';
import { planBotsArchive } from './bots-archive.js';
import {
  DISK_FREE_MULTIPLIER,
  STALE_ARCHIVE_TMP_MS,
  UPLOADS_ARCHIVE_MAX_RATIO,
  log,
} from './constants.js';
import { botsTarArgs, listTar, runTar } from './tar.js';
import type { BotsArchive, UploadsOmittedReason } from './types.js';

/** `measureBots`: how many `lstat` calls of one directory are in flight at once. */
const MEASURE_STAT_BATCH = 64;

export interface BotsFsDeps {
  dataDir: string;
  dailyDir: string;
  uploadsArchiveMaxBytes: number;
  now: () => number;
  botIds?: () => string[];
  quotaMb?: () => number;
  dirOf?: (botId: string) => string;
  statfs?: (dir: string) => { bavail: number; bsize: number };
  tar?: typeof runTar;
}

/** Delete leftover `*.tar.tmp` files older than `STALE_ARCHIVE_TMP_MS`. */
export function sweepArchiveTemps(
  dailyDir: string,
  nowMs: number,
): Array<{ file: string; reason: string }> {
  const removed: Array<{ file: string; reason: string }> = [];
  let names: string[];
  try {
    names = fs.readdirSync(dailyDir);
  } catch {
    return removed;
  }
  const cutoff = nowMs - STALE_ARCHIVE_TMP_MS;
  for (const name of names) {
    if (!name.endsWith('.tar.tmp')) continue;
    const full = path.join(dailyDir, name);
    try {
      if (fs.statSync(full).mtimeMs > cutoff) continue;
      fs.rmSync(full, { force: true });
      removed.push({ file: name, reason: '未完成的归档（tar 中途失败或进程被杀）' });
      log.info(`每日备份：删除 ${name}（未完成的归档）`);
    } catch (error) {
      log.warn(`每日备份：删除 ${name} 失败，下次再试`, error);
    }
  }
  return removed;
}

/** Whole `bots/` size and the part outside `bots/<id>/uploads` (`lstat` only, async batched). */
export async function measureBotsDirectory(
  dataDir: string,
): Promise<{ total: number; withoutUploads: number; metadataOnly: number }> {
  let total = 0;
  let withoutUploads = 0;
  let metadataOnly = 0;
  const walk = async (dir: string, depth: number, inUploads: boolean, inHeavy: boolean): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(
          full,
          depth + 1,
          inUploads || (depth === 1 && entry.name === 'uploads'),
          inHeavy || (depth === 1 && (entry.name === 'uploads' || entry.name === 'home')),
        );
        continue;
      }
      files.push(full);
    }
    for (let i = 0; i < files.length; i += MEASURE_STAT_BATCH) {
      const sizes = await Promise.all(
        files.slice(i, i + MEASURE_STAT_BATCH).map(async (full) => {
          try {
            return (await fs.promises.lstat(full)).size;
          } catch {
            return 0;
          }
        }),
      );
      for (const size of sizes) {
        total += size;
        if (!inUploads) withoutUploads += size;
        if (!inHeavy) metadataOnly += size;
      }
    }
  };
  await walk(path.join(dataDir, 'bots'), 0, false, false);
  return { total, withoutUploads, metadataOnly };
}

export function readUploadsUsageSnapshot(
  deps: Pick<BotsFsDeps, 'dataDir' | 'botIds' | 'quotaMb' | 'dirOf'>,
): { totalBytes: number; totalFiles: number; quotaMb: number; retentionDays: number } {
  const policy = uploadsGcPolicy();
  const quotaMb = deps.quotaMb ? deps.quotaMb() : policy.quotaMb;
  const dirOf = deps.dirOf ?? ((botId: string) => path.join(deps.dataDir, 'bots', botId, 'uploads'));
  try {
    const usage = uploadsUsage(deps.botIds ? deps.botIds() : [], dirOf);
    return {
      totalBytes: usage.totalBytes,
      totalFiles: usage.totalFiles,
      quotaMb,
      retentionDays: policy.retentionDays,
    };
  } catch (error) {
    log.warn('每日备份：统计 uploads 占用失败，本次按「未超配额」处理（归档包含 uploads）', error);
    return { totalBytes: 0, totalFiles: 0, quotaMb, retentionDays: policy.retentionDays };
  }
}

function readFreeBytes(deps: Pick<BotsFsDeps, 'dailyDir' | 'statfs'>): number | undefined {
  try {
    ensureDir(deps.dailyDir);
    const st = (deps.statfs ?? ((dir: string) => fs.statfsSync(dir)))(deps.dailyDir);
    return Number(st.bavail) * Number(st.bsize);
  } catch (error) {
    log.warn('每日备份：读取磁盘剩余空间失败，跳过余量检查', error);
    return undefined;
  }
}

function keptBotEntries(dataDir: string, skipTop: Set<string>): string[] {
  const root = path.join(dataDir, 'bots');
  const out: string[] = [];
  for (const bot of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const botRel = `bots/${bot.name}`;
    if (!bot.isDirectory()) {
      out.push(botRel);
      continue;
    }
    const children = fs.readdirSync(path.join(root, bot.name));
    if (children.length === 0) {
      out.push(botRel);
      continue;
    }
    for (const child of children.sort()) {
      if (!skipTop.has(child)) out.push(`${botRel}/${child}`);
    }
  }
  return out;
}

async function verifyBotsArchive(
  dataDir: string,
  dailyDir: string,
  tmp: string,
  name: string,
  skipTop: Set<string>,
  startedMs: number,
): Promise<void> {
  const members = new Set((await listTar(path.basename(tmp), dailyDir)).map((member) => member.replace(/\/+$/, '')));
  for (const member of members) {
    const parts = member.split('/');
    if (parts.length >= 3 && parts[0] === 'bots' && skipTop.has(parts[2]!)) {
      throw new Error(`bots 归档应当不含 ${parts[2]}，但里面仍然有：${name}`);
    }
  }
  const missing: string[] = [];
  const plain = /^[\x20-\x5b\x5d-\x7e]+$/;
  const walk = async (rel: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(dataDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (depth === 1 && skipTop.has(entry.name)) continue;
      const childRel = `${rel}/${entry.name}`;
      const isDir = entry.isDirectory();
      const expected = (isDir ? depth > 0 : entry.isFile() || entry.isSymbolicLink()) && plain.test(childRel);
      if (expected && !members.has(childRel)) {
        try {
          const st = await fs.promises.lstat(path.join(dataDir, childRel));
          if (st.ctimeMs < startedMs) missing.push(childRel);
        } catch {
          // deleted after tar ran: fine
        }
        if (missing.length >= 5) return;
      }
      if (isDir) {
        await walk(childRel, depth + 1);
        if (missing.length >= 5) return;
      }
    }
  };
  await walk('bots', 0);
  if (missing.length > 0) {
    throw new Error(`bots 归档缺少本该在里面的内容（${missing.join('、')}）：${name}`);
  }
}

export async function archiveBotsDirectory(
  deps: BotsFsDeps,
  stamp: string,
  forceDegradedReason?: string,
  preMeasured?: { total: number; withoutUploads: number; metadataOnly: number },
  spaceStatfsOk = false,
): Promise<BotsArchive | undefined> {
  if (!fs.existsSync(path.join(deps.dataDir, 'bots'))) {
    log.warn('每日备份：没有 bots 目录，跳过 Bot 归档');
    return undefined;
  }
  const usage = readUploadsUsageSnapshot(deps);
  const sizes = preMeasured ?? (await measureBotsDirectory(deps.dataDir));
  const plan = planBotsArchive({
    sizes,
    uploadsTotalBytes: usage.totalBytes,
    quotaMb: usage.quotaMb,
    uploadsArchiveMaxBytes: deps.uploadsArchiveMaxBytes,
  });
  const { ratio, botsRatio, overUploadsCap, overRatio, overQuota, includesUploads } = plan;
  const free = spaceStatfsOk ? undefined : readFreeBytes(deps);
  const estimated = includesUploads ? sizes.total : sizes.withoutUploads;
  let degraded: string | undefined = forceDegradedReason;
  if (!degraded && free !== undefined && free < estimated * DISK_FREE_MULTIPLIER) {
    degraded = `磁盘剩余空间不足（剩 ${formatSpaceBytes(free)}，预计归档 ${formatSpaceBytes(estimated)}，需要 ${DISK_FREE_MULTIPLIER} 倍余量）`;
  } else if (!degraded && plan.quotaMetadataOnly) {
    degraded = `bots 目录（不含 uploads）${formatSpaceBytes(sizes.withoutUploads)}，超过配额 ${usage.quotaMb} MB 的 ${Math.round(
      UPLOADS_ARCHIVE_MAX_RATIO * 100,
    )}%`;
  }
  const metadataOnly = degraded !== undefined;
  const archiveUploads = includesUploads && !metadataOnly;
  ensureDir(deps.dailyDir);
  const name = `bots-${stamp}.tar`;
  const file = path.join(deps.dailyDir, name);
  const tmp = path.join(deps.dailyDir, `${name}.tmp`);
  const skipTop = new Set<string>();
  if (!archiveUploads) skipTop.add('uploads');
  if (metadataOnly) skipTop.add('home');
  let listDir: string | undefined;
  const tarStarted = Date.now();
  try {
    let listFile: string | undefined;
    if (skipTop.size > 0) {
      listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bots-list-'));
      listFile = path.join(listDir, 'members');
      fs.writeFileSync(listFile, keptBotEntries(deps.dataDir, skipTop).map((entry) => `${entry}\0`).join(''));
    }
    const args = botsTarArgs(path.basename(tmp), deps.dataDir, listFile);
    await (deps.tar ?? runTar)(args, deps.dailyDir);
    if (skipTop.size > 0) await verifyBotsArchive(deps.dataDir, deps.dailyDir, tmp, name, skipTop, tarStarted);
    fs.renameSync(tmp, file);
  } catch (error) {
    for (const leftover of [tmp, file]) {
      try {
        fs.rmSync(leftover, { force: true });
      } catch (cleanupError) {
        log.warn(`每日备份：删除未完成的归档 ${leftover} 失败，下次再试`, cleanupError);
      }
    }
    throw error;
  } finally {
    if (listDir) fs.rmSync(listDir, { recursive: true, force: true });
  }
  const bytes = fs.statSync(file).size;
  const uploadsOmittedReason: UploadsOmittedReason | undefined = metadataOnly
    ? 'degraded'
    : overRatio
      ? 'quota'
      : overUploadsCap
        ? 'archive_cap'
        : undefined;
  const reason = metadataOnly
    ? `${degraded}，本次仅备份元数据，不含上传文件，也不含 home/`
    : overQuota
      ? overRatio
        ? ratio > UPLOADS_ARCHIVE_MAX_RATIO
          ? `uploads 已占配额 ${usage.quotaMb} MB 的 ${Math.round(ratio * 100)}%（超过 ${Math.round(
              UPLOADS_ARCHIVE_MAX_RATIO * 100,
            )}%），本次只备元数据，不含上传文件`
          : `bots 目录合计 ${formatSpaceBytes(sizes.total)}，占配额 ${usage.quotaMb} MB 的 ${Math.round(
              botsRatio * 100,
            )}%（超过 ${Math.round(UPLOADS_ARCHIVE_MAX_RATIO * 100)}%），本次不含上传文件`
        : `本次备份不包含上传文件（uploads 合计 ${formatSpaceBytes(usage.totalBytes)}，超过 ${Math.round(
            deps.uploadsArchiveMaxBytes / (1024 * 1024),
          )} MB 归档上限），这些文件没有其他备份`
      : undefined;
  if (reason) log.warn(`每日备份：${reason}`);
  else if (usage.totalBytes > 0) {
    log.info(
      `每日备份：bots 归档包含 uploads（${usage.totalBytes} 字节，占配额 ${usage.quotaMb} MB 的 ${Math.round(
        ratio * 100,
      )}%）`,
    );
  }
  return {
    file: name,
    bytes,
    includesUploads: archiveUploads,
    reason,
    ...(uploadsOmittedReason ? { uploadsOmittedReason } : {}),
  };
}
