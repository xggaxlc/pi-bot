import type { SystemVersionInfo, UpgradeResult } from '../../../types';
import { t } from '../../../lib/i18n';

export interface ServerIdentity {
  pid: number | null;
  commit: string | null;
  uptime: number | null;
  startedAt: number | null;
}

export const UPGRADE_POLL_INTERVAL_MS = 1500;
export const UPGRADE_RELOAD_DELAY_MS = 1500;

/**
 * 判「卡住了」的三个窗口。**不是**一个总的挂钟上限：升级本身就要好几分钟（npm ci、类型检查、前端编译、
 * 重启后 180 秒探活窗口、再 300 秒探活）。
 *
 * - `STALL`：读得到升级报告，但报告**一个字都没写**。步骤边界会写，长命令（`npm ci`，Windows 上可能跑
 *   十几分钟）期间后端每 60 秒落一次心跳（`heartbeatAt`），所以「还在装依赖」不会被误判；真卡死时 10 分钟
 *   没有任何写入才放弃，提示「先看日志、不要中断」而不是叫人杀进程。
 * - `OFFLINE`：连续读不到报告。重启 + 探活（300s）+ 回滚里再 build:web（1–3 分钟）+ 再探活（300s）
 *   实测可到 14 分钟，留到 15 分钟。
 * - `MAX`：绝对上限，再慢也不该让弹窗一直转。
 */
export const UPGRADE_POLL_STALL_TIMEOUT_MS = 10 * 60_000;
export const UPGRADE_POLL_OFFLINE_TIMEOUT_MS = 15 * 60_000;
export const UPGRADE_POLL_MAX_MS = 40 * 60_000;

export const UPGRADE_PHASE_LABELS: Record<string, string> = {
  preflight: '正在检查当前是否有正在进行的任务…',
  backup: '正在备份数据…',
  pull: '正在拉取更新…',
  deps: '正在更新运行依赖…',
  typecheck: '正在检查代码兼容性…',
  build: '正在编译界面资源…',
  sync: '正在同步更新文件…',
  restart: '正在重启服务…',
  probe: '正在等待新服务就绪…',
  rollback: '更新未通过校验，正在自动恢复原版本…',
};

const PHASE_KEYS: Readonly<Record<string, string>> = {
  preflight: 'settings.about.phase.preflight',
  backup: 'settings.about.phase.backup',
  pull: 'settings.about.phase.pull',
  deps: 'settings.about.phase.deps',
  typecheck: 'settings.about.phase.typecheck',
  build: 'settings.about.phase.build',
  sync: 'settings.about.phase.sync',
  restart: 'settings.about.phase.restart',
  probe: 'settings.about.phase.probe',
  rollback: 'settings.about.phase.rollback',
};

export function getUpgradePhaseText(step?: string | null, reconnecting = false): string {
  if (reconnecting) return t('settings.about.phase.reconnecting');
  if (step && PHASE_KEYS[step]) return t(PHASE_KEYS[step] as Parameters<typeof t>[0]);
  return t('settings.about.phase.preparing');
}

export interface UpgradePollDeps {
  preIdentity: ServerIdentity;
  upgradeStartedAt: number;
  fetchUpgradeStatus: () => Promise<{ report: UpgradeResult | null }>;
  probeHealth: () => Promise<boolean>;
  fetchVersion: () => Promise<SystemVersionInfo | null>;
}

export interface UpgradePollState {
  sawRestart: boolean;
}

/** 读不到升级报告（服务正在重启 / 还没起来）时用的进度键。 */
export const UPGRADE_POLL_OFFLINE_KEY = 'offline';

/**
 * 报告的「进度指纹」：每推进一步（current 变了 / steps 多了一条 / 心跳 / 收尾）都会变。
 *
 * `heartbeatAt` 是后端在长命令（`npm ci`）期间落的「我还在干活」心跳：那段时间 `current` 和 `steps` 都不动，
 * 没有心跳的话一次正常的慢安装会被判成卡死。
 */
export function upgradeProgressKey(report: UpgradeResult | null): string {
  if (!report) return UPGRADE_POLL_OFFLINE_KEY;
  const heartbeat = report.heartbeatAt ?? 0;
  return `${report.current ?? ''}#${report.steps?.length ?? 0}#${report.finished ? 'done' : 'run'}#${heartbeat}`;
}

export type UpgradePollOutcome =
  | { status: 'pending'; phaseText: string; sawRestart: boolean; progressKey: string }
  | { status: 'ready' }
  | { status: 'failed'; error: string };

export function isNewServerIdentity(pre: ServerIdentity, next: SystemVersionInfo | null): boolean {
  if (!next) return false;
  if (pre.pid !== null && typeof next.pid === 'number' && next.pid !== pre.pid) return true;
  if (
    pre.startedAt !== null &&
    typeof next.startedAt === 'number' &&
    next.startedAt > pre.startedAt
  ) {
    return true;
  }
  if (pre.uptime !== null && typeof next.uptime === 'number' && next.uptime + 1 < pre.uptime) {
    return true;
  }
  return false;
}

/**
 * Evaluate one polling round after `triggerUpgrade()` returned `ok: true`.
 *
 * Never marks upgrade complete purely from `/health` 200 OK while `upgrade-status`
 * still reports `finished === false` (the old bug hit the pre-restart `/health`).
 *
 * `progressKey` is what the caller compares between rounds to tell「还在往前走」from「卡住了」.
 */
export async function evaluateUpgradePoll(
  deps: UpgradePollDeps,
  state: UpgradePollState,
): Promise<UpgradePollOutcome> {
  let sawRestart = state.sawRestart;
  let report: UpgradeResult | null = null;
  let statusReadOk = false;

  try {
    const res = await deps.fetchUpgradeStatus();
    statusReadOk = true;
    report = res.report ?? null;
  } catch {
    // Transient network/connection error is expected while the daemon restarts.
    sawRestart = true;
  }

  // Ignore a stale report left over from an earlier upgrade before this trigger.
  const isCurrentReport =
    report !== null &&
    (typeof report.startedAt !== 'number' || report.startedAt >= deps.upgradeStartedAt - 5000);

  if (statusReadOk && isCurrentReport && report) {
    if (report.current === 'restart' || report.current === 'probe') {
      sawRestart = true;
    }

    if (report.finished === true) {
      if (!report.ok) {
        const errorMsg =
          report.rollback?.message || report.message || t('settings.about.pollFailed');
        return { status: 'failed', error: errorMsg };
      }

      const healthy = await deps.probeHealth().catch(() => false);
      if (healthy) {
        return { status: 'ready' };
      }
      return {
        status: 'pending',
        phaseText: getUpgradePhaseText('probe', true),
        sawRestart: true,
        progressKey: upgradeProgressKey(report),
      };
    }

    return {
      status: 'pending',
      phaseText: getUpgradePhaseText(report.current, false),
      sawRestart,
      progressKey: upgradeProgressKey(report),
    };
  }

  // Either upgrade-status failed transiently during restart, or report is not yet written / stale.
  if (sawRestart) {
    const healthy = await deps.probeHealth().catch(() => false);
    if (healthy) {
      // Re-check upgrade-status once the server responds to /health so a rollback (`finished && !ok`)
      // is never mistaken for a successful upgrade.
      try {
        const recheck = await deps.fetchUpgradeStatus();
        const latest = recheck.report ?? null;
        const latestIsCurrent =
          latest !== null &&
          (typeof latest.startedAt !== 'number' ||
            latest.startedAt >= deps.upgradeStartedAt - 5000);
        if (latestIsCurrent && latest) {
          if (latest.finished === true) {
            if (!latest.ok) {
              return {
                status: 'failed',
                error:
                  latest.rollback?.message ||
                  latest.message ||
                  t('settings.about.pollFailed'),
              };
            }
            return { status: 'ready' };
          }
          return {
            status: 'pending',
            phaseText: getUpgradePhaseText(latest.current, false),
            sawRestart,
            progressKey: upgradeProgressKey(latest),
          };
        }
      } catch {
        // Fall through to identity check below.
      }

      const ver = await deps.fetchVersion().catch(() => null);
      if (isNewServerIdentity(deps.preIdentity, ver)) {
        return { status: 'ready' };
      }
    }
    return {
      status: 'pending',
      phaseText: getUpgradePhaseText(null, true),
      sawRestart,
      progressKey: statusReadOk ? upgradeProgressKey(null) : UPGRADE_POLL_OFFLINE_KEY,
    };
  }

  return {
    status: 'pending',
    phaseText: getUpgradePhaseText('preflight', false),
    sawRestart,
    progressKey: statusReadOk ? upgradeProgressKey(report) : UPGRADE_POLL_OFFLINE_KEY,
  };
}

export interface UpgradePollClock {
  now: number;
  /** 这次升级开始轮询的时刻。 */
  pollBeginAt: number;
  /** 最近一次「进度指纹变了」的时刻。 */
  lastProgressAt: number;
  /** 连续读不到升级报告的起点；这一轮读得到就是 `null`。 */
  offlineSince: number | null;
}

export type UpgradePollVerdict =
  | { giveUp: false }
  | { giveUp: true; reason: 'stalled' | 'offline' | 'max'; message: string };

/**
 * 该不该放弃等待。三个窗口互相独立，先命中哪个算哪个（纯函数，时钟由调用方给，测试不依赖真实时间）。
 */
export function evaluateUpgradePollTimeout(clock: UpgradePollClock): UpgradePollVerdict {
  if (clock.now - clock.pollBeginAt >= UPGRADE_POLL_MAX_MS) {
    return {
      giveUp: true,
      reason: 'max',
      message: t('settings.about.timeoutMax', { min: Math.round(UPGRADE_POLL_MAX_MS / 60_000) }),
    };
  }
  if (clock.offlineSince !== null && clock.now - clock.offlineSince >= UPGRADE_POLL_OFFLINE_TIMEOUT_MS) {
    return {
      giveUp: true,
      reason: 'offline',
      message: t('settings.about.timeoutOffline', { min: Math.round(UPGRADE_POLL_OFFLINE_TIMEOUT_MS / 60_000) }),
    };
  }
  if (clock.offlineSince === null && clock.now - clock.lastProgressAt >= UPGRADE_POLL_STALL_TIMEOUT_MS) {
    return {
      giveUp: true,
      reason: 'stalled',
      message: t('settings.about.timeoutStall', { min: Math.round(UPGRADE_POLL_STALL_TIMEOUT_MS / 60_000) }),
    };
  }
  return { giveUp: false };
}
