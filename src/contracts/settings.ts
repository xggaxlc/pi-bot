/** Settings panel tabs. Every spec belongs to exactly one group. */
export type SettingsGroup = 'general' | 'context' | 'limits' | 'security' | 'data' | 'about';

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
  /** Extra check for `type: 'string'`. `'timezone'`: empty, or a valid IANA name (bad names answer 400). */
  format?: 'timezone';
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
  note: string | null;
  retention: { keep: number; keepDays: number };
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
  | 'skill.promote';

export type Decision = 'allow' | 'ask' | 'deny';

export type SecurityPreset = 'strict' | 'standard' | 'open';

export interface SecurityPolicy {
  preset: SecurityPreset;
  /**
   * 本机命令沙箱（D233）。缺省 = 开；只有写成 `false` 才关，用于排障。`security.yaml` 在硬禁区里，Bot 的工具
   * 改不了它，只能网页设置页或人工改。
   */
  sandbox?: boolean;
}

/** 本机命令沙箱的现状（D233），`GET /api/security` 附带，只读。 */
export interface SandboxStatus {
  /** `security.yaml` 的开关。 */
  enabled: boolean;
  /** 这台机器能不能起沙箱。 */
  available: boolean;
  kind?: 'bwrap' | 'seatbelt';
  /** 不可用时的原因。 */
  reason?: string;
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
  sandbox?: SandboxStatus;
}
