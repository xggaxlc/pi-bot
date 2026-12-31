import type { AcpAgentStatus } from './acp.js';
import type { BotConfig, BotGroup, BotTemplateSummary, ModelInfo } from './bot.js';
import type { ScheduledTask } from './schedule.js';
import type { CompactionPolicy, SecurityPolicy, SettingValue } from './settings.js';

export interface SystemVersionInfo {
  version: string;
  commit: string;
  nodeVersion: string;
  uptime: number;
  uptimeFormatted: string;
  dataDir: string;
  platform: string;
  arch: string;
  pid: number;
  port: number;
  startedAt?: number;
}

export interface SystemChangelogResponse {
  changelogText: string;
}

export interface UnpublishedMasterInfo {
  available: boolean;
  commitsBehind: number;
  commit: string;
  commitMessage?: string;
  version: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  currentCommit: string;
  currentCommitMessage?: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitMessage?: string;
  hasUpdate: boolean;
  commitsBehind: number;
  changelog: string[];
  isGitRepo?: boolean;
  error?: string;
  channel?: 'stable' | 'branch';
  targetRef?: string;
  latestTag?: string | null;
  aheadOfLatestRelease?: boolean;
  /** HEAD 已包含比较目标（最新发版 tag / 分支尖）外加未发布提交：无更新，也不该报错。 */
  aheadOfTarget?: boolean;
  /** 无更新时给用户看的一句话（稳定通道说「发版」，分支通道只说「已是最新 <ref>」）。 */
  notice?: string;
  changelogText?: string;
  unpublishedMaster?: UnpublishedMasterInfo;
}

export type InFlightKind = 'task' | 'subagent' | 'schedule' | 'turn' | 'runtime';

/** 一件会被升级重启打断的工作（`runUpgrade()` 的在途检查，P-h / D138）。 */
export interface UpgradeInFlightItem {
  /** 用户能操作的 id：工单 id、分身 run id、定时运行 id，或 harness 任务 id。 */
  id: string;
  runtimeTaskId?: string;
  type: InFlightKind;
  /** `type` 的中文名（任务 / 分身 / 定时运行 / 对话回合 / 运行时任务）。 */
  label: string;
  /** harness 状态：running / waiting / sleeping / pending / completing。 */
  status: string;
  botId: string | null;
  botName: string | null;
  title: string;
  createdAt: number | null;
}

export interface UpgradeResult {
  ok: boolean;
  message: string;
  version?: string;
  /** 运行这条流水线的进程；下一次请求用它区分「还在跑」与「已经死了」。 */
  pid?: number;
  /** 长命令（`npm ci`）期间的心跳时间戳：前端用它区分「报告不动」与「进程真的卡死了」。 */
  heartbeatAt?: number;
  current?: string;
  startedAt?: number;
  finishedAt?: number;
  fromCommit?: string;
  toCommit?: string;
  /** 被拒时的在途清单：`ok:false` + `inFlight.blocked:true`，清单可能被截到 20 条（`total` 是真实总数）；读失败放行时也会带 `error`。 */
  inFlight?: {
    blocked: boolean;
    total: number;
    items: UpgradeInFlightItem[];
    message: string;
    error?: string;
  };
  /** 已经走过的步骤，`step` 是稳定 id（preflight / backup / verify / pull / deps / typecheck / build / sync / restart / probe / rollback）。 */
  steps?: {
    step: string;
    ok: boolean;
    message: string;
    startedAt?: number;
    finishedAt?: number;
    durationMs?: number;
  }[];
  /** 当前正在执行的步骤及其开始时间（含后台并行的 `verify`），供界面实时计时。 */
  runningSteps?: { step: string; startedAt: number }[];
  /** 最近一次升级日志的文件名（仅 basename，不含路径）。 */
  logFile?: string;
  finished?: boolean;
  backup?: {
    dir: string;
    files: { target: string; file: string; bytes: number }[];
    removed: string[];
    kept: number;
  };
  rollback?: { attempted: boolean; ok: boolean; commit: string; restored: string[]; message: string };
}

export interface UpgradeStatusResponse {
  report: UpgradeResult | null;
}

export interface UpgradeLogResponse {
  ok: boolean;
  /** 日志文件名（仅 basename，不含路径）。 */
  logFile: string | null;
  content: string;
  truncated: boolean;
  bytes: number;
  error?: string;
}

/** 看板行说的那种工作。与 `InFlightKind` 的前三种同义。 */
export type StaleWorkKind = 'task' | 'subagent' | 'schedule';

export type StaleRunningReason = 'no_runtime_task' | 'runtime_missing' | 'runtime_blocked' | 'sleep_overdue';

/**
 * 一条「看板说在跑、但已经没人能推进」的行（G-31，`GET /api/system/stale-work`）。
 */
export interface StaleRunningItem {
  kind: StaleWorkKind;
  id: string;
  title: string;
  botId: string;
  botName: string | null;
  runtimeTaskId: string | null;
  /** 行的最后一次看板写入（定时运行是 `started_at`）。 */
  at: number;
  /** `checkedAt - at`：多久没动过了。 */
  ageMs: number;
  status: 'running';
  reason: StaleRunningReason;
  /** 一句人话证据，面板直接显示（不含路径 / 栈）。 */
  detail: string;
  /** 怎么清（与回滚闸门同一句）。 */
  action: string;
}

export type StaleWorkItem = StaleRunningItem;

/** `GET /api/system/stale-work` 的正文；`ok:false` 是「这次没查成」，不是「没有」。 */
export interface StaleRunningReport {
  /** `false` = 这次没查成，`total` 的 0 不代表「没有」。 */
  ok: boolean;
  /** 这一轮的时钟；`null` 只在进程刚起来、第一轮还没跑过时出现（「还没查」）。 */
  checkedAt: number | null;
  /** 候选行的年龄下界（`STALE_RUNNING_MIN_AGE_MS`）。 */
  minAgeMs: number;
  /** 判定的条数（可能多于 `items.length`）。 */
  total: number;
  /** 候选行读满了一页，可能还有更多。 */
  truncated: boolean;
  items: StaleRunningItem[];
  error?: string;
}

export type StaleWorkReport = StaleRunningReport;

export interface BootstrapData {
  version?: string;
  auth?: {
    enabled: boolean;
  };
  bots: BotConfig[];
  groups: BotGroup[];
  templates: BotTemplateSummary[];
  models: ModelInfo[];
  settings?: {
    compaction?: CompactionPolicy;
    values?: Record<string, SettingValue>;
    security?: SecurityPolicy;
  };
  statuses: Record<string, string>;
  /** 每个 Bot 当前活跃 DM 会话 id（供前端跳过首屏 `GET /api/threads?botId=` 串行 RTT）。 */
  dmConversationIds?: Record<string, string>;
  schedules?: ScheduledTask[];
  acpAgents?: AcpAgentStatus[];
  defaultTimezone?: string;
}
