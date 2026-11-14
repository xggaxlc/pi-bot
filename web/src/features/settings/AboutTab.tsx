import React, { useEffect, useState, useRef } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Cpu,
  GitCommit,
  HardDrive,
  Layers,
  Network,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { PiBotLogo } from '../../components/PiBotLogo';
import { StaleWorkNotice } from './StaleWorkNotice';
import {
  getStaleWork,
  getSystemVersion,
  getUpdateStatus,
  getUpgradeStatus,
  triggerUpgrade,
} from '../../lib/api';
import type {
  StaleWorkReport,
  SystemVersionInfo,
  UpdateCheckResult,
  UpgradeResult,
} from '../../types';

export interface AboutTabProps {
  initialInFlightWarning?: string | null;
}

export interface ServerIdentity {
  pid: number | null;
  commit: string | null;
  uptime: number | null;
  startedAt: number | null;
}

export const UPGRADE_POLL_TIMEOUT_MS = 120_000;
export const UPGRADE_POLL_INTERVAL_MS = 1500;
export const UPGRADE_RELOAD_DELAY_MS = 1500;

const UPGRADE_PHASE_LABELS: Record<string, string> = {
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

function isNewServerIdentity(pre: ServerIdentity, next: SystemVersionInfo | null): boolean {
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

export const AboutTab: React.FC<AboutTabProps> = ({ initialInFlightWarning = null }) => {
  const [versionInfo, setVersionInfo] = useState<SystemVersionInfo | null>(null);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  // 卡住的运行行（G-31）：打开面板查一次。失败要显示「查不到」，不能静默成「一切正常」。
  const [staleWork, setStaleWork] = useState<StaleWorkReport | null>(null);
  const [staleWorkError, setStaleWorkError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Upgrade state
  const [upgrading, setUpgrading] = useState(false);
  const [upgradePhaseText, setUpgradePhaseText] = useState<string>('正在准备更新…');
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  // 升级被拒时正在执行的任务总数：拒绝不是错误，不用报错红框让人以为接口坏了（P-h / D138）。
  const [upgradeBlocked, setUpgradeBlocked] = useState<number | null>(null);
  // 预检读 runtime.db 失败但按 D138 放行继续时的警告（G-15）。
  const [inFlightWarning, setInFlightWarning] = useState<string | null>(initialInFlightWarning);
  const [upgradeCompleted, setUpgradeCompleted] = useState(false);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);

  const clearUpgradeTimers = () => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (reloadTimerRef.current) {
      clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = null;
    }
  };

  const loadData = async () => {
    setLoading(true);
    try {
      const [ver, upd] = await Promise.all([
        getSystemVersion().catch(() => null),
        getUpdateStatus().catch(() => null),
      ]);
      if (ver) setVersionInfo(ver);
      if (upd) setUpdateResult(upd);
    } finally {
      setLoading(false);
    }
    // 单独一条：卡住的行查不到不能拖垮版本/更新状态，也不能把自己藏起来（G-31）。
    try {
      setStaleWork(await getStaleWork());
      setStaleWorkError(null);
    } catch (err) {
      setStaleWork(null);
      setStaleWorkError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      // 用户主动点了「检查更新」：绕过服务端缓存（`?force=1`），否则 10 分钟内只会回放缓存结果。
      const res = await getUpdateStatus({ force: true });
      setUpdateResult(res);
    } catch {
      // ignore
    } finally {
      setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    void loadData();
    return () => {
      unmountedRef.current = true;
      clearUpgradeTimers();
    };
  }, []);

  const copyToClipboard = async (text: string, key: string) => {
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        // Fallback to execCommand below
      }
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {
        // Ignore fallback failure
      }
    }
    if (copied) {
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    }
  };

  const handleStartUpgrade = async () => {
    clearUpgradeTimers();
    setUpgrading(true);
    setUpgradePhaseText('正在检查当前是否有正在进行的任务…');
    setUpgradeError(null);
    setUpgradeBlocked(null);
    setInFlightWarning(null);
    setUpgradeCompleted(false);

    try {
      const baseline = await getSystemVersion({ signal: AbortSignal.timeout(2500) }).catch(
        () => versionInfo,
      );
      const preIdentity: ServerIdentity = {
        pid: baseline?.pid ?? null,
        commit: baseline?.commit ?? null,
        uptime: baseline?.uptime ?? null,
        startedAt: baseline?.startedAt ?? null,
      };
      const localTriggeredAt = Date.now();

      const res = await triggerUpgrade();
      setInFlightWarning(res.inFlight?.error ?? null);
      if (!res.ok) {
        setUpgrading(false);
        setUpgradeBlocked(res.inFlight?.blocked ? res.inFlight.total : null);
        setUpgradeError(res.message || '启动更新失败，请稍后重试');
        return;
      }

      const upgradeStartedAt =
        typeof res.startedAt === 'number' ? res.startedAt : localTriggeredAt;
      const pollBeginAt = Date.now();
      let pollState: UpgradePollState = { sawRestart: false };

      const pollDeps: UpgradePollDeps = {
        preIdentity,
        upgradeStartedAt,
        fetchUpgradeStatus: () => getUpgradeStatus({ signal: AbortSignal.timeout(2500) }),
        probeHealth: async () => {
          const probe = await fetch('/health', {
            cache: 'no-store',
            signal: AbortSignal.timeout(2000),
          });
          return probe.ok;
        },
        fetchVersion: () =>
          getSystemVersion({ signal: AbortSignal.timeout(2000) }).catch(() => null),
      };

      const scheduleNext = () => {
        if (unmountedRef.current) return;
        pollTimerRef.current = setTimeout(() => {
          void tick();
        }, UPGRADE_POLL_INTERVAL_MS);
      };

      const tick = async () => {
        if (unmountedRef.current) return;
        const outcome = await evaluateUpgradePoll(pollDeps, pollState);
        if (unmountedRef.current) return;

        if (outcome.status === 'ready') {
          setUpgradeCompleted(true);
          reloadTimerRef.current = setTimeout(() => {
            if (!unmountedRef.current) {
              window.location.reload();
            }
          }, UPGRADE_RELOAD_DELAY_MS);
          return;
        }

        if (outcome.status === 'failed') {
          setUpgrading(false);
          setUpgradeError(outcome.error);
          return;
        }

        pollState = { sawRestart: outcome.sawRestart };
        setUpgradePhaseText(outcome.phaseText);

        if (Date.now() - pollBeginAt >= UPGRADE_POLL_TIMEOUT_MS) {
          setUpgrading(false);
          setUpgradeError('服务更新超时（120 秒未确认恢复），请检查后台服务状态或手动刷新页面。');
          return;
        }

        scheduleNext();
      };

      scheduleNext();
    } catch (err: unknown) {
      setUpgrading(false);
      setUpgradeError(err instanceof Error ? err.message : '发起更新请求时出现异常');
    }
  };

  // 拿不到版本号时不能假装是 v0.1.0：加载中显示占位、失败显示「未知」。
  const currentVer = versionInfo?.version
    ? versionInfo.version.startsWith('v')
      ? versionInfo.version
      : `v${versionInfo.version}`
    : loading
      ? '加载中…'
      : '版本未知';

  type UpdateStatusKind = 'loading' | 'error' | 'non-git' | 'has-update' | 'up-to-date';

  const statusKind: UpdateStatusKind = (() => {
    if (loading) return 'loading';
    if (!updateResult) return 'error';
    if (updateResult.isGitRepo === false) return 'non-git';
    if (updateResult.error) return 'error';
    if (updateResult.hasUpdate) return 'has-update';
    return 'up-to-date';
  })();

  return (
    <div className="space-y-6 pb-6 select-text">
      {/* 1. 头部品牌与平台定位 */}
      <div className="flex items-start gap-4 p-4 rounded-[var(--radius-xl)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)]">
        <div className="flex-shrink-0">
          <PiBotLogo size={52} variant="badge" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-bold text-[var(--text-primary)] tracking-tight">Pi-Bot</h2>
            <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded-full bg-[var(--bg-surface-2)] text-[var(--text-primary)] border border-[var(--border-subtle)]">
              {currentVer}
            </span>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
            轻量、可靠的多智能体协作平台，支持持久化对话、定时自动化与团队协作。
          </p>
        </div>
      </div>

      {/* 2. 版本状态与一键更新专区 */}
      <StaleWorkNotice report={staleWork} error={staleWorkError} />
      <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-[var(--shadow-xs)] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--border-subtle)]">
          <div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              版本状态与更新
            </h3>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              支持自动检查并一键更新到最新版本，更新完成后服务会自动重启并恢复连接。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={checkingUpdate || upgrading}
              onClick={() => void handleCheckUpdate()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-md)] text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin text-[var(--text-secondary)]' : ''}`}
              />
              <span>{checkingUpdate ? '检查中...' : '检查更新'}</span>
            </button>
          </div>
        </div>

        {/* 版本状态卡片 - 5 种互斥状态 */}
        {statusKind === 'loading' && (
          <div className="flex items-center gap-3 p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
            <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
              <RefreshCw className="w-4 h-4 animate-spin" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">正在检查最新版本…</div>
              <p className="text-[11px] text-[var(--text-muted)] mt-0.5 break-words">
                正在获取远程更新信息
              </p>
            </div>
          </div>
        )}

        {statusKind === 'error' && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
            <div className="flex items-start sm:items-center gap-3">
              <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-amber-500/25 shadow-[var(--shadow-xs)] shrink-0 text-amber-600 dark:text-amber-400">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                    检查更新失败
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 dark:text-amber-200 border border-amber-500/25">
                    检查异常
                  </span>
                </div>
                <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-all">
                  {updateResult?.error || '无法获取更新信息'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
              <button
                type="button"
                disabled={checkingUpdate || upgrading}
                onClick={() => void handleCheckUpdate()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-md)] text-xs font-medium text-amber-900 dark:text-amber-200 bg-amber-500/20 hover:bg-amber-500/30 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                <span>重新检查</span>
              </button>
            </div>
          </div>
        )}

        {statusKind === 'non-git' && (
          <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-[var(--text-muted)]">
                <Layers className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-[var(--text-primary)]">
                    独立运行模式
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                    离线包
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  当前安装方式不支持在线自动更新，请通过包管理器或更新镜像升级。
                </p>
              </div>
            </div>
          </div>
        )}

        {statusKind === 'has-update' && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-[var(--radius-lg)] bg-sky-500/10 border border-sky-500/25">
            <div className="flex items-start sm:items-center gap-3">
              <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-sky-500/25 shadow-[var(--shadow-xs)] shrink-0 text-sky-600 dark:text-sky-400">
                <ArrowUpCircle className="w-5 h-5 animate-pulse" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-sky-900 dark:text-sky-200">
                    发现新版本
                  </span>
                  {updateResult?.latestVersion && (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-800 dark:text-sky-200 border border-sky-500/25">
                      v{updateResult.latestVersion}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-sky-700 dark:text-sky-300 mt-0.5">
                  有 {updateResult?.commitsBehind ?? 0} 项新更新可供安装
                </p>
              </div>
            </div>

            {!upgrading && (
              <button
                type="button"
                onClick={() => void handleStartUpgrade()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-md)] text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 shadow-[var(--shadow-xs)] transition-colors cursor-pointer shrink-0 self-end sm:self-auto"
              >
                <ArrowUpCircle className="w-4 h-4" />
                立即更新
              </button>
            )}
          </div>
        )}

        {statusKind === 'up-to-date' && (
          <div className="flex items-center justify-between p-3.5 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-[var(--radius-md)] flex items-center justify-center bg-[var(--bg-elevated)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] shrink-0 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-[var(--text-primary)]">
                    当前已是最新版本
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                    已是最新
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  已安装最新版本，无需额外操作。
                </p>
              </div>
            </div>
          </div>
        )}

        {/* 更新内容摘要卡片 */}
        {statusKind === 'has-update' && Array.isArray(updateResult?.changelog) && updateResult.changelog.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                更新内容摘要 ({updateResult.changelog.length})
              </span>
            </div>
            <div className="p-3 bg-zinc-950 text-zinc-200 rounded-[var(--radius-lg)] font-mono text-[11px] max-h-36 overflow-y-auto space-y-1.5 shadow-inner border border-[var(--border-subtle)]">
              {updateResult.changelog.map((line, idx) => (
                <div key={idx} className="flex items-start gap-2 leading-relaxed">
                  <span className="text-emerald-400 select-none">›</span>
                  <span className="break-all">{typeof line === 'string' ? line : String(line)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 简洁更新进度指示器 */}
        {upgrading && (
          <div
            data-testid="upgrade-progress"
            className="p-4 rounded-[var(--radius-lg)] border border-emerald-500/25 bg-emerald-500/10 space-y-2.5 animate-in fade-in duration-200"
          >
            {upgradeCompleted ? (
              <div className="flex items-center justify-between gap-3 text-xs text-emerald-900 dark:text-emerald-200">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                  <span className="font-medium">更新完成，服务已恢复！页面即将自动刷新…</span>
                </div>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-2.5 py-1 rounded bg-emerald-600 text-white font-medium hover:bg-emerald-500 text-[11px] cursor-pointer shrink-0"
                >
                  立即刷新
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 text-emerald-600 dark:text-emerald-400 animate-spin shrink-0" />
                  <span className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                    正在更新并重启服务，通常需要十几秒到一分钟，请勿关闭页面…
                  </span>
                </div>
                <p className="text-[11px] text-emerald-700 dark:text-emerald-300 pl-6">
                  {upgradePhaseText}
                </p>
              </>
            )}
          </div>
        )}

        {inFlightWarning && (
          <div
            role="status"
            className="flex items-start gap-3 p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/60 dark:text-amber-200"
          >
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                启动前检查未能读取 runtime.db，已自动跳过检查并继续更新（已保留数据备份兜底）
              </div>
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-all">
                原因：{inFlightWarning}
              </p>
            </div>
          </div>
        )}

        {upgradeError && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
              upgradeBlocked === null
                ? 'bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300'
                : 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/60 dark:text-amber-200'
            }`}
          >
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <div className="flex-1 space-y-1">
              {upgradeBlocked !== null && (
                <div className="font-semibold">
                  当前有 {upgradeBlocked} 项任务正在执行中，为避免中断工作已暂缓更新（清单如下）
                </div>
              )}
              {/* 任务清单是一条一行：`whitespace-pre-line` 才不会被 HTML 折叠成一大段。 */}
              <span className="whitespace-pre-line leading-relaxed block">{upgradeError}</span>
            </div>
          </div>
        )}
      </div>

      {/* 3. 运行概要与可折叠技术详情 */}
      <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-[var(--shadow-xs)] space-y-3.5">
        <h3 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-2">
          <Layers className="w-4 h-4 text-[var(--text-secondary)]" />
          运行信息
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="p-3 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
              <span className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                已运行时间
              </span>
            </div>
            <div className="text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all">
              {versionInfo?.uptimeFormatted || '刚刚启动'}
            </div>
          </div>

          <div className="p-3 rounded-[var(--radius-lg)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
              <span className="flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                访问端口
              </span>
            </div>
            <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all">
              {versionInfo?.port ?? 3210}
            </div>
          </div>
        </div>

        <details
          data-testid="about-tech-details"
          className="group rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          <summary className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer select-none list-none">
            <span>技术详情</span>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
          </summary>

          <div className="px-3.5 pb-3.5 pt-1 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            {/* 端口与 PID */}
            <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
                <span className="flex items-center gap-1.5">
                  <Network className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  监听端口 / 进程 ID (PID)
                </span>
              </div>
              <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
                :{versionInfo?.port ?? 3210} / PID {versionInfo?.pid ?? '-'}
              </div>
            </div>

            {/* Node.js 运行时 */}
            <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
                <span className="flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  Node.js 运行时
                </span>
              </div>
              <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
                {versionInfo?.nodeVersion || '-'} ({versionInfo?.platform ?? '-'}-{versionInfo?.arch ?? '-'})
              </div>
            </div>

            {/* 当前提交 (Commit) */}
            <div className="p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
                <span className="flex items-center gap-1.5">
                  <GitCommit className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  当前提交 (Commit)
                </span>
                {versionInfo?.commit && (
                  <button
                    type="button"
                    onClick={() => copyToClipboard(versionInfo.commit, 'commit')}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] rounded transition-colors cursor-pointer shrink-0"
                    title="复制 Commit Hash"
                  >
                    {copiedKey === 'commit' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
              </div>
              <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tracking-tight break-all select-all">
                {versionInfo?.commit ?? 'unknown'}
              </div>
            </div>

            {/* 数据存储目录 */}
            <div className="sm:col-span-2 p-3 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] font-medium">
                <span className="flex items-center gap-1.5">
                  <HardDrive className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                  数据存储目录 (PI_BOT_DATA)
                </span>
                {versionInfo?.dataDir && (
                  <button
                    type="button"
                    onClick={() => copyToClipboard(versionInfo.dataDir, 'dataDir')}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] rounded transition-colors flex-shrink-0 cursor-pointer"
                    title="复制目录路径"
                  >
                    {copiedKey === 'dataDir' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
              </div>
              <div className="bg-[var(--bg-surface)] px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono text-xs text-[var(--text-primary)] break-all select-all">
                {versionInfo?.dataDir || '~/.pi-bot'}
              </div>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
};
