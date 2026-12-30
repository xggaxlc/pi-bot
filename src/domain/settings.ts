/**
 * Settings foundation: one schema registry drives the settings screen, the global settings file,
 * and the per-bot overrides. Adding a setting means adding one `SettingSpec` to `SETTINGS`; the UI
 * (label/hint/group/unit/bounds) and the bot-override support follow from it.
 *
 * Layering (lowest priority first), each layer only speaking about the keys it sets:
 *
 *   1. default  — `SettingSpec.default`, the value when nothing is stored.
 *   2. global   — `<data>/settings.yaml` under `keys: { 'runtime.maxTurns': 200, ... }`. Only
 *                 non-default values are written, so the file stays small and readable.
 *   3. bot      — `<data>/bots/<id>/bot.yaml` under `overrides: { runtime: { maxTurns: 120 } }`.
 *                 Nested on disk, flat (`'runtime.maxTurns'`) in memory. Only specs with
 *                 `overridable: true` may be set here; anything else is ignored (never trusted).
 *
 * `resolveSettings()` walks the layers and reports the winning source per key, so a settings screen
 * can show "inherited from global" without re-deriving the rules.
 *
 * Backwards compatibility: `<data>/settings.yaml` still carries the old `compaction:` block that
 * `loadCompactionSettings()` reads. We never delete or rewrite it. When `keys` has no value for a
 * `compaction.*` key we map the matching legacy field read-only.
 *
 * `compaction.triggerTokens` is the exception: the old `reserveTokens` was a *reserve* measured back
 * from the model window, not a trigger, and it no longer takes part in the calculation. With nothing in
 * `keys`, the key falls back to its own default (400k); a saved value wins.
 */
import path from 'node:path';
import { PATHS, botDir } from '../config.js';
import { readYaml, writeYaml } from '../util/files.js';
import { isValidTimezone, resolveDefaultTimezone } from './cron.js';
import { FileStampCache } from './file-cache.js';
import { parseVisibleModels, VISIBLE_MODELS_SETTING } from '../contracts/model-visibility.js';
import { DEFAULT_DAILY_BACKUP_KEEP, DEFAULT_UPGRADE_BACKUP_KEEP } from '../contracts/backup.js';
import { createLogger } from '../log.js';
import type { SettingSource, SettingSpec, SettingValue, SettingsGroup } from '../contracts/settings.js';

const log = createLogger('settings');

export type { SettingSource, SettingSpec, SettingValue, SettingsGroup };

/** The registry. Add a spec here and the global file, the bot overrides and the UI all know it. */
export const SWARM_IDLE_TIMEOUT_DEFAULT_MIN = 30;
export const SWARM_MAX_IDLE_TIMEOUT_MIN = 1440;
export const DEFAULT_BOT_CONCURRENCY = 6;

export const SETTINGS: SettingSpec[] = [
  // Picked for a conversation with no model of its own; the chat window can still switch per session.
  { key: 'model.default', group: 'general', label: '全局默认模型', hint: '新对话默认使用的模型；在聊天窗口里也可以随时临时切换。留空则自动选择可用模型。', type: 'string', default: '', overridable: false },
  { key: VISIBLE_MODELS_SETTING, group: 'providers', label: '聊天菜单显示模型', type: 'string', format: 'model-list', default: '', overridable: false },
  // Instance timezone for the "current time" stamped on dm user messages (prompts/events/user-prefix.md).
  // Empty = follow the system timezone (`resolveDefaultTimezone()`); read through `resolveInstanceTimezone()`.
  { key: 'locale.timezone', group: 'general', label: '时区', hint: '例如 Asia/Shanghai、UTC、America/New_York。用于确定 Bot 感知的当前时间；留空则跟随服务器系统时区。', type: 'string', default: '', overridable: false, format: 'timezone' },
  { key: 'ui.showThinking', group: 'general', label: '展示思考过程', hint: '是否在聊天中展示模型的思考过程。关闭后仅展示最终正文回复。', type: 'boolean', default: true, overridable: true },
  { key: 'ui.showTools', group: 'general', label: '展示工具调用', hint: '是否在聊天中显示工具执行的详细过程。关闭后界面更清爽，仅展示最终回复。', type: 'boolean', default: true, overridable: true },
  { key: 'runtime.maxTurns', group: 'limits', label: '单次回复工具调用上限', hint: '防止模型反复执行陷入死循环的安全上限；达到上限后会暂停并提示你确认是否继续。', type: 'int', default: 200, overridable: true, min: 1, max: 2000 },
  { key: 'runtime.taskTimeoutMin', group: 'limits', label: '单个任务最长运行时间', hint: '任务超过该时间后会自动停止，防止长时间卡死（默认 180 分钟）。', type: 'int', unit: 'min', default: 180, overridable: true, min: 1, max: 1440 },
  { key: 'runtime.concurrency', group: 'limits', label: '单个 Bot 同时执行任务数', hint: '每个 Bot 最多同时处理的任务数量（全局默认 6，可在各 Bot 设置中单独调整）。', type: 'int', default: DEFAULT_BOT_CONCURRENCY, overridable: true, min: 1, max: 16 },
  { key: 'runtime.maxDepth', group: 'limits', label: 'Bot 协作最大层级', hint: '限制 Bot 之间连续转交任务的最大层数，防止无限嵌套委派。', type: 'int', default: 3, overridable: false, min: 1, max: 10 },
  { key: 'runtime.maxBotMessageStreak', group: 'limits', label: 'Bot 连续传话最大次数', hint: '同一对 Bot 在 10 分钟窗口内、无真实用户新消息介入时最多连续传话的次数，防止来回客套陷入死循环（默认 4 次）。', type: 'int', default: 4, overridable: false, min: 1, max: 50 },
  // Swarm 默认预算与上限；设为 overridable 便于单 Bot 按场景覆写。
  { key: 'swarm.maxDepth', group: 'swarm', label: 'Swarm 最大分裂层级', hint: '允许的成员嵌套深度：1 = 仅协调者 → worker，2 = 协调者 → worker → 二级 worker（默认 2，范围 1–4）。', type: 'int', default: 2, overridable: true, min: 1, max: 4 },
  { key: 'swarm.maxChildrenPerMember', group: 'swarm', label: '单个成员最多下级数', hint: '单个 worker 允许直接拉起的存活下级数量上限，防止单个成员吃光房间名额（默认 6，范围 1–32）。', type: 'int', default: 6, overridable: true, min: 1, max: 32 },
  { key: 'swarm.maxMembers', group: 'swarm', label: 'Swarm 默认成员上限', hint: '每个 Swarm 允许同时存活的最大分身数量（休眠成员零开销；默认 48，范围 1–100）。', type: 'int', default: 48, overridable: true, min: 1, max: 100 },
  { key: 'swarm.maxConcurrent', group: 'swarm', label: 'Swarm 最大并发执行数', hint: '同一 Swarm 内最多同时运行的成员分身数，用于控制内存与模型并发限流（默认 8，范围 1–24）。', type: 'int', default: 8, overridable: true, min: 1, max: 24 },
  { key: 'swarm.maxAutoWakes', group: 'swarm', label: '无人工介入连续自动唤醒上限', hint: '成员之间连续自动 @ 唤醒达到该次数后自动暂停并弹决定卡；人工插话可重置计数（默认 160，范围 4–500）。', type: 'int', default: 160, overridable: true, min: 4, max: 500 },
  { key: 'swarm.maxBoardMessages', group: 'swarm', label: 'Swarm 消息板 Bot 发言上限', hint: '单个 Swarm 内成员与协调者累计在消息板发言的上限，超出后自动暂停等待拍板（默认 400，范围 10–2000）。', type: 'int', default: 400, overridable: true, min: 10, max: 2000 },
  { key: 'swarm.deadlineMin', group: 'swarm', label: 'Swarm 默认截止时长', hint: 'Swarm 从开启到自动暂停的最长持续时间（默认 180 分钟，范围 5–1440 分钟）。', type: 'int', unit: 'min', default: 180, overridable: true, min: 5, max: 1440 },
  { key: 'swarm.idleTimeoutMin', group: 'swarm', label: '成员与协调者空闲超时', hint: 'Swarm 成员与协调者单轮唤醒后连续无活动（无输出、工具调用或新条目）达到该时长即判定超时；期间有产出会自动续期（默认 30 分钟，范围 1–1440 分钟）。', type: 'int', unit: 'min', default: SWARM_IDLE_TIMEOUT_DEFAULT_MIN, overridable: true, min: 1, max: SWARM_MAX_IDLE_TIMEOUT_MIN },
  // Wall-clock limit of one shell tool call (R-a, C5-3). `bash`/`remote_bash` never had a default, so a
  // busy-spinning script waited forever (P0#1). Overridable: a bot that runs long builds can ask
  // for more without changing the global value every other bot inherits.
  { key: 'tools.bashTimeoutSec', group: 'limits', label: '命令默认超时时间（秒）', hint: '执行本地或远程命令未单独指定超时时间时使用此默认值，超时将自动终止执行。', type: 'int', default: 600, overridable: true, min: 1, max: 86400 },
  { key: 'compaction.enabled', group: 'context', label: '自动压缩对话记录', hint: '当对话较长时自动总结早期内容，避免超出模型记忆容量。', type: 'boolean', default: true, overridable: false },
  // Stored as raw tokens; the UI shows k tokens because of `unit: 'k'`.
  { key: 'compaction.triggerTokens', group: 'context', label: '触发压缩的长度阈值', hint: '默认 400k；对话内容累计达到该长度时自动整理压缩（最高不超过模型容量的 90%）。', type: 'int', unit: 'k', default: 400000, overridable: false, min: 8192, max: 2_000_000 },
  { key: 'compaction.keepRecentTokens', group: 'context', label: '压缩时保留近期对话长度', hint: '整理历史对话时，最近这部分原文内容会完整保留（默认 20000）。', type: 'int', default: 20000, overridable: false, min: 1000, max: 500_000 },
  { key: 'compaction.backgroundTokens', group: 'context', label: '后台提前整理阈值', hint: '在达到上限前提前这么多长度开始后台整理，减少等待感；填 0 表示关闭。', type: 'int', default: 16384, overridable: false, min: 0, max: 500_000 },
  // `uploads/` lifecycle (D115/D116). Global only: the directory is per bot but the ceiling is a disk budget,
  // and a per-bot override would make "how much room do I have" depend on which bot you asked.
  { key: 'uploads.retentionDays', group: 'data', label: '附件保留天数', hint: 'Bot 发送与用户上传的文件超过此天数后将自动清理，避免占用过多空间（1–365 天）。', type: 'int', unit: 'count', default: 30, overridable: false, min: 1, max: 365, outOfRange: 'reject' },
  { key: 'uploads.quotaMb', group: 'data', label: '附件总存储上限', hint: '所有 Bot 的附件文件总空间上限（MB），超出后将优先清理最早的文件（100–102400 MB）。', type: 'int', unit: 'count', default: 10240, overridable: false, min: 100, max: 102400, outOfRange: 'reject' },
  { key: 'uploads.botMaxFileMb', group: 'data', label: 'Bot 单个附件大小上限（MB）', hint: 'Bot 发送单个附件的最大体积（MB），默认 1024 MB（1 GB），范围 1–102400 MB；建议不超过附件总存储上限，否则可能触发自动清理。', type: 'int', unit: 'count', default: 1024, overridable: false, min: 1, max: 102400, outOfRange: 'reject' },
  { key: 'backup.dailyKeep', group: 'data', label: '每日备份保留份数', hint: '每日备份保留最近 N 份（默认 3 份，至少 1 份整数），只按份数清理、不按天数删除。下次备份成功后按新份数清理。', type: 'int', unit: 'count', default: DEFAULT_DAILY_BACKUP_KEEP, overridable: false, min: 1, outOfRange: 'reject', integerOnly: true },
  { key: 'backup.upgradeKeep', group: 'data', label: '升级备份保留份数', hint: '升级备份保留最近 N 份（默认 1 份，至少 1 份整数），只按份数清理。下次升级备份成功并通过校验后按新份数清理。', type: 'int', unit: 'count', default: DEFAULT_UPGRADE_BACKUP_KEEP, overridable: false, min: 1, outOfRange: 'reject', integerOnly: true },
  { key: 'security.autoMode', group: 'security', label: '风险分类自动模式', hint: '在标准安全级别下启用风险评估器，对需要确认的操作进一步区分低风险与高危调用。', type: 'boolean', default: false, overridable: true },
  // 浏览器能力开关：默认关闭，全局 only（revealSensitive 见第 21 轮，allowEval 见第 22 轮）。
  //
  // 为什么全局 only：这是「要不要把凭据明文交给 Bot」的实例级口径。Bot 拿到明文 Cookie 之后可以在**它自己**
  // 那台机器上用 curl / node / python 直接重发请求 —— 所以真正的门禁在这里，不在「有没有重放工具」。
  // 允许单 Bot 覆盖会让「用户以为关了、某个 Bot 却开着」成为可能，这个分叉不值得。
  { key: 'browser.revealSensitive', group: 'browser', label: '显示完整敏感信息', hint: '默认关闭：抓包里的 Cookie、Authorization 等显示为 [已隐藏]。打开后这些值以明文进入抓包结果与对话记录，Bot 可以据此在自己机器上重发请求；切换只影响之后的抓包，已进入对话记录的值无法撤回，建议用完立刻关掉。', type: 'boolean', default: false, overridable: false },
  { key: 'browser.allowEval', group: 'browser', label: '允许在页面内执行脚本', hint: '默认关闭：browser_eval 工具不注册，Bot 无法在页面内执行脚本。打开后 Bot 可在页面主世界执行任意脚本（读页面数据、改页面、以页面身份发请求），仍走平台既有的写入审批，审批卡展示完整脚本；已载入该工具的会话在关掉开关后再次调用会被拒并提示打开此开关。建议用完立刻关掉。', type: 'boolean', default: false, overridable: false },
];

const SPEC_BY_KEY = new Map(SETTINGS.map((spec) => [spec.key, spec]));

/** Old `compaction:` fields that stand in for a `keys` entry that has not been written yet. */
const LEGACY_COMPACTION_KEYS: Record<string, string> = {
  'compaction.enabled': 'enabled',
  'compaction.keepRecentTokens': 'keepRecentTokens',
  'compaction.backgroundTokens': 'backgroundTokens',
};

const TOKENS_PER_K = 1024;

/** On-disk shape of `<data>/settings.yaml`. The legacy `compaction` block is preserved untouched. */
interface SettingsFile {
  keys?: Record<string, unknown>;
  compaction?: Record<string, unknown>;
  [key: string]: unknown;
}

/** On-disk shape of `bot.yaml`. We only touch `overrides`; every other field is written back as-is. */
interface BotFile {
  overrides?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Both files are read on hot paths (every `resolveSettings` call — dispatch, thread instructions, scheduler,
 * uploads GC). The parse is cached by the file's own stamp (`file-cache.ts`) and the two writers below invalidate
 * the entry they replaced, so a saved — or hand-edited — `settings.yaml` / `bot.yaml` is visible to the next read
 * without a restart, exactly as before.
 *
 * What is cached is the parsed YAML, never a derived answer: `readGlobalState()` / `readBotOverrides()` still build
 * a fresh object per call, so no caller gets a shared mutable result.
 */
const settingsYaml = new FileStampCache<SettingsFile>((file) => readYaml<SettingsFile>(file, {}));
const botYamlFile = new FileStampCache<BotFile>((file) => readYaml<BotFile>(file, {}));

/** Cloned per read so no caller mutates the entry held by `settingsYaml`. */
function settingsFile(): SettingsFile {
  const parsed = settingsYaml.get(PATHS.settings);
  return parsed === undefined ? {} : structuredClone(parsed);
}

/** Drop the cached `bot.yaml` overrides view when another module rewrites `bot.yaml` directly. */
export function invalidateBotOverridesCache(botId: string): void {
  botYamlFile.invalidate(botFilePath(botId));
}

/**
 * Drop the cached `settings.yaml`.
 *
 * `compaction.ts` writes the same file (its legacy `compaction:` block) from a different module. Before this cache
 * existed every read re-parsed, so a foreign writer needed nothing; now it must say so, or the next read serves the
 * pre-write copy until the stamp happens to move. That is a correctness hole, not a performance one — the explicit
 * invalidation is the rule `file-cache.ts` documents, and every writer has to follow it.
 *
 * Exported rather than having `compaction.ts` reach for `settingsYaml`: the cache stays private here, and the one
 * supported way to write `settings.yaml` outside this module is `saveCompactionSettings()`.
 */
export function invalidateSettingsCache(): void {
  settingsYaml.invalidate(PATHS.settings);
}

// ------------------------------------------------------------------ schema helpers

export function getSpec(key: string): SettingSpec | undefined {
  return SPEC_BY_KEY.get(key);
}

function requireSpec(key: string): SettingSpec {
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) throw new Error(`未知设置项: ${key}`);
  return spec;
}

function isDefault(spec: SettingSpec, value: SettingValue): boolean {
  return value === spec.default;
}

/**
 * UI value for `unit: 'k'` specs (k tokens, unrounded so a round trip is lossless); everything else
 * is shown as stored. The caller decides how many decimals to display.
 */
export function toDisplayValue(spec: SettingSpec, value: number): number {
  return spec.unit === 'k' ? value / TOKENS_PER_K : value;
}

/** Turn a UI-entered value back into the stored raw value (`'k'` → tokens). */
export function fromDisplayValue(spec: SettingSpec, display: number): number {
  const value = spec.unit === 'k' ? display * TOKENS_PER_K : display;
  return Math.round(value);
}

/**
 * Validate one value against its spec. Ints are rounded and clamped into `min`/`max` (a spec may ask for a
 * rejection instead, `outOfRange: 'reject'`), booleans must be real booleans, enums must be one of `options`.
 * Anything unusable throws a message the API can show as-is.
 */
function coerceValue(spec: SettingSpec, raw: unknown): SettingValue {
  switch (spec.type) {
    case 'int': {
      const num =
        typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
      if (!Number.isFinite(num)) throw new Error(`${spec.label}（${spec.key}）需要是整数`);
      if (spec.integerOnly && !Number.isInteger(num)) {
        throw new Error(`${spec.label}（${spec.key}）需要是整数：收到 ${num}`);
      }
      const min = spec.min ?? Number.NEGATIVE_INFINITY;
      const max = spec.max ?? Number.POSITIVE_INFINITY;
      if (spec.outOfRange === 'reject' && (num < min || num > max)) {
        throw new Error(`${spec.label}（${spec.key}）需要是 ${spec.min ?? ''} 到 ${spec.max ?? ''} 之间的整数：收到 ${num}`);
      }
      return Math.min(max, Math.max(min, Math.round(num)));
    }
    case 'boolean': {
      if (typeof raw !== 'boolean') throw new Error(`${spec.label}（${spec.key}）需要是布尔值`);
      return raw;
    }
    case 'enum': {
      const values = (spec.options ?? []).map((option) => option.value);
      if (typeof raw !== 'string' || !values.includes(raw)) {
        throw new Error(`${spec.label}（${spec.key}）只能取 ${values.join(' / ')}`);
      }
      return raw;
    }
    case 'string': {
      if (typeof raw !== 'string') throw new Error(`${spec.label}（${spec.key}）需要是字符串`);
      if (spec.format === 'model-list' && raw !== '') {
        const refs = parseVisibleModels(raw);
        if (!refs) throw new Error(`${spec.label}需要是有效的模型列表`);
        return JSON.stringify([...refs].sort());
      }
      if (spec.format === 'timezone') {
        const trimmed = raw.trim();
        if (trimmed && !isValidTimezone(trimmed)) {
          throw new Error(`${spec.label}（${spec.key}）不是有效的时区名称：「${trimmed}」（示例：Asia/Shanghai、UTC、America/New_York）`);
        }
        return trimmed;
      }
      return raw;
    }
    default:
      throw new Error(`设置项 ${spec.key} 的类型未知`);
  }
}

// ------------------------------------------------------------------ path helpers

/** Read a dotted path, preferring the literal flat key so `keys: { 'runtime.maxTurns': 1 }` works. */
function lookup(root: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(root, key)) return root[key];
  let node: unknown = root;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/** Expand `'runtime.maxTurns'` into the nested `overrides` tree, creating parents as needed. */
function setPath(root: Record<string, unknown>, key: string, value: SettingValue): void {
  const parts = key.split('.');
  let node = root;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]] = value;
}

/** Remove a dotted path and every parent left empty, so no `runtime: {}` husks are written. */
function deletePath(root: Record<string, unknown>, key: string): void {
  const parts = key.split('.');
  const chain: Array<Record<string, unknown>> = [root];
  for (const part of parts.slice(0, -1)) {
    const next = chain[chain.length - 1][part];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return;
    chain.push(next as Record<string, unknown>);
  }
  delete chain[chain.length - 1][parts[parts.length - 1]];
  for (let i = chain.length - 1; i > 0; i -= 1) {
    if (Object.keys(chain[i]).length > 0) break;
    delete chain[i - 1][parts[i - 1]];
  }
}

// ------------------------------------------------------------------ global layer

/**
 * Effective global values plus which keys were actually stored. A stored value equal to the default
 * counts as unset: `writeGlobalSettings` never persists those, so the two stay consistent.
 */
function readGlobalState(): { values: Record<string, SettingValue>; explicit: Record<string, boolean> } {
  const file = settingsFile();
  const keys = file.keys && typeof file.keys === 'object' ? file.keys : {};
  const legacy = file.compaction && typeof file.compaction === 'object' ? file.compaction : {};
  const values: Record<string, SettingValue> = {};
  const explicit: Record<string, boolean> = {};
  for (const spec of SETTINGS) {
    let raw = lookup(keys, spec.key);
    if (raw === undefined || raw === null) {
      const legacyField = LEGACY_COMPACTION_KEYS[spec.key];
      if (legacyField) raw = legacy[legacyField];
    }
    if (raw === undefined || raw === null) {
      values[spec.key] = spec.default;
      explicit[spec.key] = false;
      continue;
    }
    try {
      const value = coerceValue(spec, raw);
      values[spec.key] = value;
      explicit[spec.key] = !isDefault(spec, value);
    } catch {
      // A hand-edited value that does not parse must not break anything: fall back to the default.
      values[spec.key] = spec.default;
      explicit[spec.key] = false;
    }
  }
  return { values, explicit };
}

/** Effective global settings: stored value, else legacy `compaction` field, else `default`. */
export function readGlobalSettings(): Record<string, SettingValue> {
  return readGlobalState().values;
}

export interface BackupRetentionCounts {
  dailyKeep: number;
  upgradeKeep: number;
  /** Warning messages for invalid stored values that fell back to the default (empty when all valid). */
  warnings: string[];
}

/** Remembers the last warned raw value per (file, key) so repeated reads warn once per distinct bad value. */
const backupKeepWarnedValues = new Map<string, string>();

function safeRawTag(raw: unknown): string {
  try {
    return JSON.stringify(raw) ?? String(raw);
  } catch {
    return String(raw);
  }
}

function backupKeepFromRaw(
  spec: SettingSpec,
  raw: unknown,
  warnKey: string,
  warnings: string[],
): number {
  if (raw === undefined || raw === null) return Number(spec.default);
  try {
    return Number(coerceValue(spec, raw));
  } catch {
    const value = Number(spec.default);
    const warning = `设置项 ${spec.key} 的值 ${safeRawTag(raw)} 不合法（需为 ≥ ${spec.min ?? 1} 的整数），已回落默认值 ${value}`;
    warnings.push(warning);
    if (backupKeepWarnedValues.get(warnKey) !== safeRawTag(raw)) {
      backupKeepWarnedValues.set(warnKey, safeRawTag(raw));
      log.warn(warning);
    }
    return value;
  }
}

/**
 * Daily and upgrade backup retention counts (`backup.dailyKeep` default 3, `backup.upgradeKeep` default 1).
 *
 * Pass `dataDir` to read `<dataDir>/settings.yaml` directly (used by the standalone upgrade subprocess and tests
 * where `PATHS.data` is not the target directory). Omit `dataDir` to use the process data directory's cached file.
 * Non-integer or `< 1` values (including hand-edited YAML) fall back to their default with a warning.
 */
export function readBackupRetentionCounts(dataDir?: string): BackupRetentionCounts {
  const dailySpec = getSpec('backup.dailyKeep')!;
  const upgradeSpec = getSpec('backup.upgradeKeep')!;
  const trimmedDir = dataDir?.trim();
  const filePath = trimmedDir ? path.join(path.resolve(trimmedDir), 'settings.yaml') : PATHS.settings;
  const file = trimmedDir
    ? readYaml<SettingsFile>(filePath, {})
    : settingsFile();
  const keys = file.keys && typeof file.keys === 'object' && !Array.isArray(file.keys) ? file.keys : {};
  const warnings: string[] = [];
  return {
    dailyKeep: backupKeepFromRaw(dailySpec, lookup(keys, dailySpec.key), `${filePath}:${dailySpec.key}`, warnings),
    upgradeKeep: backupKeepFromRaw(upgradeSpec, lookup(keys, upgradeSpec.key), `${filePath}:${upgradeSpec.key}`, warnings),
    warnings,
  };
}

/**
 * The instance timezone: `locale.timezone` when set (validated on write; a hand-edited bad value already fell
 * back to `''` in `readGlobalState`), else the system timezone. Read per call, so a change in the settings
 * screen applies to the next message without a restart.
 */
export function resolveInstanceTimezone(): string {
  const stored = readGlobalSettings()['locale.timezone'];
  return typeof stored === 'string' && stored.trim() ? stored.trim() : resolveDefaultTimezone();
}

/**
 * Max single-file size (in bytes) for bot outbound attachments (`send_file`), read from global setting
 * `uploads.botMaxFileMb` (default 1024 MB = 1 GB). Read per call so changes take effect without a restart.
 */
export function resolveBotMaxAttachmentBytes(): number {
  const mb = Number(readGlobalSettings()['uploads.botMaxFileMb']);
  const effectiveMb = Number.isFinite(mb) && mb >= 1 ? mb : 1024;
  return Math.round(effectiveMb) * 1024 * 1024;
}

/**
 * Patch the global layer. `null`/`undefined` resets a key to its default; a value equal to the
 * default is dropped instead of written, so `settings.yaml` only lists what was actually changed.
 * The legacy `compaction` block is left alone.
 */
export function writeGlobalSettings(patch: Record<string, unknown>): Record<string, SettingValue> {
  const file = settingsFile();
  const keys: Record<string, unknown> =
    file.keys && typeof file.keys === 'object' && !Array.isArray(file.keys) ? { ...file.keys } : {};

  for (const [key, raw] of Object.entries(patch)) {
    const spec = SETTINGS.find((s) => s.key === key);
    if (!spec) continue; // 显式忽略未注册 key（如旧前端残留的 bot.primary），不抛错也不破坏其他设置项
    if (raw === null || raw === undefined) {
      delete keys[key];
      continue;
    }
    const value = coerceValue(spec, raw);
    if (isDefault(spec, value)) delete keys[key];
    else keys[key] = value;
  }

  // Anything left equal to its default (hand edit, or a value that became the default) is dropped too.
  for (const spec of SETTINGS) {
    const stored = keys[spec.key];
    if (stored === undefined) continue;
    try {
      if (isDefault(spec, coerceValue(spec, stored))) delete keys[spec.key];
    } catch {
      delete keys[spec.key];
    }
  }

  const next: SettingsFile = { ...file };
  if (Object.keys(keys).length > 0) next.keys = keys;
  else delete next.keys;
  writeYaml(PATHS.settings, next);
  settingsYaml.invalidate(PATHS.settings);
  return readGlobalSettings();
}

// ------------------------------------------------------------------ per-model compaction

/** Same bounds as `compaction.triggerTokens`; a row outside them is dirty and ignored/refused. */
const MODEL_TRIGGER_MIN = 8192;
const MODEL_TRIGGER_MAX = 2_000_000;

/**
 * The per-model table lives at the top level of `settings.yaml`, beside `keys`:
 * `modelCompaction: { "magpie/remote-magpie/opencode-go/…": 600000 }`.
 * A model's own row beats the global `compaction.triggerTokens`; the window cap is applied later.
 */
function modelCompactionTable(file: SettingsFile): Record<string, unknown> {
  const table = file.modelCompaction;
  return table && typeof table === 'object' && !Array.isArray(table) ? (table as Record<string, unknown>) : {};
}

/** `<provider>/<modelId>`, exactly as the harness keys its own `modelOverrides`. */
function checkModelKey(modelKey: string): string {
  const key = modelKey.trim();
  if (!key.includes('/')) throw new Error(`模型 key 需要形如 "<provider>/<modelId>"：${modelKey}`);
  return key;
}

function checkModelTrigger(value: unknown, modelKey: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < MODEL_TRIGGER_MIN || parsed > MODEL_TRIGGER_MAX) {
    throw new Error(`${modelKey} 的压缩阈值需要是 ${MODEL_TRIGGER_MIN} 到 ${MODEL_TRIGGER_MAX} 的整数`);
  }
  return parsed;
}

/** The table, cleaned: a hand-edited row that does not parse is dropped instead of breaking compaction. */
export function readModelCompaction(): Record<string, number> {
  const file = settingsFile();
  const out: Record<string, number> = {};
  for (const [rawKey, value] of Object.entries(modelCompactionTable(file))) {
    const key = rawKey.trim();
    if (!key.includes('/')) continue;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < MODEL_TRIGGER_MIN || parsed > MODEL_TRIGGER_MAX) continue;
    out[key] = parsed;
  }
  return out;
}

/** Patch the table; a `null` value deletes that model's row. Returns the whole table afterwards. */
export function writeModelCompaction(patch: Record<string, number | null>): Record<string, number> {
  const file = settingsFile();
  const table: Record<string, unknown> = { ...modelCompactionTable(file) };
  for (const [rawKey, value] of Object.entries(patch)) {
    const key = checkModelKey(rawKey);
    if (value === null || value === undefined) {
      delete table[key];
      continue;
    }
    table[key] = checkModelTrigger(value, key);
  }
  const next: SettingsFile = { ...file };
  if (Object.keys(table).length > 0) next.modelCompaction = table;
  else delete next.modelCompaction;
  writeYaml(PATHS.settings, next);
  settingsYaml.invalidate(PATHS.settings);
  return readModelCompaction();
}

/** The trigger one model actually uses: its own row, else the global `compaction.triggerTokens`. */
export function triggerTokensForModel(modelKey: string): number {
  const own = readModelCompaction()[modelKey.trim()];
  if (own !== undefined) return own;
  const fallback = Number(readGlobalSettings()['compaction.triggerTokens']);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 400_000;
}

// ------------------------------------------------------------------ bot layer

function botFilePath(botId: string): string {
  return path.join(botDir(botId), 'bot.yaml');
}

/**
 * Raw `bot.yaml` contents, or `undefined` when the bot does not exist.
 *
 * A copy, because `writeBotOverrides` edits the `overrides` tree of what it gets back.
 */
function readBotFileRaw(botId: string): BotFile | undefined {
  const parsed = botYamlFile.get(botFilePath(botId));
  return parsed === undefined ? undefined : structuredClone(parsed);
}

/**
 * One bot's overrides, flattened to `key -> value`. Unknown keys, non-overridable keys and values
 * that do not parse are skipped: a hand-edited `bot.yaml` must never break a bot.
 */
export function readBotOverrides(botId: string): Record<string, SettingValue> {
  const file = readBotFileRaw(botId);
  if (!file) return {};
  const raw = file.overrides && typeof file.overrides === 'object' && !Array.isArray(file.overrides) ? file.overrides : {};
  const out: Record<string, SettingValue> = {};
  for (const spec of SETTINGS) {
    if (!spec.overridable) continue;
    const value = lookup(raw as Record<string, unknown>, spec.key);
    if (value === undefined || value === null) continue;
    try {
      out[spec.key] = coerceValue(spec, value);
    } catch {
      /* ignore the bad field */
    }
  }
  return out;
}

/**
 * Patch one bot's overrides. `null` removes a single override, `{}` clears them all. Values equal to
 * the default are kept on purpose: a bot may pin the default while the global layer moved elsewhere.
 * Throws for an unknown bot, an unknown key, and any key whose spec is not `overridable`.
 */
export function writeBotOverrides(botId: string, patch: Record<string, unknown>): Record<string, SettingValue> {
  const file = readBotFileRaw(botId);
  if (!file) throw new Error(`未知 Bot: ${botId}`);
  const existing = file.overrides;
  const overrides: Record<string, unknown> =
    existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};

  // `{}` means "clear everything", so an empty patch starts from scratch.
  if (Object.keys(patch).length === 0) {
    for (const key of Object.keys(overrides)) delete overrides[key];
  }

  for (const [key, raw] of Object.entries(patch)) {
    const spec = requireSpec(key);
    if (!spec.overridable) throw new Error(`${spec.label}（${key}）是全局设置，不允许 Bot 覆盖`);
    if (raw === null || raw === undefined) {
      deletePath(overrides, key);
      continue;
    }
    setPath(overrides, key, coerceValue(spec, raw));
  }

  const next: BotFile = { ...file };
  if (Object.keys(overrides).length > 0) next.overrides = overrides;
  else delete next.overrides;
  const target = botFilePath(botId);
  writeYaml(target, next);
  // Explicit, not just "the stamp moved": `saveBot` (store.ts) is a different module, and a same-millisecond
  // re-read must never see the version this write replaced.
  botYamlFile.invalidate(target);
  return readBotOverrides(botId);
}

// ------------------------------------------------------------------ resolution

/**
 * Effective settings for a bot (or for the platform when `botId` is omitted): default → global →
 * bot. `sources` says which layer won each key, so the UI can label inherited values.
 */
export function resolveSettings(botId?: string): {
  values: Record<string, SettingValue>;
  overrides: Record<string, SettingValue>;
  defaults: Record<string, SettingValue>;
  sources: Record<string, SettingSource>;
} {
  const global = readGlobalState();
  const overrides = botId ? readBotOverrides(botId) : {};
  const values: Record<string, SettingValue> = {};
  const sources: Record<string, SettingSource> = {};
  for (const spec of SETTINGS) {
    if (Object.prototype.hasOwnProperty.call(overrides, spec.key)) {
      values[spec.key] = overrides[spec.key];
      sources[spec.key] = 'bot';
    } else if (global.explicit[spec.key]) {
      values[spec.key] = global.values[spec.key];
      sources[spec.key] = 'global';
    } else {
      values[spec.key] = spec.default;
      sources[spec.key] = 'default';
    }
  }
  return { values, overrides, defaults: global.values, sources };
}
