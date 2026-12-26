import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clock, Network, Pause, Play, ArrowUpRight, RotateCcw } from 'lucide-react';
import type { SwarmDetailView, SwarmStatus, SwarmView, ThreadEntry } from '../../types';
import { pauseSwarm, resumeSwarm, retrySwarmCoordinator } from '../../lib/api/swarms';
import {
  fetchSwarmDetail,
  isActiveSwarmStatus,
  openSwarmDrawer,
  useSwarmSelector,
} from '../../store/swarmStore';
import { pickFresherSwarmView } from '../../store/swarmStoreHelpers';
import { useI18n } from '../../lib/i18n';
import { formatTime } from '../chat/handoff/handoffDescribe';
import { SwarmCardMiniFlow } from './SwarmCardMiniFlow';
import { formatSwarmDuration, isSwarmTerminal, resolveSwarmCardTimestamp } from './swarmDisplay';
import { getServerNow, subscribeSwarmIdleTick } from './swarmIdleClock';

function statusBadgeClass(status: SwarmStatus): string {
  switch (status) {
    case 'active':
      return 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    case 'paused':
      return 'bg-amber-500/[0.12] text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'closing':
      return 'bg-sky-500/[0.12] text-sky-700 dark:text-sky-300 border-sky-500/25';
    case 'completed':
      return 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
    case 'cancelled':
      return 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20';
  }
}

function statusStripeColor(status: SwarmStatus): string {
  switch (status) {
    case 'active':
      return 'bg-emerald-500';
    case 'paused':
      return 'bg-amber-500';
    case 'closing':
      return 'bg-sky-500';
    case 'completed':
      return 'bg-[var(--text-muted)]';
    case 'cancelled':
      return 'bg-rose-500';
  }
}

function lookupSwarm(
  swarmId: string,
  byConversation: Record<string, SwarmView[]>,
  details: Record<string, SwarmDetailView>,
): SwarmView | undefined {
  let summary: SwarmView | undefined;
  for (const list of Object.values(byConversation)) {
    const found = list.find((item) => item.id === swarmId);
    if (found) {
      summary = found;
      break;
    }
  }
  return pickFresherSwarmView(details[swarmId], summary);
}

export const SwarmCard: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const { t } = useI18n();
  const anchor = entry.swarmCard;
  const swarmId = anchor?.swarmId ?? '';
  const live = useSwarmSelector((s) => lookupSwarm(swarmId, s.byConversation, s.details));
  const detail = useSwarmSelector((s) => (swarmId ? s.details[swarmId] : undefined));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [nowTick, setNowTick] = useState(() => getServerNow());
  const fetchedRef = useRef<string | null>(null);

  const status: SwarmStatus | undefined = live?.status;
  const isRunning = Boolean(status && isActiveSwarmStatus(status));
  const isTerminal = isSwarmTerminal(status);

  // Only fetch detail for running/active/paused/closing swarms; historical/terminal cards send zero requests.
  useEffect(() => {
    if (!swarmId || !isRunning || detail) return;
    if (fetchedRef.current === swarmId) return;
    fetchedRef.current = swarmId;
    void fetchSwarmDetail(swarmId);
  }, [swarmId, isRunning, detail]);

  // Share the single low-frequency idle check timer only while this card is active.
  useEffect(() => {
    if (status !== 'active') return;
    setNowTick(getServerNow());
    return subscribeSwarmIdleTick((now) => setNowTick(now));
  }, [status]);

  if (!anchor) return null;

  const title = live?.title || anchor.title || t('swarm.title');
  const goal = live?.goal || anchor.goal;
  const counts = live?.memberCounts;
  const fallbackTs = anchor.at || entry.ts;
  const cardTimestamp = live
    ? resolveSwarmCardTimestamp(live)
    : Number.isFinite(fallbackTs) && fallbackTs > 0
      ? fallbackTs
      : undefined;
  const timeLabel = formatTime(cardTimestamp);
  const totalRejectCount = live?.totalRejectCount ?? 0;
  const terminalDurationMs =
    isTerminal && live?.createdAt
      ? Math.max(0, (live.closedAt || live.updatedAt || live.createdAt) - live.createdAt)
      : undefined;

  const togglePause = async () => {
    if (busy || !swarmId || !status) return;
    setBusy(true);
    setActionError('');
    try {
      if (status === 'active') await pauseSwarm(swarmId);
      else if (status === 'paused') await resumeSwarm(swarmId, { resetBudget: true });
      await fetchSwarmDetail(swarmId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="my-2 pl-2 sm:pl-11 flex justify-start max-w-full min-w-0" data-swarm-card={swarmId}>
      <div className="relative w-full max-w-xl overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-sm transition-colors">
        {/* Stretched button keeps whole card clickable and keyboard-accessible without nested buttons. */}
        <button
          type="button"
          data-testid="swarm-card-open-btn"
          aria-label={t('swarm.card.openOverviewAria', { title })}
          onClick={() => openSwarmDrawer(swarmId, 'progress')}
          className="absolute inset-0 z-0 rounded-[var(--radius-lg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] cursor-pointer"
        />
        <div
          className={`absolute inset-y-0 left-0 z-[1] w-1 pointer-events-none ${status ? statusStripeColor(status) : 'bg-[var(--border-subtle)]'}`}
          aria-hidden="true"
        />
        <div className={`relative z-10 pointer-events-none pl-3 pr-2.5 sm:pl-3.5 sm:pr-3 ${isRunning ? 'py-1.5 sm:py-2' : 'py-2.5'}`}>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-6 h-6 rounded-[var(--radius-sm)] bg-[var(--bg-hover)] flex items-center justify-center shrink-0">
                <Network className="w-3.5 h-3.5 text-[var(--accent-brand)]" aria-hidden="true" />
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
                  {title}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border whitespace-nowrap shrink-0 ${status ? statusBadgeClass(status) : 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]'}`}
                >
                  {status ? t(`swarm.status.${status}`) : t('swarm.card.initializing')}
                </span>
              </div>
            </div>
            <span
              aria-hidden="true"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] font-medium bg-[var(--accent-brand)] text-white whitespace-nowrap shrink-0"
            >
              <span>{t('swarm.card.open')}</span>
              <ArrowUpRight className="w-3 h-3 shrink-0" />
            </span>
          </div>

          {!isRunning && goal && (
            <p className="mt-1 text-[11.5px] text-[var(--text-secondary)] line-clamp-1">{goal}</p>
          )}

          {isRunning && live && (
            <SwarmCardMiniFlow swarm={live} detail={detail} nowMs={nowTick} t={t} />
          )}

          <div className="mt-1.5 sm:mt-2 flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] sm:text-[11px] text-[var(--text-muted)]">
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              {counts ? (
                isTerminal ? (
                  <>
                    <span>{t('swarm.card.memberTotal', { count: counts.total })}</span>
                    {terminalDurationMs !== undefined && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span data-testid="swarm-card-duration" className="tabular-nums whitespace-nowrap">
                          {formatSwarmDuration(terminalDurationMs)}
                        </span>
                      </>
                    )}
                    {totalRejectCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span
                          data-testid="swarm-card-rejects"
                          className="inline-flex items-center gap-0.5 text-orange-700 dark:text-orange-300 font-medium whitespace-nowrap"
                        >
                          <RotateCcw className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                          <span>{t('swarm.card.totalRejects', { count: totalRejectCount })}</span>
                        </span>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <span>{t('swarm.card.working', { count: counts.working })}</span>
                    <span aria-hidden="true">·</span>
                    <span>{t('swarm.card.waiting', { count: counts.waiting })}</span>
                    {counts.stopped > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{t('swarm.card.stopped', { count: counts.stopped })}</span>
                      </>
                    )}
                  </>
                )
              ) : (
                <span>{t('swarm.card.initializing')}</span>
              )}
              {timeLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    data-testid="swarm-card-time"
                    className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 tabular-nums"
                  >
                    <Clock className="w-3 h-3 shrink-0 opacity-70" aria-hidden="true" />
                    <span>{timeLabel}</span>
                  </span>
                </>
              )}
            </div>
            {(status === 'active' || status === 'paused') && (
              <button
                type="button"
                data-testid="swarm-card-pause-btn"
                disabled={busy}
                onClick={() => void togglePause()}
                className="pointer-events-auto relative z-20 inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {status === 'active' ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                <span>{status === 'active' ? t('swarm.action.pause') : t('swarm.action.resume')}</span>
              </button>
            )}
          </div>

          {live?.status === 'active' && live.coordinatorStatus === 'failed' && (
            <div
              data-testid="swarm-card-coordinator-error"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200"
            >
              <div className="flex items-start gap-1.5 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {live.coordinatorLastError?.trim()
                    ? t('swarm.coordinator.lastError', { error: live.coordinatorLastError.trim() })
                    : t('swarm.coordinator.status.failed')}
                </span>
              </div>
              <button
                type="button"
                data-testid="swarm-card-retry-coordinator-btn"
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  setBusy(true);
                  setActionError('');
                  void retrySwarmCoordinator(live.id)
                    .then(() => fetchSwarmDetail(live.id))
                    .catch((err) => setActionError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusy(false));
                }}
                className="pointer-events-auto relative z-20 inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-sm)] border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-[10.5px] font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {t('swarm.action.retryCoordinator')}
              </button>
            </div>
          )}

          {actionError && <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 break-words">{actionError}</p>}
        </div>
      </div>
    </div>
  );
};
