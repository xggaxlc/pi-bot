/**
 * 「Bot 目录被谁占着」这份数据的唯一形状（规格 §2.4）。
 *
 * 这里不 import 任何东西：前端 `web/src/lib/botData.ts` 的 `BotDirLocker` 与本文件逐字同形，两边的
 * 字段名一旦漂开，409 的 lockers 在前端就成了一眼看不懂的 JSON。
 */

export type BotDirLockerKind = 'platform' | 'external' | 'possible' | 'self';

/** `handle`（文件句柄）> `cwd`（工作目录）> `command-line`（只是命令行里出现了这个路径）。 */
export type BotDirLockerReason = 'handle' | 'cwd' | 'command-line';

/**
 * 前端唯一会看到的一种「占用者」。
 *
 * 刻意**不含** `commandLine` / `exePath` / `cwd`：这几项会带 token、用户名与安装路径，而界面从来没有渲染过
 * 它们；扫描报告里的命令行只在服务端用于边界复核（`commandLineMentionsDir`），`cwd` 只在服务端用于
 * `isPathInside` 复核，都不随 409 / GET 下发。
 */
export interface BotDirLocker {
  pid: number;
  /** `Code.exe` / `mcode.exe` / `pi-bot`。 */
  name: string;
  /** ISO 8601。 */
  startedAt?: string;
  kind: BotDirLockerKind;
  reason: BotDirLockerReason;
  /** 相对 bot 目录，最多 5 个。 */
  files: string[];
  /** `kind === 'self'`、`pid <= 4`、自身祖先链 → false。 */
  canKill: boolean;
  note?: string;
}

export interface BotDirLockScan {
  /** false = 这个平台/环境没法枚举（非 Windows、找不到 PowerShell、脚本超时）。 */
  supported: boolean;
  lockers: BotDirLocker[];
  /** 文件枚举没扫全（或 RM 注册提前停止）：列表可能不是全部占用者。 */
  truncated: boolean;
  error: string | null;
  scannedAt: number;
}

export interface KillLockerFailure {
  pid: number;
  message: string;
}

export interface KillLockersResult {
  ok: boolean;
  killed: number[];
  failed: KillLockerFailure[];
}

/**
 * 平台自己记着的 ACP 会话（`WarmSessionPool` 里 cwd 落在这个目录下的那些）。
 *
 * 放在这里而不是 import `acp/process-pool.js`：`delete-lockers` 只认这四个字段，ACP 侧改动不必牵动本模块，
 * 两边是结构兼容而不是类型依赖。
 */
export interface PlatformSessionLocker {
  pid: number;
  cwd: string;
  agentId: string;
  sessionId: string;
}

/** `scan.ps1` 写出来的 JSON 里的一条进程（Node 只信这个形状，其它一律当解析失败）。 */
export interface ScanReportProcess {
  pid: number;
  parentPid?: number;
  name?: string;
  /** 只在服务端用于边界复核，不进 API 响应。 */
  commandLine?: string;
  /**
   * 进程的工作目录（`scan.ps1` 从 PEB 读到、已展开成 8.3 长路径）。只在服务端用于 `isPathInside` 复核：
   * 兄弟目录 / `..` 逃出都不算，不进 `BotDirLocker` / API 响应。
   */
  cwd?: string;
  startedAt?: string;
  /** `handle` / `cwd` / `command-line`，脚本自己给的证据种类。 */
  reasons?: string[];
  /** 相对 bot 目录。 */
  files?: string[];
}

/** `scan.ps1` 的输出文件。`ok:false` 时 `error` 是人话，Node 不把它当 500。 */
export interface ScanReport {
  ok: boolean;
  error?: string | null;
  /** `scan.ps1` 回报的展开后目标目录（8.3 长路径）；只在服务端复核 cwd 时用，不下发。 */
  dir?: string;
  truncated?: boolean;
  /** 含 `-SelfPid` 自己，用于「祖先链永不 kill」。 */
  ancestors?: number[];
  processes?: ScanReportProcess[];
}

/**
 * `rename` 的三种结局。`locked` 是 Windows 上才可能出现的分支（其它平台/其它错误码一律走 `failed`，
 * 路由据此维持今天的 500 文案）。
 */
export type BotDirRenameOutcome =
  | { ok: true }
  | {
      ok: false;
      kind: 'locked';
      code: 'bot_dir_locked';
      error: string;
      detail: string;
      lockers: BotDirLocker[];
      truncated: boolean;
      scanError?: string;
    }
  | { ok: false; kind: 'failed'; error: unknown };

/** `POST /dir-lockers/kill` 的 `pids` 不合规：路由翻成 400 `invalid_pids`。 */
export class InvalidKillPidsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidKillPidsError';
  }
}
