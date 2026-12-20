import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Network,
  PauseCircle,
  Play,
  XCircle,
} from 'lucide-react';
import type { SwarmView, ThreadEntry } from '../../types';
import { closeSwarm, resumeSwarm, retrySwarmCoordinator } from '../../lib/api/swarms';
import {
  fetchSwarmDetail,
  openCoordinatorTranscript,
  openSwarmDrawer,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { SystemNoteRow } from '../chat/entry/StructuredEntryRows';
import { formatShortClock, resolvePauseReasonKey } from './swarmDisplay';

const SUMMARY_COLLAPSE_CHARS = 240;
const SUMMARY_COLLAPSE_LINES = 4;

function lookupSwarm(
  swarmId: string,
  byConversation: Record<string, SwarmView[]>,
  details: Record<string, SwarmView>,
): SwarmView | undefined {
  if (details[swarmId]) return details[swarmId];
  for (const list of Object.values(byConversation)) {
    const found = list.find((item) => item.id === swarmId);
    if (found) return found;
  }
  return undefined;
}

function isLongSummary(text: string): boolean {
  if (text.length > SUMMARY_COLLAPSE_CHARS) return true;
  return text.split('\n').length > SUMMARY_COLLAPSE_LINES;
}

export const SwarmNoticeRow: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const { t } = useI18n();
  const notice = entry.swarmNotice;
  const swarmId = notice?.swarmId ?? '';
  const live = useSwarmSelector((s) => (swarmId ? lookupSwarm(swarmId, s.byConversation, s.details) : undefined));
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [closePickerOpen, setClosePickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retriedKey, setRetriedKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');

  if (!notice) return null;

  const title = live?.title || t('swarm.title');
  const hasWorkSession = live ? Boolean(live.coordinatorWorkConversationId?.trim()) : Boolean(notice.hasWorkSession);
  const clock = formatShortClock(notice.at ?? entry.ts);
  const fallbackText = (entry.text ?? '').trim();

  const pauseReasonRaw = notice.pauseReason?.trim() ?? '';
  const pauseReasonKey = pauseReasonRaw ? resolvePauseReasonKey(pauseReasonRaw) : null;
  const pauseReasonLabel = pauseReasonKey ? t(`swarm.pauseReason.${pauseReasonKey}`) : pauseReasonRaw;

  let stripeClass = 'bg-[var(--accent-brand)]';
  let surfaceClass = 'border-[var(--border-subtle)] bg-[var(--bg-surface)]';
  let icon: React.ReactNode = <Network className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0 mt-0.5" aria-hidden="true" />;
  let heading = '';
  let detailText = '';

  if (notice.event === 'paused') {
    stripeClass = 'bg-amber-500';
    surfaceClass = 'border-amber-500/30 bg-amber-500/5';
    icon = <PauseCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />;
    heading = t('swarm.notice.paused', { title });
    detailText = pauseReasonLabel ? t('swarm.notice.pauseReason', { reason: pauseReasonLabel }) : fallbackText;
  } else if (notice.event === 'closed') {
    if (notice.outcome === 'completed') {
      stripeClass = 'bg-emerald-500';
      surfaceClass = 'border-emerald-500/30 bg-emerald-500/5';
      icon = <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />;
      heading = t('swarm.notice.closedCompleted', { title });
    } else if (notice.outcome === 'cancelled') {
      stripeClass = 'bg-rose-500';
      surfaceClass = 'border-rose-500/30 bg-rose-500/5';
      icon = <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />;
      heading = t('swarm.notice.closedCancelled', { title });
    } else {
      heading = t('swarm.notice.closedDefault', { title });
    }
    detailText = notice.summary?.trim() || fallbackText;
  } else if (notice.event === 'coordinator_failed') {
    stripeClass = 'bg-amber-500';
    surfaceClass = 'border-amber-500/35 bg-amber-500/10';
    icon = <AlertTriangle className="w-3.5 h-3.5 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />;
    heading = t('swarm.notice.coordinatorFailed', { title });
    detailText = notice.summary?.trim() || fallbackText;
  } else if (notice.event === 'stalled') {
    stripeClass = 'bg-amber-500';
    surfaceClass = 'border-amber-500/35 bg-amber-500/10';
    icon = <AlertTriangle className="w-3.5 h-3.5 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />;
    heading = t('swarm.notice.stalled', { title });
    detailText = notice.summary?.trim() || fallbackText;
  } else {
    return <SystemNoteRow entry={entry} />;
  }

  const collapsible = notice.event === 'closed' && isLongSummary(detailText);
  const canInlinePauseControls = notice.event === 'paused' && live?.status === 'paused';
  const retryKey = `${notice.swarmId}:${entry.id}`;
  const retrySent = retriedKey === retryKey;
  const canRetryCoordinator =
    live?.status === 'active' &&
    (notice.event === 'stalled' ||
      (notice.event === 'coordinator_failed' && live.coordinatorStatus === 'failed'));

  const handleRetryCoordinator = async () => {
    if (busy || retrySent) return;
    setBusy(true);
    setActionError('');
    try {
      await retrySwarmCoordinator(notice.swarmId);
      setRetriedKey(retryKey);
      await fetchSwarmDetail(notice.swarmId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await resumeSwarm(notice.swarmId, { resetBudget: true });
      await fetchSwarmDetail(notice.swarmId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClose = async (outcome: 'completed' | 'cancelled') => {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await closeSwarm(notice.swarmId, { outcome });
      await fetchSwarmDetail(notice.swarmId);
      setClosePickerOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const secondaryBtnClass =
    'inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]';
  const primaryBtnClass =
    'inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 py-0.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]';

  return (
    <div
      className="my-2 pl-11 flex justify-start max-w-full min-w-0"
      role="note"
      data-swarm-notice={notice.event}
      data-swarm-id={notice.swarmId}
    >
      <div className={`relative w-full max-w-xl overflow-hidden rounded-[var(--radius-md)] border ${surfaceClass}`}>
        <div className={`absolute inset-y-0 left-0 w-1 ${stripeClass}`} aria-hidden="true" />
        <div className="pl-3.5 pr-3 py-2 space-y-1.5">
          <div className="flex items-start gap-2 min-w-0">
            {icon}
            <div className="flex-1 min-w-0 space-y-1">
              <div className="flex items-baseline justify-between gap-2 min-w-0">
                <span className="text-[12px] font-semibold text-[var(--text-primary)] break-words min-w-0">
                  {heading}
                </span>
                {clock && (
                  <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums shrink-0">{clock}</span>
                )}
              </div>
              {detailText && (
                <div>
                  <p
                    className={`text-[11.5px] leading-snug text-[var(--text-secondary)] whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${
                      collapsible && !summaryExpanded ? 'line-clamp-4' : ''
                    }`}
                  >
                    {detailText}
                  </p>
                  {collapsible && (
                    <button
                      type="button"
                      aria-expanded={summaryExpanded}
                      onClick={() => setSummaryExpanded((prev) => !prev)}
                      className="mt-0.5 text-[10.5px] font-medium text-[var(--accent-brand)] hover:underline cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
                    >
                      {t(summaryExpanded ? 'swarm.notice.collapseSummary' : 'swarm.notice.expandSummary')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center flex-wrap gap-1.5 pl-[22px]">
            {notice.event === 'coordinator_failed' || notice.event === 'stalled' ? (
              <>
                {canRetryCoordinator && (
                  <button
                    type="button"
                    data-testid="swarm-notice-retry-btn"
                    disabled={busy || retrySent}
                    onClick={() => void handleRetryCoordinator()}
                    className={primaryBtnClass}
                  >
                    {t('swarm.action.retryCoordinator')}
                  </button>
                )}
                {hasWorkSession && (
                  <button
                    type="button"
                    data-testid="swarm-notice-transcript-btn"
                    onClick={() => openCoordinatorTranscript(notice.swarmId)}
                    className={canRetryCoordinator ? secondaryBtnClass : primaryBtnClass}
                  >
                    {t('swarm.coordinator.openTranscriptShort')}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="swarm-notice-open-btn"
                  onClick={() => openSwarmDrawer(notice.swarmId, 'progress')}
                  className={canRetryCoordinator || hasWorkSession ? secondaryBtnClass : primaryBtnClass}
                >
                  {t('swarm.notice.viewSwarm')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="swarm-notice-open-btn"
                  onClick={() => openSwarmDrawer(notice.swarmId, 'progress')}
                  className={secondaryBtnClass}
                >
                  {notice.event === 'closed' ? t('swarm.notice.viewConclusion') : t('swarm.notice.viewSwarm')}
                </button>
                {hasWorkSession && (
                  <button
                    type="button"
                    data-testid="swarm-notice-transcript-btn"
                    onClick={() => openCoordinatorTranscript(notice.swarmId)}
                    className={secondaryBtnClass}
                  >
                    {t('swarm.coordinator.openTranscriptShort')}
                  </button>
                )}
                {canInlinePauseControls && !closePickerOpen && (
                  <>
                    <button
                      type="button"
                      data-testid="swarm-notice-resume-btn"
                      disabled={busy}
                      onClick={() => void handleResume()}
                      className={primaryBtnClass}
                    >
                      <Play className="w-3 h-3 shrink-0" aria-hidden="true" />
                      <span>{t('swarm.action.resume')}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="swarm-notice-close-btn"
                      disabled={busy}
                      onClick={() => setClosePickerOpen(true)}
                      className={secondaryBtnClass}
                    >
                      {t('swarm.notice.closeAction')}
                    </button>
                  </>
                )}
                {canInlinePauseControls && closePickerOpen && (
                  <>
                    <button
                      type="button"
                      data-testid="swarm-notice-confirm-complete"
                      disabled={busy}
                      onClick={() => void handleClose('completed')}
                      className="inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 py-0.5 rounded-[var(--radius-sm)] bg-emerald-600 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
                    >
                      {t('swarm.closeDialog.confirmComplete')}
                    </button>
                    <button
                      type="button"
                      data-testid="swarm-notice-confirm-cancel"
                      disabled={busy}
                      onClick={() => void handleClose('cancelled')}
                      className="inline-flex items-center gap-1 min-h-7 sm:min-h-6 px-2 py-0.5 rounded-[var(--radius-sm)] bg-rose-600 text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
                    >
                      {t('swarm.closeDialog.confirmCancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setClosePickerOpen(false)}
                      className={secondaryBtnClass}
                    >
                      {t('swarm.closeDialog.cancelBtn')}
                    </button>
                  </>
                )}
              </>
            )}
          </div>

          {actionError && (
            <p className="pl-[22px] text-[11px] text-rose-600 dark:text-rose-400 break-words">{actionError}</p>
          )}
        </div>
      </div>
    </div>
  );
};
