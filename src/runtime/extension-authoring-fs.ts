import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_ID_RE } from '../domain/extensions-manifest.js';
import { createLogger } from '../log.js';
import { fsStamp } from '../util/files.js';

const log = createLogger('extension-authoring');

export const MAX_BACKUPS_PER_EXT = 3;
/**
 * 克隆后的目录体检上限（#446 m10）。`--depth=1` 只限制历史，不限制工作树：一个仓库可以把几 GB 的文件塞进
 * 一次浅克隆，磁盘和后续的 `copyDirectoryTree` 都在这之后才知道。
 */
export const MAX_GIT_CLONE_BYTES = 50 * 1024 * 1024;

export interface ExtensionBackupInfo {
  id: string;
  stamp: string;
  version?: string;
  name?: string;
}

export function listFilesRecursive(root: string, options?: { excludeTopDirs?: ReadonlySet<string> }): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (depth === 0 && options?.excludeTopDirs?.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, '', 0);
  return out;
}

export function copyDirectoryTree(
  src: string,
  dest: string,
  options?: { excludeTopDirs?: ReadonlySet<string>; maxBytes?: number; maxFiles?: number; maxFileBytes?: number },
): void {
  fs.mkdirSync(dest, { recursive: true });
  let totalBytes = 0;
  let totalFiles = 0;
  const walk = (curSrc: string, curDest: string, depth: number) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (depth === 0 && options?.excludeTopDirs?.has(entry.name)) continue;
      const srcPath = path.join(curSrc, entry.name);
      const destPath = path.join(curDest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        walk(srcPath, destPath, depth + 1);
      } else if (entry.isFile()) {
        totalFiles += 1;
        if (options?.maxFiles !== undefined && totalFiles > options.maxFiles) {
          throw new Error(`文件数量超过上限（${options.maxFiles} 个）`);
        }
        const st = fs.statSync(srcPath);
        if (options?.maxFileBytes !== undefined && st.size > options.maxFileBytes) {
          throw new Error(`单文件超过体积上限（${options.maxFileBytes} 字节）：${entry.name}`);
        }
        totalBytes += st.size;
        if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
          throw new Error(`目录体积超过上限（${options.maxBytes} 字节）`);
        }
        fs.copyFileSync(srcPath, destPath);
      }
    }
  };
  walk(src, dest, 0);
}

/** 目录里所有普通文件的字节总数（不跟随符号链接）。克隆后的体积体检用（#446 m10）。 */
export function directoryBytes(dir: string): number {
  let total = 0;
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  };
  walk(dir);
  return total;
}

export function swapDirectoryAtomic(stagingDir: string, targetDir: string): void {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const backupTmp = path.join(parent, `.swap-${path.basename(targetDir)}-${crypto.randomBytes(4).toString('hex')}`);
  const existed = fs.existsSync(targetDir);
  if (existed) {
    fs.renameSync(targetDir, backupTmp);
  }
  try {
    fs.renameSync(stagingDir, targetDir);
  } catch (error) {
    if (existed && fs.existsSync(backupTmp) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(backupTmp, targetDir);
      } catch {
        /* best effort rollback */
      }
    }
    throw error;
  }
  if (existed && fs.existsSync(backupTmp)) {
    try {
      fs.rmSync(backupTmp, { recursive: true, force: true });
    } catch {
      /* ignore cleanup warning */
    }
  }
}

export function listExtensionBackups(dir: string, id: string): ExtensionBackupInfo[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: ExtensionBackupInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    let version: string | undefined;
    let name: string | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name, 'manifest.json'), 'utf8')) as {
        version?: unknown;
        name?: unknown;
      };
      if (typeof raw.version === 'string') version = raw.version;
      if (typeof raw.name === 'string') name = raw.name;
    } catch {
      /* ignore unreadable manifest */
    }
    items.push({ id, stamp: entry.name, version, name });
  }
  return items.sort((a, b) => b.stamp.localeCompare(a.stamp));
}

export function backupLiveDirectory(input: {
  liveDir: string;
  backupsRoot: string;
  id: string;
  now: () => number;
}): string | undefined {
  const { liveDir, backupsRoot, id, now } = input;
  if (!fs.existsSync(liveDir)) return undefined;
  fs.mkdirSync(backupsRoot, { recursive: true });
  let stamp = fsStamp(now());
  let dest = path.join(backupsRoot, stamp);
  for (let i = 1; fs.existsSync(dest); i += 1) {
    stamp = `${fsStamp(now())}-${i}`;
    dest = path.join(backupsRoot, stamp);
  }
  const staging = fs.mkdtempSync(path.join(backupsRoot, `.bak-${id}-`));
  try {
    copyDirectoryTree(liveDir, staging, {
      excludeTopDirs: new Set(['.git']),
    });
    fs.renameSync(staging, dest);
  } catch (error) {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }

  // Prune older backups beyond MAX_BACKUPS_PER_EXT
  const all = listExtensionBackups(backupsRoot, id);
  for (const stale of all.slice(MAX_BACKUPS_PER_EXT)) {
    try {
      fs.rmSync(path.join(backupsRoot, stale.stamp), { recursive: true, force: true });
    } catch (error) {
      log.warn(`清理旧扩展备份失败 ${id}/${stale.stamp}`, error);
    }
  }
  return stamp;
}

export function listDraftIds(draftsDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(draftsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && EXTENSION_ID_RE.test(e.name))
    .map((e) => e.name)
    .sort();
}
