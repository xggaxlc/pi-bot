import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_ID_RE } from '../../domain/extensions-manifest.js';
import { isBlockedMcpProcessEnvVar } from '../../domain/mcp-secrets.js';
import { isPathInside, samePath } from '../../domain/path-normalize.js';
import { createLogger } from '../../log.js';
import { fsStamp } from '../../util/files.js';
import type {
  ExtensionBackupInfo,
  ExtensionInspectFileResult,
  SaveDraftInput,
} from './types.js';

const log = createLogger('extension-authoring');

export const MAX_DRAFT_FILES = 64;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_DRAFT_BYTES = 2 * 1024 * 1024;
export const MAX_READ_BYTES = 128 * 1024;
export const MAX_BACKUPS_PER_EXT = 3;

export function assertSafeExtId(raw: string): string {
  const id = String(raw ?? '').trim();
  if (!id || path.basename(id) !== id || !EXTENSION_ID_RE.test(id)) {
    throw new Error(`扩展 ID 不合法（需匹配 ^[a-z][a-z0-9-]{1,47}$）：${raw}`);
  }
  return id;
}

export function normalizeRelativeFilePath(raw: string, options?: { allowNodeModules?: boolean }): string {
  const normalized = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`文件路径不合法：${raw}`);
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`不允许使用绝对路径：${raw}`);
  }
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error(`文件路径为空：${raw}`);
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`文件路径不允许包含 . 或 ..：${raw}`);
    }
  }
  const top = segments[0]!;
  if (top === '.git' || (!options?.allowNodeModules && top === 'node_modules')) {
    throw new Error(`不允许读写受保护目录 ${top}：${raw}`);
  }
  return segments.join('/');
}

export function isInsideDir(root: string, target: string): boolean {
  // Same comparison rules as everywhere else (`domain/path-normalize.ts`); the root itself does not count as "inside".
  return !samePath(root, target) && isPathInside(root, target);
}

/** Checks every path segment from `rootDir` down to `relPath` via `lstatSync` to detect any symlink. */
export function hasSymlinkInRelativePath(rootDir: string, relPath: string): boolean {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return false;
  const segments = cleaned.split('/').filter(Boolean);
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function scrubProcessEnv(options?: { stripPrefixes?: readonly string[] }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const upperPrefixes = options?.stripPrefixes?.map((p) => p.toUpperCase()) ?? [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (isBlockedMcpProcessEnvVar(k)) continue;
    const upper = k.toUpperCase();
    if (upperPrefixes.some((prefix) => upper.startsWith(prefix))) continue;
    env[k] = v;
  }
  return env;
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

export function runCommandWithTimeout(
  cmd: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    extraEnv?: Record<string, string>;
    stripEnvPrefixes?: readonly string[];
  },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const baseEnv = scrubProcessEnv({ stripPrefixes: options.stripEnvPrefixes });
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.extraEnv ? { ...baseEnv, ...options.extraEnv } : baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 扩展的构建 / 测试命令：Windows 上不加这个，每跑一次就弹一个控制台窗口。
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 8_000;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8').slice(0, cap - stdout.length);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8').slice(0, cap - stderr.length);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, options.timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });
  });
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

export function listExtensionDraftIds(draftsDir: string): string[] {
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

export function listExtensionBackups(backupsDir: string, rawId: string): ExtensionBackupInfo[] {
  const id = assertSafeExtId(rawId);
  const dir = path.join(backupsDir, id);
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

export function readExtensionInspectFile(options: {
  id: string;
  file: string;
  source?: 'live' | 'draft' | 'auto';
  liveDir: string;
  draftDir: string;
  hasLive: boolean;
  hasDraft: boolean;
}): ExtensionInspectFileResult {
  const { id, file, source, liveDir, draftDir, hasLive, hasDraft } = options;
  const rel = normalizeRelativeFilePath(file);
  const sourcePref = source ?? 'auto';
  let chosenSource: 'live' | 'draft';
  if (sourcePref === 'draft') {
    if (!hasDraft) throw new Error(`扩展 '${id}' 没有草稿目录`);
    chosenSource = 'draft';
  } else if (sourcePref === 'live') {
    if (!hasLive) throw new Error(`扩展 '${id}' 未安装`);
    chosenSource = 'live';
  } else {
    chosenSource = hasDraft ? 'draft' : 'live';
    if (!hasDraft && !hasLive) throw new Error(`扩展 '${id}' 不存在（未安装且无草稿）`);
  }

  const root = chosenSource === 'draft' ? draftDir : liveDir;
  const target = path.resolve(root, rel);
  if (!fs.existsSync(target)) {
    throw new Error(`文件不存在：${chosenSource}/${id}/${rel}`);
  }
  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(target);
  if (!isInsideDir(realRoot, realTarget)) {
    throw new Error(`文件路径越界：${rel}`);
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`目标不是普通文件：${rel}`);
  }
  const buf = fs.readFileSync(realTarget);
  const truncated = buf.byteLength > MAX_READ_BYTES;
  const content = (truncated ? buf.subarray(0, MAX_READ_BYTES) : buf).toString('utf8');
  return {
    kind: 'file',
    id,
    source: chosenSource,
    file: rel,
    content,
    truncated,
  };
}

export function writeDraftDirectory(options: {
  id: string;
  draftsDir: string;
  draftDir: string;
  input: SaveDraftInput;
  resolveLiveDir: (extId: string) => string;
}): string[] {
  const { id, draftsDir, draftDir, input, resolveLiveDir } = options;
  fs.mkdirSync(draftsDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(draftsDir, `.staging-${id}-`));
  const exclude = new Set(['node_modules', '.git']);

  try {
    if (input.cloneFrom) {
      const srcId = assertSafeExtId(input.cloneFrom);
      const srcDir = resolveLiveDir(srcId);
      if (!fs.existsSync(srcDir)) {
        throw new Error(`cloneFrom 指定的扩展未安装：${srcId}`);
      }
      copyDirectoryTree(srcDir, stagingDir, {
        excludeTopDirs: exclude,
        maxBytes: MAX_TOTAL_DRAFT_BYTES,
      });
    } else if (!input.replaceAll && fs.existsSync(draftDir)) {
      copyDirectoryTree(draftDir, stagingDir, {
        excludeTopDirs: exclude,
        maxBytes: MAX_TOTAL_DRAFT_BYTES,
      });
    }

    for (const rawDel of input.deleteFiles ?? []) {
      const rel = normalizeRelativeFilePath(rawDel);
      const full = path.join(stagingDir, rel);
      if (fs.existsSync(full)) {
        fs.rmSync(full, { force: true });
      }
    }

    for (const [rawPath, content] of Object.entries(input.files ?? {})) {
      const rel = normalizeRelativeFilePath(rawPath);
      if (typeof content !== 'string') {
        throw new Error(`文件内容必须是字符串：${rel}`);
      }
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_FILE_BYTES) {
        throw new Error(`单文件超过体积上限（${MAX_FILE_BYTES} 字节）：${rel}`);
      }
      const full = path.join(stagingDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }

    const files = listFilesRecursive(stagingDir, { excludeTopDirs: exclude });
    if (files.length === 0) {
      throw new Error('草稿不能为空，请至少提供 manifest.json');
    }
    if (files.length > MAX_DRAFT_FILES) {
      throw new Error(`草稿文件数超过上限（${MAX_DRAFT_FILES} 个）`);
    }
    let totalBytes = 0;
    for (const rel of files) {
      totalBytes += fs.statSync(path.join(stagingDir, rel)).size;
    }
    if (totalBytes > MAX_TOTAL_DRAFT_BYTES) {
      throw new Error(`草稿总大小超过上限（${MAX_TOTAL_DRAFT_BYTES} 字节）`);
    }

    // Preserve existing draft node_modules if package.json stayed byte-identical
    const oldNodeModules = path.join(draftDir, 'node_modules');
    const oldPkg = path.join(draftDir, 'package.json');
    const newPkg = path.join(stagingDir, 'package.json');
    const preserveNodeModules =
      !input.replaceAll &&
      fs.existsSync(oldNodeModules) &&
      fs.existsSync(oldPkg) &&
      fs.existsSync(newPkg) &&
      fs.readFileSync(oldPkg).equals(fs.readFileSync(newPkg));

    if (preserveNodeModules) {
      fs.renameSync(oldNodeModules, path.join(stagingDir, 'node_modules'));
    }

    swapDirectoryAtomic(stagingDir, draftDir);
    return files;
  } catch (error) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function backupLiveDirectory(options: {
  id: string;
  liveDir: string;
  extBackupsRoot: string;
  backupsDir: string;
  now: () => number;
}): string | undefined {
  const { id, liveDir, extBackupsRoot, backupsDir, now } = options;
  if (!fs.existsSync(liveDir)) return undefined;
  fs.mkdirSync(extBackupsRoot, { recursive: true });
  let stamp = fsStamp(now());
  let dest = path.join(extBackupsRoot, stamp);
  for (let i = 1; fs.existsSync(dest); i += 1) {
    stamp = `${fsStamp(now())}-${i}`;
    dest = path.join(extBackupsRoot, stamp);
  }
  const staging = fs.mkdtempSync(path.join(extBackupsRoot, `.bak-${id}-`));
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
  const all = listExtensionBackups(backupsDir, id);
  for (const stale of all.slice(MAX_BACKUPS_PER_EXT)) {
    try {
      fs.rmSync(path.join(extBackupsRoot, stale.stamp), { recursive: true, force: true });
    } catch (error) {
      log.warn(`清理旧扩展备份失败 ${id}/${stale.stamp}`, error);
    }
  }
  return stamp;
}
