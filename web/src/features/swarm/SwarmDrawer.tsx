import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Circle, Loader2, Network, Pause, Play, X, XCircle } from 'lucide-react';
import type { ApprovalRequest, ModelInfo, SwarmMessageView } from '../../types';
import { closeSwarm, pauseSwarm, resumeSwarm } from '../../lib/api/swarms';
import { SegmentedControl } from '../../ui/SegmentedControl';
import {
  closeSwarmDrawer,
  countPendingApprovalsForSwarm,
  fetchSwarmDetail,
  fetchSwarmMessages,
  refreshActiveSwarmDrawer,
  setSwarmDrawerTab,
  useSwarmSelector,
} from '../../store/swarmStore';
import { SwarmApprovalsChangesTab } from './SwarmApprovalsChangesTab';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmMembersTab } from './SwarmMembersTab';
import { useI18n } from '../../lib/i18n';

const EMPTY_MESSAGES: SwarmMessageView[] = [];

export const SwarmDrawer: React.FC<{
  availableModels: ModelInfo[];
  approvals: ApprovalRequest[];
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
}> = ({ availableModels, approvals, onDecideApproval }) => {
  const { t } = useI18n();
  const swarmId = useSwarmSelector((s) => s.activeDrawerSwarmId);
  const tab = useSwarmSelector((s) => s.activeDrawerTab);
  const swarm = useSwarmSelector((s) => (swarmId ? s.details[swarmId] : undefined));
  const detailError = useSwarmSelector((s) => (swarmId ? s.detailErrors[swarmId] : undefined));
  const messages = useSwarmSelector((s) => (swarmId ? (s.messagesBySwarm[swarmId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const pendingCount = countPendingApprovalsForSwarm(swarm, approvals);

  useEffect(() => {
    setActionError('');
    if (!swarmId) return;
    void fetchSwarmDetail(swarmId);
    void fetchSwarmMessages(swarmId);
  }, [swarmId]);

  useEffect(() => {
    if (!swarmId || typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refreshActiveSwarmDrawer();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [swarmId]);

  if (!swarmId) return null;

  const groupStatusLabel = (status: string): string => {
    switch (status) {
      case 'pending':
      case 'in_progress':
      case 'done':
      case 'blocked':
        return t(`swarm.groupStatus.${status}`);
      default:
        return status;
    }
  };

  const renderGroupStatusIcon = (status: string) => {
    switch (status) {
      case 'done':
        return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-px" aria-hidden="true" />;
      case 'in_progress':
        return <Loader2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 motion-safe:animate-spin shrink-0 mt-px" aria-hidden="true" />;
      case 'blocked':
        return <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0 mt-px" aria-hidden="true" />;
      default:
        return <Circle className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-70 shrink-0 mt-px" aria-hidden="true" />;
    }
  };

  const overviewSummary = swarm?.overview?.summary?.trim() ?? '';
  const overviewGroups = swarm?.overview?.groups ?? [];

  const runAction = async (fn: () => Promise<unknown>, confirmText?: string) => {
    if (busy) return;
    if (confirmText && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmText)) {
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      await fn();
      await Promise.all([fetchSwarmDetail(swarmId), fetchSwarmMessages(swarmId)]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={t('swarm.title')}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={closeSwarmDrawer} aria-hidden="true" />
      <aside className="relative z-10 h-[100dvh] w-full sm:h-full sm:w-[min(760px,94vw)] flex flex-col overscroll-contain bg-[var(--bg-elevated)] text-[var(--text-primary)] sm:border-l sm:border-[var(--border-subtle)] shadow-2xl">
        <div className="px-3.5 sm:px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] sm:pt-3 pb-2.5 sm:pb-3 border-b border-[var(--border-subtle)] shrink-0 space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
            <div className="flex items-start justify-between gap-2 min-w-0">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <Network className="w-4 h-4 text-[var(--accent-brand)] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap sm:flex-nowrap min-w-0">
                    <h2 className="text-[14px] font-semibold leading-snug break-words sm:truncate">{swarm?.title ?? t('swarm.title')}</h2>
                    {swarm && (
                      <span className="px-1.5 py-0.5 rounded-full text-[10.5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                        {t(`swarm.status.${swarm.status}`)}
                      </span>
                    )}
                  </div>
                  {swarm?.goal && (
                    <p className="text-[11.5px] text-[var(--text-muted)] line-clamp-2 sm:line-clamp-none sm:truncate mt-0.5">{swarm.goal}</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                onClick={closeSwarmDrawer}
                className="sm:hidden w-8 h-8 -mr-1 -mt-0.5 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center flex-wrap sm:flex-nowrap gap-1.5 shrink-0">
              {swarm && swarm.status === 'active' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runAction(() => pauseSwarm(swarm.id))}
                  className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Pause className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('swarm.action.pause')}</span>
                </button>
              )}
              {swarm && swarm.status === 'paused' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runAction(() => resumeSwarm(swarm.id, { resetBudget: true }))}
                  className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-white text-[11.5px] hover:opacity-90 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('swarm.action.resumeReset')}</span>
                </button>
              )}
              {swarm && (swarm.status === 'active' || swarm.status === 'paused') && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(() => closeSwarm(swarm.id, { outcome: 'completed' }), t('swarm.confirm.complete'))}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-emerald-500/30 text-[11.5px] text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('swarm.action.complete')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(() => closeSwarm(swarm.id, { outcome: 'cancelled' }), t('swarm.confirm.cancel'))}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/25 text-[11.5px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('swarm.action.cancel')}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                onClick={closeSwarmDrawer}
                className="hidden sm:flex w-7 h-7 rounded-[var(--radius-sm)] items-center justify-center text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {(overviewSummary || overviewGroups.length > 0) && (
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 space-y-1 min-w-0">
              {overviewSummary && (
                <p className="text-[11px] text-[var(--text-muted)] leading-snug line-clamp-2 break-words">
                  {overviewSummary}
                </p>
              )}
              {overviewGroups.length > 0 && (
                <ul className="max-h-36 sm:max-h-40 overflow-y-auto overscroll-contain space-y-1 min-w-0">
                  {overviewGroups.map((g) => {
                    const isDone = g.status === 'done';
                    const isInProgress = g.status === 'in_progress';
                    const isBlocked = g.status === 'blocked';
                    const showStatusBadge = isInProgress || isBlocked;
                    const note = g.note?.trim() ?? '';
                    const statusText = groupStatusLabel(g.status);
                    return (
                      <li key={g.id} className="flex items-start gap-2 min-w-0 text-[11px] leading-snug">
                        {renderGroupStatusIcon(g.status)}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <span
                              title={g.title}
                              className={
                                isDone
                                  ? 'min-w-0 truncate line-through text-[var(--text-muted)]'
                                  : isInProgress
                                    ? 'min-w-0 truncate font-medium text-[var(--text-primary)]'
                                    : isBlocked
                                      ? 'min-w-0 truncate font-medium text-[var(--text-primary)]'
                                      : 'min-w-0 truncate text-[var(--text-secondary)]'
                              }
                            >
                              {g.title}
                            </span>
                            {showStatusBadge ? (
                              <span
                                className={
                                  isBlocked
                                    ? 'text-[10.5px] font-medium text-rose-600 dark:text-rose-400 whitespace-nowrap shrink-0'
                                    : 'text-[10.5px] font-medium text-sky-700 dark:text-sky-300 whitespace-nowrap shrink-0'
                                }
                              >
                                {statusText}
                              </span>
                            ) : (
                              <span className="sr-only">{statusText}</span>
                            )}
                          </div>
                          {note && (
                            <p title={note} className="text-[10.5px] text-[var(--text-muted)] truncate">
                              {note}
                            </p>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          <div className="flex flex-col items-stretch gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2 pt-0.5 sm:pt-1">
            <SegmentedControl<'board' | 'members' | 'changes'>
              value={tab}
              onChange={setSwarmDrawerTab}
              className="w-full max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:w-auto sm:overflow-visible max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1.5 max-sm:[&>button]:text-[11.5px] max-sm:[&>button]:focus-visible:outline-offset-[-2px]"
              options={[
                { value: 'board', label: `${t('swarm.tabs.board')} (${swarm?.boardSeq ?? messages.length})` },
                { value: 'members', label: `${t('swarm.tabs.members')} (${swarm?.members.length ?? 0})` },
                { value: 'changes', label: pendingCount > 0 ? `${t('swarm.tabs.changes')} (${pendingCount})` : t('swarm.tabs.changes') },
              ]}
            />
            {swarm && (
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums sm:text-right">
                {t('swarm.drawer.budget', {
                  wakes: swarm.autoWakeCount,
                  maxWakes: swarm.maxAutoWakes,
                  msgs: swarm.botMessageCount,
                  maxMsgs: swarm.maxBoardMessages,
                })}
              </span>
            )}
          </div>
        </div>

        {actionError && (
          <div className="mx-3.5 sm:mx-4 mt-2 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-[11.5px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
            <span className="break-words">{actionError}</span>
            <button type="button" onClick={() => setActionError('')} className="shrink-0 cursor-pointer" aria-label={t('chat.preview.close')}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0">
          {!swarm ? (
            detailError ? (
              <div className="p-6 space-y-2 text-[12px] text-rose-600 dark:text-rose-400">
                <p className="break-words">{t('swarm.drawer.loadError', { error: detailError })}</p>
                <button
                  type="button"
                  onClick={() => {
                    void fetchSwarmDetail(swarmId);
                    void fetchSwarmMessages(swarmId);
                  }}
                  className="px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {t('swarm.action.retry')}
                </button>
              </div>
            ) : (
              <div className="p-6 text-[12px] text-[var(--text-muted)]">{t('swarm.drawer.loading')}</div>
            )
          ) : tab === 'board' ? (
            <SwarmBoardTab swarm={swarm} messages={messages} />
          ) : tab === 'members' ? (
            <SwarmMembersTab swarm={swarm} availableModels={availableModels} />
          ) : (
            <SwarmApprovalsChangesTab swarm={swarm} liveApprovals={approvals} onDecideApproval={onDecideApproval} />
          )}
        </div>
      </aside>
    </div>
  );
};
