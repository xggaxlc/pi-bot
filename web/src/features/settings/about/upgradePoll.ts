import type { SystemVersionInfo, UpgradeResult } from '../../../types';

export interface ServerIdentity {
  pid: number | null;
  commit: string | null;
  uptime: number | null;
  startedAt: number | null;
}

export const UPGRADE_POLL_TIMEOUT_MS = 120_000;
export const UPGRADE_POLL_INTERVAL_MS = 1500;
export const UPGRADE_RELOAD_DELAY_MS = 1500;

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

export function getUpgradePhaseText(step?: string | null, reconnecting = false): string {
  if (reconnecting) return '正在重启服务，等待重新连接…';
  if (step && UPGRADE_PHASE_LABELS[step]) return UPGRADE_PHASE_LABELS[step];
  return '正在准备更新…';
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

export type UpgradePollOutcome =
  | { status: 'pending'; phaseText: string; sawRestart: boolean }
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
          report.rollback?.message || report.message || '更新未能完成，请检查日志后重试。';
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
      };
    }

    return {
      status: 'pending',
      phaseText: getUpgradePhaseText(report.current, false),
      sawRestart,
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
                  '更新未能完成，请检查日志后重试。',
              };
            }
            return { status: 'ready' };
          }
          return {
            status: 'pending',
            phaseText: getUpgradePhaseText(latest.current, false),
            sawRestart,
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
    };
  }

  return {
    status: 'pending',
    phaseText: getUpgradePhaseText('preflight', false),
    sawRestart,
  };
}
