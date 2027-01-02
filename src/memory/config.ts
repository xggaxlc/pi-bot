import { pluginConfig } from '../domain/plugins.js';
import type { BotConfig } from '../domain/types.js';
import type { MemoryLimits } from './store.js';
import { MEMORY_LIMITS } from './store.js';

/** `off` / `review` / `flush` / `both`; `review`/`both` run distill, `flush`/`both` run auto-consolidate. */
export type AutoReviewMode = 'off' | 'review' | 'flush' | 'both';

/**
 * `frozen`: the sections render `app.memory.snapshot`, so the system prompt is stable for the whole
 * conversation and provider prompt caches keep hitting.
 * `live`: the sections read the files on every request, so a write is visible on the next turn at
 * the cost of invalidating the prompt cache.
 */
export type MemoryInjection = 'frozen' | 'live';

export interface MemoryConfig {
  injection: MemoryInjection;
  limits: MemoryLimits;
  autoReview: AutoReviewMode;
  /** Activity count threshold to trigger background memory consolidation (default 8). */
  reviewEvery: number;
  /** `null`: use each bot's own model; otherwise one model for every review/flush task. */
  reviewModel: { provider: string; modelId: string } | null;
  /** Reserved for an external `MemoryProvider`; `null` = built-in file memory only. */
  provider: string | null;
}

/** Default memory configuration. */
export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  injection: 'frozen',
  limits: MEMORY_LIMITS,
  autoReview: 'both',
  reviewEvery: 8,
  reviewModel: null,
  provider: null,
};

function coerceLimits(raw: unknown): MemoryLimits {
  const input = (raw ?? {}) as Partial<Record<keyof MemoryLimits, unknown>>;
  const num = (value: unknown, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  return {
    user: num(input.user, MEMORY_LIMITS.user),
    bot: num(input.bot, MEMORY_LIMITS.bot),
    topicFile: num(input.topicFile, MEMORY_LIMITS.topicFile),
    maxTopics: num(input.maxTopics, MEMORY_LIMITS.maxTopics),
  };
}

/** The same defaults, as the loose record `pluginConfig` merges into. */
const CONFIG_FALLBACK: Record<string, unknown> = {
  injection: DEFAULT_MEMORY_CONFIG.injection,
  limits: DEFAULT_MEMORY_CONFIG.limits,
  autoReview: DEFAULT_MEMORY_CONFIG.autoReview,
  reviewEvery: DEFAULT_MEMORY_CONFIG.reviewEvery,
  reviewModel: DEFAULT_MEMORY_CONFIG.reviewModel,
  provider: DEFAULT_MEMORY_CONFIG.provider,
};

function coerceModel(raw: unknown): MemoryConfig['reviewModel'] {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { provider?: unknown; modelId?: unknown };
  if (typeof value.provider !== 'string' || typeof value.modelId !== 'string') return null;
  return { provider: value.provider, modelId: value.modelId };
}

/** Whether background memory consolidation is enabled (`autoReview` is `'flush'` or `'both'`). */
export function isConsolidateAutoReviewEnabled(config: Pick<MemoryConfig, 'autoReview'>): boolean {
  return config.autoReview === 'flush' || config.autoReview === 'both';
}

/**
 * One bot's memory config: `data/plugins.json` → `memory.config`, then the bot's own
 * `plugins.config.memory` override. Read on every call so a hand edit takes effect
 * without a restart.
 */
export function resolveMemoryConfig(bot: BotConfig): MemoryConfig {
  const raw = pluginConfig<Record<string, unknown>>('memory', bot, CONFIG_FALLBACK);
  const autoReview = raw.autoReview;
  return {
    injection: raw.injection === 'live' ? 'live' : 'frozen',
    limits: coerceLimits(raw.limits),
    autoReview:
      autoReview === 'off' || autoReview === 'review' || autoReview === 'flush' || autoReview === 'both'
        ? autoReview
        : DEFAULT_MEMORY_CONFIG.autoReview,
    reviewEvery:
      Number.isFinite(Number(raw.reviewEvery)) && Number(raw.reviewEvery) >= 1
        ? Math.floor(Number(raw.reviewEvery))
        : DEFAULT_MEMORY_CONFIG.reviewEvery,
    reviewModel: coerceModel(raw.reviewModel),
    provider: typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : null,
  };
}
