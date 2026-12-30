import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  GitCommit,
  History,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { mergeChangelogForDisplay } from '../../../../src/contracts/changelog.js';
import { PiBotLogo } from '../../components/PiBotLogo';
import { copyText } from '../../lib/clipboard';
import { StaleWorkNotice } from './StaleWorkNotice';
import { ChangelogDialog } from './about/ChangelogDialog';
import { LastUpgradeDialog } from './about/LastUpgradeDialog';
import { SystemVersionGrid } from './about/SystemVersionGrid';
import { UpgradeStepTimeline } from './about/UpgradeStepTimeline';
import { VersionStatusCard, type UpdateStatusKind } from './about/VersionStatusCard';
import {
  UPGRADE_PHASE_LABELS,
  UPGRADE_POLL_INTERVAL_MS,
  UPGRADE_POLL_MAX_MS,
  UPGRADE_POLL_OFFLINE_KEY,
  UPGRADE_POLL_OFFLINE_TIMEOUT_MS,
  UPGRADE_POLL_STALL_TIMEOUT_MS,
  UPGRADE_RELOAD_DELAY_MS,
  buildUpgradeStepRows,
  evaluateUpgradePoll,
  evaluateUpgradePollTimeout,
  formatUpgradeDuration,
  getUpgradePhaseText,
  getUpgradeTotalDurationMs,
  isNewServerIdentity,
  type ServerIdentity,
  type UpgradePollDeps,
  type UpgradePollOutcome,
  type UpgradePollState,
} from './about/upgradePoll';
import {
  getStaleWork,
  getSystemChangelog,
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
import { useI18n } from '../../lib/i18n';

export {
  UPGRADE_PHASE_LABELS,
  UPGRADE_POLL_INTERVAL_MS,
  UPGRADE_POLL_MAX_MS,
  UPGRADE_POLL_OFFLINE_KEY,
  UPGRADE_POLL_OFFLINE_TIMEOUT_MS,
  UPGRADE_POLL_STALL_TIMEOUT_MS,
  UPGRADE_RELOAD_DELAY_MS,
  evaluateUpgradePoll,
  evaluateUpgradePollTimeout,
  getUpgradePhaseText,
  isNewServerIdentity,
  type ServerIdentity,
  type UpgradePollDeps,
  type UpgradePollOutcome,
  type UpgradePollState,
};

export interface AboutTabProps {
  initialInFlightWarning?: string | null;
}

export const AboutTab: React.FC<AboutTabProps> = ({ initialInFlightWarning = null }) => {
  const [versionInfo, setVersionInfo] = useState<SystemVersionInfo | null>(null);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [localChangelog, setLocalChangelog] = useState<string>('');
  const [changelogLoading, setChangelogLoading] = useState(true);
  const [changelogError, setChangelogError] = useState<string | null>(null);
  // 卡住的运行行（G-31）：打开面板查一次。失败要显示「查不到」，不能静默成「一切正常」。
  const [staleWork, setStaleWork] = useState<StaleWorkReport | null>(null);
  const [staleWorkError, setStaleWorkError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFailedKey, setCopyFailedKey] = useState<string | null>(null);

  // Upgrade state
  const { t } = useI18n();
  const [upgrading, setUpgrading] = useState(false);
  const [upgradePhaseText, setUpgradePhaseText] = useState<string>(() => getUpgradePhaseText());
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  // 升级被拒时正在执行的任务总数：拒绝不是错误，不用报错红框让人以为接口坏了（P-h / D138）。
  const [upgradeBlocked, setUpgradeBlocked] = useState<number | null>(null);
  // 预检读 runtime.db 失败但按 D138 放行继续时的警告（G-15）。
  const [inFlightWarning, setInFlightWarning] = useState<string | null>(initialInFlightWarning);
  const [upgradeCompleted, setUpgradeCompleted] = useState(false);
  const [liveUpgradeReport, setLiveUpgradeReport] = useState<UpgradeResult | null>(null);
  const [lastUpgradeReport, setLastUpgradeReport] = useState<UpgradeResult | null>(null);
  const [lastUpgradeOpen, setLastUpgradeOpen] = useState(false);
  const [tickNow, setTickNow] = useState(() => Date.now());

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

  const loadChangelog = async () => {
    setChangelogLoading(true);
    setChangelogError(null);
    try {
      const res = await getSystemChangelog();
      if (unmountedRef.current) return;
      setLocalChangelog(res.changelogText ?? '');
    } catch (err: unknown) {
      if (unmountedRef.current) return;
      setChangelogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setChangelogLoading(false);
    }
  };

  const loadData = async () => {
    setLoading(true);
    // 完整历史更新说明来自本地 CHANGELOG.md，不等待远程 git fetch。
    void loadChangelog();
    try {
      const [ver, upd, upg] = await Promise.all([
        getSystemVersion().catch(() => null),
        getUpdateStatus().catch(() => null),
        getUpgradeStatus().catch(() => null),
      ]);
      if (ver) setVersionInfo(ver);
      if (upd) setUpdateResult(upd);
      if (upg?.report) setLastUpgradeReport(upg.report);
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
    if (!upgrading || upgradeCompleted) return;
    setTickNow(Date.now());
    const id = setInterval(() => {
      setTickNow(Date.now());
    }, 500);
    return () => clearInterval(id);
  }, [upgrading, upgradeCompleted]);

  useEffect(() => {
    unmountedRef.current = false;
    void loadData();
    return () => {
      unmountedRef.current = true;
      clearUpgradeTimers();
    };
  }, []);

  /**
   * 复制提交号 / 数据目录。写入统一走 `lib/clipboard` 的 `copyText`：
   * 局域网 http（非安全上下文）也能成功，且失败会如实回 `false`（这里再显示一次「复制失败」）。
   */
  const copyToClipboard = async (text: string, key: string) => {
    const ok = await copyText(text);
    setCopiedKey(ok ? key : null);
    setCopyFailedKey(ok ? null : key);
    setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
      setCopyFailedKey((curr) => (curr === key ? null : curr));
    }, ok ? 1800 : 2200);
  };

  const handleStartUpgrade = async (target: 'latest' | 'master' | `v${string}` = 'latest') => {
    clearUpgradeTimers();
    setUpgrading(true);
    setUpgradePhaseText(getUpgradePhaseText('preflight'));
    setUpgradeError(null);
    setUpgradeBlocked(null);
    setInFlightWarning(null);
    setUpgradeCompleted(false);
    setLiveUpgradeReport(null);
    setTickNow(Date.now());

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

      const res = await triggerUpgrade(target === 'latest' ? {} : { target });
      setInFlightWarning(res.inFlight?.error ?? null);
      if (!res.ok) {
        setUpgrading(false);
        setUpgradeBlocked(res.inFlight?.blocked ? res.inFlight.total : null);
        setUpgradeError(res.message || t('settings.about.startFailed'));
        setLastUpgradeReport(res);
        return;
      }
      setLiveUpgradeReport(res);
      setLastUpgradeReport(res);

      const upgradeStartedAt =
        typeof res.startedAt === 'number' ? res.startedAt : localTriggeredAt;
      const pollBeginAt = Date.now();
      let pollState: UpgradePollState = { sawRestart: false };
      // 判「卡住了」用的两个游标：进度指纹最近一次变化的时刻、连续读不到报告的起点。
      let lastProgressKey = '';
      let lastProgressAt = pollBeginAt;
      let offlineSince: number | null = null;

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
          if (outcome.report) {
            setLiveUpgradeReport(outcome.report);
            setLastUpgradeReport(outcome.report);
          }
          setUpgradeCompleted(true);
          reloadTimerRef.current = setTimeout(() => {
            if (!unmountedRef.current) {
              window.location.reload();
            }
          }, UPGRADE_RELOAD_DELAY_MS);
          return;
        }

        if (outcome.status === 'failed') {
          if (outcome.report) {
            setLiveUpgradeReport(outcome.report);
            setLastUpgradeReport(outcome.report);
          }
          setUpgrading(false);
          setUpgradeError(outcome.error);
          return;
        }

        pollState = { sawRestart: outcome.sawRestart };
        setUpgradePhaseText(outcome.phaseText);
        // 服务重启期间读不到报告时 outcome.report 为 null，保留最后一次步骤列表不清空。
        if (outcome.report) {
          setLiveUpgradeReport(outcome.report);
          setLastUpgradeReport(outcome.report);
        }

        // 指纹变了就算有进展；离线↔在线也算（重启窗口里本来就读不到报告）。
        const now = Date.now();
        if (outcome.progressKey !== lastProgressKey) {
          lastProgressKey = outcome.progressKey;
          lastProgressAt = now;
        }
        offlineSince = outcome.progressKey === UPGRADE_POLL_OFFLINE_KEY ? (offlineSince ?? now) : null;

        const verdict = evaluateUpgradePollTimeout({ now, pollBeginAt, lastProgressAt, offlineSince });
        if (verdict.giveUp) {
          setUpgrading(false);
          setUpgradeError(verdict.message);
          return;
        }

        scheduleNext();
      };

      scheduleNext();
    } catch (err: unknown) {
      setUpgrading(false);
      setUpgradeError(err instanceof Error ? err.message : t('settings.about.requestError'));
    }
  };

  // 拿不到版本号时不能假装是 v0.1.0：加载中显示占位、失败显示「未知」。
  const currentVer = versionInfo?.version
    ? versionInfo.version.startsWith('v')
      ? versionInfo.version
      : `v${versionInfo.version}`
    : loading
      ? t('common.loading')
      : t('settings.about.versionUnknown');

  const statusKind: UpdateStatusKind = (() => {
    if (loading) return 'loading';
    if (!updateResult) return 'error';
    if (updateResult.isGitRepo === false) return 'non-git';
    if (updateResult.error) return 'error';
    if (updateResult.hasUpdate) return 'has-update';
    return 'up-to-date';
  })();

  const hasPendingUpdate = statusKind === 'has-update' || Boolean(updateResult?.hasUpdate);
  const liveStepRows = useMemo(
    () => (upgrading ? buildUpgradeStepRows(liveUpgradeReport, tickNow) : []),
    [upgrading, liveUpgradeReport, tickNow],
  );
  const lastUpgradeDurationMs = getUpgradeTotalDurationMs(lastUpgradeReport);
  const mergedChangelog = useMemo(
    () =>
      mergeChangelogForDisplay({
        localText: localChangelog,
        pendingText: updateResult?.changelogText,
        pendingLines: updateResult?.changelog,
        hasUpdate: hasPendingUpdate,
      }),
    [localChangelog, updateResult, hasPendingUpdate],
  );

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
            {t('settings.about.tagline')}
          </p>
        </div>
      </div>

      {/* 2. 版本状态与一键更新专区 */}
      <StaleWorkNotice report={staleWork} error={staleWorkError} />
      <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 shadow-[var(--shadow-xs)] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-3 pb-3 border-b border-[var(--border-subtle)]">
          {/* basis-52：标题区先占约一截，放不下时整组按钮落到标题下面，而不是把标题压扁、把按钮挤变形。 */}
          <div className="min-w-0 grow basis-52">
            <h3 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[var(--accent-brand)]" />
              {t('settings.about.statusSection')}
            </h3>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              {t('settings.about.statusDesc')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={checkingUpdate || upgrading}
              onClick={() => void handleCheckUpdate()}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 rounded-[var(--radius-md)] text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin text-[var(--text-secondary)]' : ''}`}
              />
              <span>{checkingUpdate ? t('settings.about.checking') : t('settings.about.checkUpdate')}</span>
            </button>
            <button
              type="button"
              data-testid="changelog-open-button"
              onClick={() => setChangelogOpen(true)}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-transparent text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <GitCommit className="w-3.5 h-3.5" />
              <span>{t('settings.about.changelogTitle')}</span>
            </button>
          </div>
        </div>

        {/* 版本状态卡片 - 5 种互斥状态 */}
        <VersionStatusCard
          statusKind={statusKind}
          updateResult={updateResult}
          checkingUpdate={checkingUpdate}
          upgrading={upgrading}
          onCheckUpdate={() => void handleCheckUpdate()}
          onStartUpgrade={() => void handleStartUpgrade('latest')}
        />

        {/* 升级进度紧跟版本状态卡片：长内容下进度条别被挤出视口，用户得先看到按钮消失的原因。 */}
        {upgrading && (
          <div
            data-testid="upgrade-progress"
            className="p-4 rounded-[var(--radius-lg)] border border-emerald-500/25 bg-emerald-500/10 space-y-2.5 animate-in fade-in duration-200"
          >
            {upgradeCompleted ? (
              <div className="flex items-center justify-between gap-3 text-xs text-emerald-900 dark:text-emerald-200">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                  <span className="font-medium">{t('settings.about.upgradedDone')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="px-2.5 py-1 rounded bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] font-medium hover:brightness-110 text-[11px] cursor-pointer shrink-0"
                >
                  {t('settings.about.reloadNow')}
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 text-emerald-600 dark:text-emerald-400 animate-spin shrink-0" />
                  <span className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                    {t('settings.about.upgradingBanner')}
                  </span>
                </div>
                <p className="text-[11px] text-emerald-700 dark:text-emerald-300 pl-6">
                  {upgradePhaseText}
                </p>
                {liveStepRows.length > 0 && (
                  <div className="pt-1">
                    <UpgradeStepTimeline rows={liveStepRows} compact />
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {lastUpgradeReport && !upgrading && (
          <div
            data-testid="last-upgrade-entry"
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          >
            <div className="flex items-center gap-2 min-w-0 flex-wrap text-xs">
              <History className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              <span className="font-medium text-[var(--text-primary)]">{t('settings.about.lastUpgrade')}</span>
              <span
                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full border ${
                  lastUpgradeReport.finished === false
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25'
                    : lastUpgradeReport.ok
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25'
                      : 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/25'
                }`}
              >
                {lastUpgradeReport.finished === false
                  ? t('settings.about.lastUpgradeStatusRunning')
                  : lastUpgradeReport.ok
                    ? t('settings.about.lastUpgradeStatusOk')
                    : t('settings.about.lastUpgradeStatusFailed')}
              </span>
              {lastUpgradeReport.version && (
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                  {lastUpgradeReport.version.startsWith('v')
                    ? lastUpgradeReport.version
                    : `v${lastUpgradeReport.version}`}
                </span>
              )}
              {lastUpgradeDurationMs !== undefined && (
                <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                  {formatUpgradeDuration(lastUpgradeDurationMs)}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setLastUpgradeOpen(true)}
              className="self-end sm:self-auto shrink-0 px-2.5 py-1 rounded-[var(--radius-md)] text-[11px] font-medium text-[var(--text-primary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {t('settings.about.lastUpgradeView')}
            </button>
          </div>
        )}

        {/* 更新说明不再内嵌：收进「更新说明」弹窗（始终可开全量版本历史；有待更新版本时同步合并展示在前，不阻断升级）。 */}

        {updateResult?.unpublishedMaster?.available && !upgrading && (
          <details data-testid="upgrade-to-master" className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-xs)]">
            <summary className="text-[11px] font-medium text-[var(--text-muted)] cursor-pointer select-none">
              {t('settings.about.advanced')}
            </summary>
            <div className="mt-2 space-y-2">
              <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                {t('settings.about.masterNote1')}
                {updateResult.unpublishedMaster.version ? ` v${updateResult.unpublishedMaster.version}` : ''}
                {t('settings.about.masterNote2')}
              </p>
              <button
                type="button"
                onClick={() => void handleStartUpgrade('master')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-md)] text-[11px] font-medium text-[var(--text-secondary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                {t('settings.about.upgradeMaster')}
              </button>
            </div>
          </details>
        )}

        {inFlightWarning && (
          <div
            role="status"
            className="flex items-start gap-3 p-3.5 rounded-[var(--radius-md)] bg-amber-50 border border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/60 dark:text-amber-200"
          >
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                {t('settings.about.preflightSkipped')}
              </div>
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-all">
                {t('settings.about.reasonPrefix', { reason: inFlightWarning })}
              </p>
            </div>
          </div>
        )}

        {upgradeError && (
          <div
            className={`p-3 rounded-[var(--radius-md)] border text-xs flex items-start gap-2 ${
              upgradeBlocked === null
                ? 'bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300'
                : 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/60 dark:text-amber-200'
            }`}
          >
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <div className="flex-1 space-y-1">
              {upgradeBlocked !== null && (
                <div className="font-semibold">
                  {t('settings.about.blockedTasks', { count: upgradeBlocked })}
                </div>
              )}
              {/* 任务清单是一条一行：`whitespace-pre-line` 才不会被 HTML 折叠成一大段。 */}
              <span className="whitespace-pre-line leading-relaxed block">{upgradeError}</span>
            </div>
          </div>
        )}
      </div>

      {/* 3. 运行概要（PID、当前提交、数据目录平铺显示） */}
      <SystemVersionGrid
        versionInfo={versionInfo}
        copiedKey={copiedKey}
        failedKey={copyFailedKey}
        onCopy={(text, key) => void copyToClipboard(text, key)}
      />

      <ChangelogDialog
        open={changelogOpen}
        onOpenChange={setChangelogOpen}
        changelogText={mergedChangelog.text}
        hasUpdate={hasPendingUpdate}
        pendingMissing={mergedChangelog.pendingMissing}
        loading={changelogLoading}
        error={changelogError}
        onRetry={() => void loadChangelog()}
      />

      <LastUpgradeDialog
        open={lastUpgradeOpen}
        onOpenChange={setLastUpgradeOpen}
        report={lastUpgradeReport}
      />
    </div>
  );
};
