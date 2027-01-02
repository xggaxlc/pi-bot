import fs from 'node:fs';
import { pinnedAcpModelName, type AcpModelPin } from '../contracts/acp-model-identity.js';
import { sanitizeSecurityOverride } from './security.js';
import type { BotConfig, BotShape } from './types.js';

export interface BotNormalizeContext {
  botId: string;
  file: string;
  raw: Partial<BotConfig>;
  now: number;
}

export interface BotFieldSpec<K extends keyof BotConfig> {
  /** Normalize a raw YAML value when loading `bot.yaml` (`getBot`). */
  read: (ctx: BotNormalizeContext) => BotConfig[K];
  /**
   * Normalize a value before persisting (`saveBot`).
   * Fields without `prepareWrite` are kept as-is on `next` and written directly when defined.
   */
  prepareWrite?: (bot: BotConfig, now: number) => BotConfig[K];
  /**
   * Persist `null` explicitly in `bot.yaml` instead of omitting nullish values.
   * Needed for `group` so clearing it detaches the bot on reload.
   */
  persistNull?: boolean;
}

type BotSchemaTable = {
  [K in keyof BotConfig]-?: BotFieldSpec<K>;
};

function trimNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function finiteOrderNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readAcpModelPin(value: unknown): AcpModelPin | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const agentId = trimNonEmptyString(raw.agentId);
  const id = trimNonEmptyString(raw.id);
  const name = trimNonEmptyString(raw.name);
  return agentId && id && name ? { agentId, id, name } : undefined;
}

const DEFAULT_AVATAR = { icon: 'bot', color: '#10b981', shape: 'squircle' as BotShape };

/**
 * Exhaustive field specification for `BotConfig` — adding a property to `BotConfig` without
 * declaring its read/write behavior here is a compile-time error.
 */
const BOT_FIELD_SPECS = {
  id: {
    read: ({ botId }) => botId,
  },
  name: {
    read: ({ botId, raw }) => raw.name ?? botId,
  },
  title: {
    read: ({ raw }) => raw.title ?? '',
  },
  avatar: {
    read: ({ raw }) => raw.avatar ?? DEFAULT_AVATAR,
  },
  model: {
    read: ({ raw }) => raw.model,
  },
  fallbackModel: {
    // R-14 / G-8：备用模型可选。没配、空串、或不是字符串（手写坏的 yaml）都算「没配」—— 不造默认值，
    // 也不在读取时修文件，与 `defaultEnv` 同一口径。写口同样收口，防止非字符串脏值落盘。
    read: ({ raw }) => trimNonEmptyString(raw.fallbackModel),
    prepareWrite: (bot) => trimNonEmptyString(bot.fallbackModel),
  },
  thinkingLevel: {
    read: ({ raw }) => raw.thinkingLevel,
  },
  acpAgentId: {
    read: ({ raw }) => trimNonEmptyString(raw.acpAgentId),
    prepareWrite: (bot) => trimNonEmptyString(bot.acpAgentId),
  },
  acpModel: {
    read: ({ raw }) => trimNonEmptyString(raw.acpModel),
    prepareWrite: (bot) => trimNonEmptyString(bot.acpModel),
  },
  acpModelPin: {
    read: ({ raw }) => readAcpModelPin(raw.acpModelPin),
    // 换了模型或智能体后旧绑定自动失效，不落盘。
    prepareWrite: (bot) => (pinnedAcpModelName(bot) ? bot.acpModelPin : undefined),
  },
  acpThinkingLevel: {
    read: ({ raw }) => trimNonEmptyString(raw.acpThinkingLevel),
    prepareWrite: (bot) => trimNonEmptyString(bot.acpThinkingLevel),
  },
  group: {
    read: ({ raw }) => raw.group ?? null,
    persistNull: true,
  },
  plugins: {
    read: ({ raw }) => raw.plugins,
  },
  security: {
    // Bot-level security override (preset / rules), layered over global security policy.
    read: ({ raw }) => sanitizeSecurityOverride(raw.security),
    prepareWrite: (bot) => sanitizeSecurityOverride(bot.security),
  },
  overrides: {
    read: ({ raw }) => raw.overrides,
  },
  defaultEnv: {
    // R-d：缺省（老 bot.yaml 没有这个键）读作 `undefined`，与 `local` 完全一致。空串也当缺省，
    // 与 `app.thread.env` 同一口径（trim 之后为空即没有选择）。
    // 即将废弃：创建/更新时不要设置（缺省即本机）；读口不变，已有值继续按原顺序生效。
    read: ({ raw }) => trimNonEmptyString(raw.defaultEnv),
  },
  maxDepth: {
    read: ({ raw }) => raw.maxDepth,
  },
  pinned: {
    read: ({ raw }) => (raw.pinned === true ? true : undefined),
    prepareWrite: (bot) => (bot.pinned === true ? true : undefined),
  },
  locked: {
    read: ({ raw }) => (raw.locked === true ? true : undefined),
    prepareWrite: (bot) => (bot.locked === true ? true : undefined),
  },
  sortOrder: {
    read: ({ raw }) => finiteOrderNumber(raw.sortOrder),
    prepareWrite: (bot) => finiteOrderNumber(bot.sortOrder),
  },
  pinnedOrder: {
    read: ({ raw }) => finiteOrderNumber(raw.pinnedOrder),
    prepareWrite: (bot) => finiteOrderNumber(bot.pinnedOrder),
  },
  createdAt: {
    read: ({ file, raw }) => raw.createdAt ?? fs.statSync(file).mtimeMs,
  },
  updatedAt: {
    read: ({ raw, now }) => raw.updatedAt ?? raw.createdAt ?? now,
    prepareWrite: (_bot, now) => now,
  },
  hidden: {
    read: ({ raw }) => (raw.hidden === true ? true : undefined),
    prepareWrite: (bot) => (bot.hidden === true ? true : undefined),
  },
} as const satisfies BotSchemaTable;

export const BOT_FIELDS = Object.keys(BOT_FIELD_SPECS) as ReadonlyArray<keyof BotConfig>;

/** Normalize a raw parsed `bot.yaml` object into a complete `BotConfig`. */
export function normalizeBotConfig(botId: string, file: string, raw: Partial<BotConfig>): BotConfig {
  const ctx: BotNormalizeContext = { botId, file, raw, now: Date.now() };
  const result = {} as Record<keyof BotConfig, unknown>;
  for (const field of BOT_FIELDS) {
    const spec = BOT_FIELD_SPECS[field] as BotFieldSpec<typeof field>;
    result[field] = spec.read(ctx);
  }
  return result as unknown as BotConfig;
}

/** Normalize a `BotConfig` prior to persisting via `saveBot`. */
export function prepareSaveBotConfig(bot: BotConfig, now: number = Date.now()): BotConfig {
  const next = { ...bot } as unknown as Record<keyof BotConfig, unknown>;
  for (const field of BOT_FIELDS) {
    const spec = BOT_FIELD_SPECS[field] as BotFieldSpec<typeof field>;
    if (spec.prepareWrite) {
      next[field] = spec.prepareWrite(bot, now);
    }
  }
  return next as unknown as BotConfig;
}

/** Serialize a `BotConfig` into the plain YAML object persisted to `bot.yaml`. */
export function serializeBotConfig(bot: BotConfig, now: number = bot.updatedAt): Record<string, unknown> {
  const persisted: Record<string, unknown> = {};
  for (const field of BOT_FIELDS) {
    const spec = BOT_FIELD_SPECS[field] as BotFieldSpec<typeof field>;
    const rawValue = spec.prepareWrite
      ? spec.prepareWrite(bot, now)
      : (bot as unknown as Record<keyof BotConfig, unknown>)[field];
    if (spec.persistNull) {
      // Explicit nulls must survive the round trip: they detach the bot from a group.
      persisted[field] = rawValue ?? null;
    } else if (rawValue !== undefined && rawValue !== null) {
      persisted[field] = rawValue;
    }
  }
  return persisted;
}
