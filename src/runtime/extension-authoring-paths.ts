import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_ID_RE } from '../domain/extensions-manifest.js';

export const MAX_DRAFT_FILES = 64;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_DRAFT_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_FILES = 256;
export const MAX_IMPORT_FILE_BYTES = 1024 * 1024;
export const MAX_READ_BYTES = 128 * 1024;

/** Shared rejection message for user extensions that would take over a built-in extension id. */
export function builtinIdConflictError(id: string): string {
  return `该 id 属于内置扩展：${id}（内置扩展不可被用户扩展覆盖，请改用其他 id）`;
}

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
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
