import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Locate the root of the pi-bot repository.
 */
export function findRepoRoot(startDir?: string): string {
  if (startDir && fs.existsSync(startDir)) {
    return path.resolve(startDir);
  }
  if (process.env.PI_BOT_REPO_ROOT && fs.existsSync(process.env.PI_BOT_REPO_ROOT)) {
    return path.resolve(process.env.PI_BOT_REPO_ROOT);
  }
  try {
    const currentFile = fileURLToPath(import.meta.url);
    let dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
    dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // fallback to cwd
  }
  return process.cwd();
}

export function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d} 天`);
  if (h > 0 || d > 0) parts.push(`${h} 小时`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m} 分钟`);
  parts.push(`${s} 秒`);
  return parts.join(' ');
}
