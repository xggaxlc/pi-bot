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
   * 本机命令沙箱（D233）。三选一，天然互斥：
   * - `auto`（缺省，不写）：能起就用；起不来只清洗环境变量 + 命令文本里的硬禁区拦截，并在网页上告警。
   * - `required`：必须有沙箱；起不来时本机 `bash` 直接拒绝执行，不退回命令文本拦截。
   * - `off`：关掉（排障用）。
   * `security.yaml` 在硬禁区里，Bot 的工具改不了，只能网页设置页或人工改。旧写法 `sandbox: false` 读作 `off`。
   */
  sandbox?: SandboxMode;
}

export type SandboxMode = 'auto' | 'required' | 'off';

/**
 * 起不来的原因分类（D233 补充）：
 * `missing` 没有 bwrap；`bundled-invalid` 自带的 bwrap 校验失败；`apparmor` Ubuntu 23.10+ 的 AppArmor 不让建 user namespace；
 * `container` 跑在容器里；`userns-disabled` 内核关了非特权 user namespace；`unsupported` 平台不支持；`other` 其他。
 */
export type SandboxProblem = 'missing' | 'bundled-invalid' | 'apparmor' | 'container' | 'userns-disabled' | 'unsupported' | 'other';

/** 一条修复步骤：说明 + 可直接复制的命令（可选）。 */
export interface SandboxFixStep {
  title: string;
  commands?: string;
  note?: string;
}

export interface SandboxFix {
  summary: string;
  steps: SandboxFixStep[];
  /** 参考资料（官方文档等）。 */
  links?: string[];
}

/** 本机命令沙箱的现状（D233），`GET /api/security` 附带，只读。 */
export interface SandboxStatus {
  /** `security.yaml` 的模式。 */
  mode: SandboxMode;
  /** `mode !== 'off'`。 */
  enabled: boolean;
  /** 这台机器能不能起沙箱（最近一次真跑探测的结果）。 */
  available: boolean;
  /** `required` 且起不来：本机 bash 现在全部拒绝执行。 */
  blocking: boolean;
  kind?: 'bwrap' | 'seatbelt';
  /** bwrap 用的是系统的还是自带的。 */
  source?: 'system' | 'bundled';
  /** 实际用的（或探测失败的）二进制路径。 */
  bin?: string;
  /** 不可用时的分类与原文。 */
  problem?: SandboxProblem;
  reason?: string;
  /** 不可用时的修复办法。 */
  fix?: SandboxFix;
  /** 这次探测的时间（毫秒时间戳）。 */
  checkedAt?: number;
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
