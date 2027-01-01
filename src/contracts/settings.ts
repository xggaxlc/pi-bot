
/** Settings panel tabs. Every spec belongs to exactly one group. */
/**
 * `browser` 是给「设置 → 浏览器」页里的能力开关用的：那一页由 `BrowserCapabilityCard` 自己渲染
 * （与安全页一样，不走 schema 驱动的通用列表），group 只用来给这些键归类。
 */
export type SettingsGroup = 'general' | 'context' | 'limits' | 'swarm' | 'security' | 'data' | 'about' | 'providers' | 'browser';

export type SettingValue = number | boolean | string;

export type SettingSource = 'default' | 'global' | 'bot';

export interface SettingSpec {
  /** Dotted path, e.g. `runtime.maxTurns`. Also the key in the global `keys` map. */
  key: string;
  group: SettingsGroup;
  label: string;
  /** One line shown under the label in the UI. */
  hint?: string;
  type: 'int' | 'boolean' | 'string' | 'enum';
  /** `'k'` means the UI shows k tokens (1024) while the stored value is raw tokens. */
  unit?: 'k' | 'min' | 'count' | '';
  default: SettingValue;
  /** Whether a bot may set its own value. */
  overridable: boolean;
  min?: number;
  max?: number;
  /** Allowed values when `type === 'enum'`. */
  options?: Array<{ value: string; label: string }>;
  /**
   * What an int outside `min`/`max` means. Default `'clamp'`. `'reject'` makes the API answer 400 instead.
   */
  outOfRange?: 'clamp' | 'reject';
  /** When true, non-integer numbers are rejected instead of rounded (for `type: 'int'`). */
  integerOnly?: boolean;
  /** Validation for specialized string controls. */
  format?: 'timezone' | 'model-list';
}

/**
 * Validate an `int` setting value against its spec: integers are accepted when finite and within `min`/`max`
 * (`outOfRange: 'reject'` rejects out-of-range numbers, otherwise they are clamped; non-integers are rounded
 * unless `integerOnly` is set). Pure and free of config dependencies, shared by API writes and offline readers.
 */
export function coerceIntSettingValue(spec: SettingSpec, raw: unknown): number {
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

export interface CompactionPolicy {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
}

/** `GET /api/settings` / `PUT /api/settings` 的响应。 */
export interface SettingsPayload {
  schema: SettingSpec[];
  values: Record<string, SettingValue>;
  defaults?: Record<string, SettingValue>;
  sources: Record<string, SettingSource>;
  /** 按模型覆盖的压缩阈值，key 是 `<provider>/<modelId>`，值是 token 数。 */
  modelCompaction: Record<string, number>;
}

/** `GET /api/bots/:id/settings` / `PUT /api/bots/:id/settings` 的响应。 */
export interface BotSettingsPayload {
  schema: SettingSpec[];
  values: Record<string, SettingValue>;
  overrides: Record<string, SettingValue>;
  defaults?: Record<string, SettingValue>;
  sources: Record<string, SettingSource>;
}

/** `GET /api/uploads/usage`：`bots/<id>/uploads` 的只读占用统计（D116）。 */
export interface UploadsUsagePayload {
  bots: Array<{ botId: string; files: number; bytes: number }>;
  totalFiles: number;
  totalBytes: number;
  quotaMb: number;
  quotaBytes: number;
  retentionDays: number;
  /** 回收站（P-e 后半 / D180）：从 `uploads/` 移出来、还没物理删的文件数与字节数。 */
  trashFiles: number;
  trashBytes: number;
  /** 回收站留多少天（到期才物理删）。 */
  trashRetentionDays: number;
}

/** `GET /api/system/backup`（G-5 / D152）：最近一次每日备份。`at` 是最后一次**成功**的时间。 */
export interface BackupStatusPayload {
  at: number | null;
  ok: boolean | null;
  attemptAt: number | null;
  includesUploads: boolean | null;
  uploadsOmittedReason?: 'quota' | 'archive_cap' | 'degraded' | null;
  note: string | null;
  /** Why the latest attempt did not produce a backup (`insufficient_space` = skipped before writing). */
  errorCode?: 'backup_failed' | 'insufficient_space' | null;
  /** Byte numbers for `insufficient_space` (current free, required, and max free after cleanup) for localized UI rendering. */
  space?: { requiredBytes: number; freeBytes: number; maxFreeAfterCleanup: number } | null;
  retention: { keep: number };
}

/** `GET /api/trash` 的一行。**没有绝对路径**：只有目录名、Bot id 和删除时间。 */
export interface TrashEntryPayload {
  dirname: string;
  botId: string;
  deletedAt: number;
  /** 这个 id 又被占了：不能恢复，前端直接禁用按钮。 */
  idTaken: boolean;
}

export interface TrashPayload {
  entries: TrashEntryPayload[];
  retentionDays: number;
}

/**
 * Capabilities are what a tool needs, not which tools a bot has. A plugin says "I need shell";
 * the policy says whether that is allowed, needs approval, or is forbidden.
 */
export type Capability =
  | 'fs.read.inside'
  | 'fs.read.outside'
  | 'fs.write.inside'
  | 'fs.write.outside'
  | 'shell'
  | 'shell.dangerous'
  | 'network'
  | 'bot.message'
  | 'memory.write.user'
  | 'platform.write'
  | 'acp.delegate'
  | 'skill.promote'
  | 'extension.manage'
  | 'extension.tool.read'
  | 'extension.tool.write';

export type Decision = 'allow' | 'ask' | 'deny';

export type SecurityPreset = 'readonly' | 'strict' | 'standard' | 'open';

export type BackgroundApprovalPolicy = 'auto_allow' | 'ask' | 'deny';

export interface SecurityPolicy {
  preset: SecurityPreset;
  /** 后台会话（分身 / 工单 / 定时任务）遇到非硬性拒绝的 `ask` 操作时的处理方式；默认 `'auto_allow'`。 */
  backgroundApproval?: BackgroundApprovalPolicy;
}

/** A bot's own override: preset override, everything else inherited. */
export interface SecurityOverride {
  preset?: SecurityPreset;
  rules?: Partial<Record<Capability, Decision>>;
}

export interface SecurityPayload {
  policy: SecurityPolicy;
  effective: {
    preset: SecurityPreset;
    rules: Record<Capability, Decision>;
    dangerousPatterns: string[];
  };
  presets: Record<SecurityPreset, Record<Capability, Decision>>;
}
