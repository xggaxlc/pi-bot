/**
 * 「Bot 目录被占用」这条链路的唯一入口（规格 §3 的 `service.ts`）。
 *
 * 路由与平台工具都只跟这个对象说话，**不自己判 `process.platform`、不自己认 `EPERM`**：这样「哪种错误算
 * 占用」「这个平台支不支持枚举」「失败后要不要等 500ms 重试一次」这三件事只有一份实现，Linux 上的路由单测
 * 也能把 deps 换成 `platform:'win32'` + 假扫描，把 409 那条分支钉住。
 *
 * deps 是**可替换的字段**（不是构造后锁死）：单测直接
 * `botDirLockers.deps = { ...botDirLockers.deps, platform: 'win32', runPowerShellScan: fake }`。
 */
import { botDir } from '../../config.js';
import { createLogger } from '../../log.js';
import {
  isProcessAlive,
  killBotDirLockers,
  parseKillPids,
  taskkillProcessTree,
  type KillDeps,
} from './kill.js';
import { listPlatformSessionsUnderDir } from './release.js';
import {
  scanBotDirLockers,
  runPowerShellScan,
  DIR_LOCKERS_KILL_UNSUPPORTED_MESSAGE,
  type PowerShellScanRunner,
  type ScanDeps,
} from './scan.js';
import {
  InvalidKillPidsError,
  type BotDirLocker,
  type BotDirLockScan,
  type BotDirRenameOutcome,
  type KillLockersResult,
  type PlatformSessionLocker,
} from './types.js';

const log = createLogger('bot-dir-lockers');

/** 目录 rename 的「占用类」错误码（规格 §2.1）。其它错误码维持今天的 500。 */
export const LOCKED_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * 先等这么久再重试一次 rename：杀毒扫描、索引器、刚退出的编辑器常常只是几百毫秒的临时占用，
 * 让用户为一个已经自己消失的锁去勾选进程是最差的体验。
 */
export const LOCK_RETRY_DELAY_MS = 500;

export { DIR_LOCKERS_KILL_UNSUPPORTED_MESSAGE };

export interface BotDirLockersDeps {
  platform: NodeJS.Platform;
  botDir: (botId: string) => string;
  runPowerShellScan: PowerShellScanRunner;
  getPlatformSessionLockers: (dir: string) => Promise<PlatformSessionLocker[]>;
  killProcessTree: (pid: number) => Promise<boolean>;
  isAlive: (pid: number) => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** `process.pid`：扫描与结束都要拿它挡「结束自己」。可注入只为让单测不必猜真 pid。 */
  selfPid: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function defaultDeps(): BotDirLockersDeps {
  return {
    platform: process.platform,
    botDir,
    runPowerShellScan,
    getPlatformSessionLockers: listPlatformSessionsUnderDir,
    killProcessTree: taskkillProcessTree,
    isAlive: isProcessAlive,
    now: Date.now,
    sleep: defaultSleep,
    selfPid: process.pid,
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 409 的 `error` 文案（规格 §2.1）：扫到人就报数，扫不到人就说下一步该关什么。 */
export function lockedMessage(lockerCount: number): string {
  if (lockerCount > 0) {
    return `删除失败：Bot 目录被 ${lockerCount} 个进程占用。结束它们后可以继续删除。`;
  }
  return '删除失败：Bot 目录被占用，但没能确定是哪个进程。可能是终端或资源管理器停在这个目录、杀毒软件正在扫描，或目录权限不允许。';
}

/** 平台工具（`bots.delete`）那条路径用的可读 message：没有网页的勾选框，得把 pid 直接写出来。 */
export function lockedMessageForTool(info: { lockers: BotDirLocker[] }): string {
  if (info.lockers.length === 0) {
    return `${lockedMessage(0)}可以关闭停在这个目录的终端 / 资源管理器或杀毒软件后重试。`;
  }
  const list = info.lockers
    .slice(0, 5)
    .map((locker) => `${locker.name}（pid ${locker.pid}）`)
    .join('、');
  const more = info.lockers.length > 5 ? ` 等 ${info.lockers.length} 个进程` : '';
  return `删除失败：Bot 目录被 ${info.lockers.length} 个进程占用。占用者：${list}${more}。关闭它们后重试，或在网页的删除弹窗里结束这些进程。`;
}

export class BotDirLockersService {
  /** 单测直接整体替换（见文件头注）。 */
  deps: BotDirLockersDeps;

  constructor(overrides: Partial<BotDirLockersDeps> = {}) {
    this.deps = { ...defaultDeps(), ...overrides };
  }

  private scanDeps(): ScanDeps {
    return {
      platform: this.deps.platform,
      runPowerShellScan: this.deps.runPowerShellScan,
      getPlatformSessionLockers: this.deps.getPlatformSessionLockers,
      selfPid: this.deps.selfPid,
      now: this.deps.now,
    };
  }

  private killDeps(): KillDeps {
    return {
      ...this.scanDeps(),
      killProcessTree: this.deps.killProcessTree,
      isAlive: this.deps.isAlive,
      sleep: this.deps.sleep,
    };
  }

  /** 当前平台能不能列/结束占用进程（只有 Windows）。路由拿它决定 400 `unsupported`。 */
  supportsLockers(): boolean {
    return this.deps.platform === 'win32';
  }

  /** 这个错误码算不算「目录被占用」。与平台无关，只是词表。 */
  isRenameLockError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === 'string' && LOCKED_RENAME_CODES.has(code);
  }

  async scan(botId: string): Promise<BotDirLockScan> {
    return await scanBotDirLockers(this.deps.botDir(botId), this.scanDeps());
  }

  async kill(botId: string, pids: number[]): Promise<KillLockersResult> {
    const parsed = parseKillPids(pids);
    if (!parsed.ok) throw new InvalidKillPidsError(parsed.message);
    return await killBotDirLockers(this.deps.botDir(botId), parsed.pids, this.killDeps());
  }

  /**
   * 搬目录（进回收站）这一步的全部平台策略。
   *
   * - 成功 → `{ ok: true }`；
   * - 非 Windows、或错误码不属于 EPERM/EACCES/EBUSY → `failed`（调用方维持今天的 500 文案，**逐字不变**）；
   * - Windows 且是占用类错误 → 等 `LOCK_RETRY_DELAY_MS` 再试一次（临时占用常常已经走了），仍失败才扫描并
   *   给出 `locked`（路由翻成 409 `bot_dir_locked`）。
   *
   * 重试前由调用方的 `rename` 自己确认 Bot 还在（`store.deleteBot` 对不存在的 id 本来就是 no-op）。
   */
  async renameBotDir(botId: string, rename: () => void): Promise<BotDirRenameOutcome> {
    try {
      rename();
      return { ok: true };
    } catch (error) {
      if (!this.supportsLockers() || !this.isRenameLockError(error)) {
        return { ok: false, kind: 'failed', error };
      }
      await this.deps.sleep(LOCK_RETRY_DELAY_MS);
      try {
        rename();
        return { ok: true };
      } catch (retried) {
        if (!this.isRenameLockError(retried)) return { ok: false, kind: 'failed', error: retried };
        log.warn(`Bot ${botId} 的目录仍被占用（${errorMessageOf(retried)}），开始枚举占用进程`);
        const scan = await this.scan(botId);
        return {
          ok: false,
          kind: 'locked',
          code: 'bot_dir_locked',
          error: lockedMessage(scan.lockers.length),
          detail: errorMessageOf(retried),
          lockers: scan.lockers,
          truncated: scan.truncated,
          ...(scan.error ? { scanError: scan.error } : {}),
        };
      }
    }
  }
}

/** 平台单例：路由、平台工具共用同一份 deps（单测替换它，不影响生产路径的默认值）。 */
export const botDirLockers = new BotDirLockersService();
