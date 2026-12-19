import React, { useEffect, useState } from 'react';
import { Network, Pause, Play, ArrowUpRight, ShieldAlert } from 'lucide-react';
import type { SwarmStatus, SwarmView, ThreadEntry } from '../../types';
import { pauseSwarm, resumeSwarm } from '../../lib/api/swarms';
import { countPendingApprovalsForSwarm, fetchSwarmDetail, openSwarmDrawer, useSwarmSelector } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

function statusBadgeClass(status: SwarmStatus): string {
  switch (status) {
    case 'active':
      return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    case 'paused':
      return 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'closing':
      return 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25';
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

function formatRepoLabel(envId: string | undefined, repoPath: string): string {
  const parts = repoPath.replace(/[\\/]+$/, '').split(/[\\/]/);
  const base = parts[parts.length - 1] || repoPath;
  return envId && envId !== 'local' ? `${envId}:${base}` : base;
}

function lookupSwarm(swarmId: string, byConversation: Record<string, SwarmView[]>, details: Record<string, SwarmView>): SwarmView | undefined {
  if (details[swarmId]) return details[swarmId];
  for (const list of Object.values(byConversation)) {
    const found = list.find((item) => item.id === swarmId);
    if (found) return found;
  }
  return undefined;
}

export const SwarmCard: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const { t } = useI18n();
  const anchor = entry.swarmCard;
  const swarmId = anchor?.swarmId ?? '';
  const live = useSwarmSelector((s) => lookupSwarm(swarmId, s.byConversation, s.details));
  const detail = useSwarmSelector((s) => (swarmId ? s.details[swarmId] : undefined));
  const approvals = useSwarmSelector((s) => s.approvals);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const botHasPending = Boolean(anchor && approvals.some((req) => req.status === 'pending' && req.botId === anchor.botId));
  const pendingCount = countPendingApprovalsForSwarm(detail, approvals);

  useEffect(() => {
    if (swarmId && botHasPending && !detail) {
      void fetchSwarmDetail(swarmId);
    }
  }, [swarmId, botHasPending, detail]);

  if (!anchor) return null;

  const status: SwarmStatus | undefined = live?.status;
  const title = live?.title || anchor.title || t('swarm.title');
  const goal = live?.goal || anchor.goal;
  const counts = live?.memberCounts;
  const wakeUsed = live?.autoWakeCount;
  const wakeCap = live?.maxAutoWakes;
  const wakePct = wakeUsed !== undefined && wakeCap !== undefined && wakeCap > 0
    ? Math.min(100, Math.round((wakeUsed / wakeCap) * 100))
    : 0;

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
    <div className="my-2 pl-11 flex justify-start max-w-full min-w-0" data-swarm-card={swarmId}>
      <div className="relative w-full max-w-xl overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-sm">
        <div className={`absolute inset-y-0 left-0 w-1 ${status ? statusStripeColor(status) : 'bg-[var(--border-subtle)]'}`} aria-hidden="true" />
        <div className="pl-4 pr-3.5 py-3">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 sm:gap-3">
            <div className="flex items-start gap-2 min-w-0">
              <div className="w-7 h-7 rounded-[var(--radius-sm)] bg-[var(--bg-hover)] flex items-center justify-center text-[var(--accent-brand)] shrink-0 mt-0.5 sm:mt-0">
                <Network className="w-3.5 h-3.5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap sm:flex-nowrap min-w-0">
                  <span className="text-[13px] font-semibold text-[var(--text-primary)] break-words sm:truncate">{title}</span>
                  <span className={`px-1.5 py-0.5 text-[10.5px] font-medium rounded-full border whitespace-nowrap shrink-0 ${status ? statusBadgeClass(status) : 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]'}`}>
                    {status ? t(`swarm.status.${status}`) : t('swarm.card.initializing')}
                  </span>
                  {pendingCount > 0 && (
                    <button
                      type="button"
                      onClick={() => openSwarmDrawer(swarmId, 'changes')}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-medium rounded-full border border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300 whitespace-nowrap cursor-pointer shrink-0"
                    >
                      <ShieldAlert className="w-3 h-3 shrink-0" />
                      <span>{t('swarm.card.pendingApprovals', { count: pendingCount })}</span>
                    </button>
                  )}
                </div>
                {goal && (
                  <p className="text-[12px] text-[var(--text-secondary)] line-clamp-2 mt-0.5">{goal}</p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => openSwarmDrawer(swarmId)}
              className="inline-flex items-center self-start sm:self-auto gap-1 min-h-7 px-2.5 py-1 rounded-[var(--radius-sm)] text-[11.5px] font-medium bg-[var(--accent-brand)] text-white hover:opacity-90 transition-opacity whitespace-nowrap cursor-pointer shrink-0"
            >
              <span>{t('swarm.card.open')}</span>
              <ArrowUpRight className="w-3 h-3 shrink-0" />
            </button>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
            <div className="flex items-center gap-2 flex-wrap">
              {counts ? (
                <>
                  <span>{t('swarm.card.working', { count: counts.working })}</span>
                  <span>·</span>
                  <span>{t('swarm.card.waiting', { count: counts.waiting })}</span>
                  {counts.stopped > 0 && (
                    <>
                      <span>·</span>
                      <span>{t('swarm.card.stopped', { count: counts.stopped })}</span>
                    </>
                  )}
                  {live?.repoPath && (
                    <>
                      <span>·</span>
                      <span className="font-mono text-[10.5px] truncate max-w-[200px]" title={`${live.envId || 'local'} · ${live.repoPath}`}>
                        {formatRepoLabel(live.envId, live.repoPath)}
                      </span>
                    </>
                  )}
                </>
              ) : (
                <span>{t('swarm.card.initializing')}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {(status === 'active' || status === 'paused') && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void togglePause()}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                >
                  {status === 'active' ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  <span>{status === 'active' ? t('swarm.action.pause') : t('swarm.action.resume')}</span>
                </button>
              )}
            </div>
          </div>

          <div className="mt-2">
            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)] mb-1">
              <span>{t('swarm.card.wakeBudget')}</span>
              <span className="tabular-nums">{wakeUsed !== undefined && wakeCap !== undefined ? `${wakeUsed}/${wakeCap}` : '—'}</span>
            </div>
            <div className="h-1 w-full rounded-full bg-[var(--bg-hover)] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${wakePct >= 85 ? 'bg-amber-500' : 'bg-[var(--accent-brand)]'}`}
                style={{ width: `${wakePct}%` }}
              />
            </div>
          </div>
          {actionError && <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400 break-words">{actionError}</p>}
        </div>
      </div>
    </div>
  );
};
