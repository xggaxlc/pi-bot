/**
 * 数据目录与默认端口的唯一解析入口。
 *
 * **无模块级副作用**：import 本文件不会读取或校验环境变量，也不会在 `PI_BOT_TEST=1` 且未设
 * `PI_BOT_DATA` 时抛错。`config.ts` 仍在加载时调用 {@link resolveDataDir} 赋给 `DATA_DIR` / `PATHS`。
 * 只读升级路径（`upgrade-backup.ts` 等）必须 import 本模块，不要 import `config.ts`。
 *
 * 这不是环境变量登记表；登记表仍后续另做。
 */
import os from 'node:os';
import path from 'node:path';

/** 默认监听端口。与历史 `DEFAULTS.port` 相同，不要在调用方再写一份 3210。 */
export const DEFAULT_PORT = 3210;

/** 生产默认数据目录：`~/.pi-bot`（已 `path.resolve`）。 */
export function productionDataDir(): string {
  return path.resolve(path.join(os.homedir(), '.pi-bot'));
}

/**
 * 解析数据目录。顺序：显式参数（`--data` / `options.dataDir`）→ `PI_BOT_DATA` → {@link productionDataDir}。
 *
 * `PI_BOT_TEST=1` 时：未给出有效目录，或解析结果等于 / 落在生产目录内，都抛 `[FATAL]`，不得悄悄落到家目录。
 */
export function resolveDataDir(explicit?: string): string {
  const prodDataDir = productionDataDir();
  const raw = explicit?.trim() || process.env.PI_BOT_DATA?.trim();

  if (process.env.PI_BOT_TEST === '1') {
    if (!raw) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    const resolved = path.resolve(raw);
    const relative = path.relative(prodDataDir, resolved);
    const isInsideOrEqual = !relative.startsWith('..') && !path.isAbsolute(relative);
    if (resolved === prodDataDir || isInsideOrEqual) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    return resolved;
  }

  return raw ? path.resolve(raw) : prodDataDir;
}

/**
 * 解析监听端口。顺序：显式参数 → `PI_BOT_PORT` → {@link DEFAULT_PORT}（3210）。
 * 与历史 `Number(process.env.PI_BOT_PORT ?? 3210)` 同一条规则。
 */
export function resolvePort(explicit?: number): number {
  if (explicit !== undefined) return Number(explicit);
  return Number(process.env.PI_BOT_PORT ?? DEFAULT_PORT);
}
