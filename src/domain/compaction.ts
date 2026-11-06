import fs from 'node:fs';
import { PATHS } from '../config.js';
import { readYaml, writeYaml } from '../util/files.js';

/**
 * Automatic compaction. These match pi-durable's defaults so an unset file behaves as the
 * runtime did before the settings screen existed.
 *
 * `reserveTokens`: compact once the context passes `contextWindow - reserveTokens`.
 * `keepRecentTokens`: how much of the tail a summary leaves verbatim.
 * `backgroundTokens`: start a background compaction this far below the blocking line. `0` disables that.
 */
export interface CompactionPolicy {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
}

/** Fields a bot sets itself. Absent fields inherit the global policy. */
export interface CompactionOverride {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
  backgroundTokens?: number;
}

export const DEFAULT_COMPACTION: CompactionPolicy = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
  backgroundTokens: 32_768,
};

const BOUNDS = {
  reserveTokens: [1024, 500_000],
  keepRecentTokens: [1000, 500_000],
  backgroundTokens: [0, 500_000],
} as const;

interface SettingsFile {
  compaction?: Partial<CompactionPolicy>;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Global policy. Read on each call so a saved change applies to the next run without a restart. */
export function loadCompactionSettings(): CompactionPolicy {
  if (!fs.existsSync(PATHS.settings)) return { ...DEFAULT_COMPACTION };
  const raw = readYaml<SettingsFile>(PATHS.settings, {}).compaction ?? {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_COMPACTION.enabled,
    reserveTokens: clampInt(raw.reserveTokens, DEFAULT_COMPACTION.reserveTokens, ...BOUNDS.reserveTokens),
    keepRecentTokens: clampInt(raw.keepRecentTokens, DEFAULT_COMPACTION.keepRecentTokens, ...BOUNDS.keepRecentTokens),
    backgroundTokens: clampInt(raw.backgroundTokens, DEFAULT_COMPACTION.backgroundTokens, ...BOUNDS.backgroundTokens),
  };
}

export function saveCompactionSettings(policy: CompactionPolicy): CompactionPolicy {
  const next = {
    enabled: policy.enabled,
    reserveTokens: clampInt(policy.reserveTokens, DEFAULT_COMPACTION.reserveTokens, ...BOUNDS.reserveTokens),
    keepRecentTokens: clampInt(policy.keepRecentTokens, DEFAULT_COMPACTION.keepRecentTokens, ...BOUNDS.keepRecentTokens),
    backgroundTokens: clampInt(policy.backgroundTokens, DEFAULT_COMPACTION.backgroundTokens, ...BOUNDS.backgroundTokens),
  };
  const existing = fs.existsSync(PATHS.settings) ? readYaml<SettingsFile>(PATHS.settings, {}) : {};
  writeYaml(PATHS.settings, { ...existing, compaction: next });
  return next;
}

/**
 * Validate a bot override. `null` clears it. An empty object is the same as unset.
 * Throws a message the API can show when a number is outside the bounds.
 */
/** A hand-edited override that does not parse is ignored, so one bad bot.yaml cannot break compaction. */
export function readCompactionOverride(raw: unknown): CompactionOverride | undefined {
  try {
    return parseCompactionOverride(raw);
  } catch {
    return undefined;
  }
}

export function parseCompactionOverride(raw: unknown): CompactionOverride | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('压缩设置格式不对');
  const value = raw as Record<string, unknown>;
  const out: CompactionOverride = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') throw new Error('enabled 需要是布尔值');
    out.enabled = value.enabled;
  }
  for (const key of ['reserveTokens', 'keepRecentTokens', 'backgroundTokens'] as const) {
    if (value[key] === undefined || value[key] === null || value[key] === '') continue;
    const parsed = Number(value[key]);
    const [min, max] = BOUNDS[key];
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`${key} 需要是 ${min} 到 ${max} 的整数`);
    }
    out[key] = parsed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Global policy with one bot's own fields laid on top. */
export function effectiveCompaction(global: CompactionPolicy, override?: CompactionOverride | null): CompactionPolicy {
  return {
    enabled: override?.enabled ?? global.enabled,
    reserveTokens: override?.reserveTokens ?? global.reserveTokens,
    keepRecentTokens: override?.keepRecentTokens ?? global.keepRecentTokens,
    backgroundTokens: override?.backgroundTokens ?? global.backgroundTokens,
  };
}

/**
 * `triggerTokens`（上下文累计到多少就开始压）→ `reserveTokens`（底座要的「剩余空间」）。
 *
 * 底座判定的是 `contextWindow - reserveTokens`，所以两者互为补数。用户把阈值填到接近或超过窗口时
 * 夹到窗口的 90%，保证至少留 10% 的余量给下一轮请求，避免「刚压完又贴顶」。
 */
export function reserveFromTrigger(triggerTokens: number, contextWindow: number): number {
  const capped = Math.min(Math.max(triggerTokens, 8192), Math.floor(contextWindow * 0.9));
  return Math.max(contextWindow - capped, Math.floor(contextWindow * 0.1));
}

/**
 * The harness has one compaction policy. It has to fire early enough for the most eager bot, and
 * keep at least as much tail as the bot that wants the longest one. Each bot then accepts or
 * declines that attempt against its own line, so a stricter bot does not compact the others.
 */
export function envelopeCompaction(global: CompactionPolicy, overrides: Array<CompactionOverride | null | undefined>): CompactionPolicy {
  const active = [global, ...overrides.map((override) => effectiveCompaction(global, override))].filter((policy) => policy.enabled);
  const source = active.length > 0 ? active : [global];
  return {
    enabled: active.length > 0,
    reserveTokens: Math.max(...source.map((policy) => policy.reserveTokens)),
    keepRecentTokens: Math.max(...source.map((policy) => policy.keepRecentTokens)),
    backgroundTokens: Math.max(...source.map((policy) => policy.backgroundTokens)),
  };
}

/** Rough size of a model context. Used only to decide whether this bot's own line has been crossed. */
export function estimateTokens(value: unknown): number {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    return Math.ceil(text.length / 4);
  } catch {
    return 0;
  }
}
