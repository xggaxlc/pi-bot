import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Network, Pause, Play, X, XCircle } from 'lucide-react';
import type { ModelInfo, SwarmMessageView, SwarmStatus } from '../../types';
import { closeSwarm, pauseSwarm, resumeSwarm } from '../../lib/api/swarms';
import { DIALOG_EXIT_MS, SHEET_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { DialogShell } from '../../ui/DialogShell';
import { SegmentedControl } from '../../ui/SegmentedControl';
import {
  closeSwarmDrawer,
  fetchSwarmDetail,
  fetchSwarmMessages,
  refreshActiveSwarmDrawer,
  setSwarmDrawerTab,
  useSwarmSelector,
  type SwarmDrawerTab,
} from '../../store/swarmStore';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmCoordinatorTranscriptHost } from './SwarmCoordinatorTranscriptHost';
import { SwarmMembersTab } from './SwarmMembersTab';
import { SwarmProgressTab } from './SwarmProgressTab';
import { isSwarmTerminal, resolvePauseReasonKey } from './swarmDisplay';
import { useI18n } from '../../lib/i18n';

const EMPTY_MESSAGES: SwarmMessageView[] = [];

function drawerStatusBadgeClass(status: SwarmStatus): string {
  switch (status) {
    case 'active':
      return 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    case 'paused':
      return 'bg-amber-500/[0.12] text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'closing':
      return 'bg-sky-500/[0.12] text-sky-700 dark:text-sky-300 border-sky-500/25';
    case 'completed':
      return 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    case 'cancelled':
      return 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20';
  }
}

export const SwarmDrawer: React.FC<{
  availableModels: ModelInfo[];
}> = ({ availableModels }) => {
  const { t } = useI18n();
  const swarmId = useSwarmSelector((s) => s.activeDrawerSwarmId);
  const drawerPresence = usePresenceValue(swarmId, SHEET_EXIT_MS);
  const retainedSwarmId = drawerPresence.value ?? null;
  const tab = useSwarmSelector((s) => s.activeDrawerTab);
  const swarm = useSwarmSelector((s) => (retainedSwarmId ? s.details[retainedSwarmId] : undefined));
  const detailError = useSwarmSelector((s) => (retainedSwarmId ? s.detailErrors[retainedSwarmId] : undefined));
  const messages = useSwarmSelector((s) => (retainedSwarmId ? (s.messagesBySwarm[retainedSwarmId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [closeOutcome, setCloseOutcome] = useState<'completed' | 'cancelled' | null>(null);
  const [closeSummary, setCloseSummary] = useState('');
  const [closeError, setCloseError] = useState('');
  const closeConfirmPresence = usePresenceValue(swarm && closeOutcome ? closeOutcome : null, DIALOG_EXIT_MS);
  const retainedCloseOutcome = closeConfirmPresence.value ?? null;
  const asideRef = useRef<HTMLElement | null>(null);
  const desktopCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setActionError('');
    setGoalExpanded(false);
    setCloseOutcome(null);
    setCloseSummary('');
    setCloseError('');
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

  useEffect(() => {
    if (!swarmId || typeof document === 'undefined') return;
    prevFocusRef.current = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = typeof window !== 'undefined'
      ? window.setTimeout(() => {
          const candidates = [desktopCloseBtnRef.current, mobileCloseBtnRef.current].filter(
            (el): el is HTMLButtonElement => Boolean(el),
          );
          const visibleBtn = candidates.find((el) => typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
          if (visibleBtn) visibleBtn.focus();
          else asideRef.current?.focus();
        }, 0)
      : null;

    const getFocusable = (): HTMLElement[] => {
      const root = asideRef.current;
      if (!root) return [];
      const selector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      return [...root.querySelectorAll<HTMLElement>(selector)].filter((el) => {
        if (el.getAttribute('aria-hidden') === 'true') return false;
        const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : [];
        return rects.length > 0;
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const drawerEl = asideRef.current;
      if (!drawerEl) return;
      const allDialogs = document.querySelectorAll('[role="dialog"]');
      if (allDialogs.length > 0 && allDialogs[allDialogs.length - 1] !== drawerEl) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSwarmDrawer();
        return;
      }
      if (e.key === 'Tab') {
        const focusable = getFocusable();
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !asideRef.current?.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      if (focusTimer !== null && typeof window !== 'undefined') window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown);
      prevFocusRef.current?.focus?.();
      prevFocusRef.current = null;
    };
  }, [swarmId]);

  if (!drawerPresence.present || !retainedSwarmId) return null;

  const terminal = isSwarmTerminal(swarm?.status);
  const isGoalLong = Boolean(swarm?.goal && Array.from(swarm.goal).length > 72);
  const nearBudget =
    Boolean(swarm) &&
    ((swarm!.maxAutoWakes > 0 && swarm!.autoWakeCount / swarm!.maxAutoWakes >= 0.75) ||
      (swarm!.maxBoardMessages > 0 && swarm!.botMessageCount / swarm!.maxBoardMessages >= 0.75));
  const wakesLeft = swarm ? Math.max(0, swarm.maxAutoWakes - swarm.autoWakeCount) : 0;
  const msgsLeft = swarm ? Math.max(0, swarm.maxBoardMessages - swarm.botMessageCount) : 0;
  const pauseReasonKey = resolvePauseReasonKey(swarm?.pauseReason);
  const pauseReasonText =
    swarm?.status === 'paused'
      ? pauseReasonKey
        ? t(`swarm.pauseReason.${pauseReasonKey}`)
        : swarm.pauseReason?.trim() || ''
      : '';
  const closeSummaryLen = Array.from(closeSummary).length;

  const runAction = async (fn: () => Promise<unknown>, confirmText?: string): Promise<boolean> => {
    if (busy || !swarmId) return false;
    if (confirmText && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmText)) {
      return false;
    }
    setBusy(true);
    setActionError('');
    try {
      await fn();
      await Promise.all([fetchSwarmDetail(swarmId), fetchSwarmMessages(swarmId)]);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmClose = async () => {
    if (!swarm || !closeOutcome || busy || !swarmId) return;
    const trimmed = closeSummary.trim();
    const clipped = trimmed ? Array.from(trimmed).slice(0, 1000).join('') : '';
    setBusy(true);
    setCloseError('');
    setActionError('');
    try {
      await closeSwarm(swarm.id, {
        outcome: closeOutcome,
        ...(clipped ? { summary: clipped } : {}),
      });
      await Promise.all([fetchSwarmDetail(swarmId), fetchSwarmMessages(swarmId)]);
      setCloseOutcome(null);
      setCloseSummary('');
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`fixed inset-0 z-50 flex justify-end ${drawerPresence.visible ? '' : 'pointer-events-none'}`}>
      <div className={`absolute inset-0 bg-black/40 backdrop-blur-sm ${drawerPresence.visible ? 'animate-in fade-in' : 'animate-out fade-out pointer-events-none'}`} onClick={drawerPresence.visible ? closeSwarmDrawer : undefined} aria-hidden="true" />
      <aside ref={asideRef} role="dialog" aria-modal="true" aria-label={t('swarm.title')} data-mobile-fullscreen="true" tabIndex={-1} className={`relative z-10 h-[100dvh] w-full sm:h-full sm:w-[min(860px,94vw)] flex flex-col overscroll-contain bg-[var(--bg-elevated)] text-[var(--text-primary)] sm:border-l sm:border-[var(--border-subtle)] shadow-2xl focus:outline-none ${drawerPresence.visible ? 'animate-sheet-right' : 'animate-sheet-right-out pointer-events-none'}`}>
        <div className="px-3.5 sm:px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] sm:pt-3 pb-2.5 sm:pb-3 border-b border-[var(--border-subtle)] shrink-0 space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
            <div className="flex items-start justify-between gap-2 min-w-0">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <Network className="w-4 h-4 text-[var(--accent-brand)] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap sm:flex-nowrap min-w-0">
                    <h2 className="text-[14px] font-semibold leading-snug break-words sm:truncate">{swarm?.title ?? t('swarm.title')}</h2>
                    {swarm && (
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium border whitespace-nowrap shrink-0 ${drawerStatusBadgeClass(swarm.status)}`}
                      >
                        {swarm.status === 'completed' && <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />}
                        {swarm.status === 'cancelled' && <XCircle className="w-3 h-3 shrink-0" aria-hidden="true" />}
                        <span>{t(`swarm.status.${swarm.status}`)}</span>
                      </span>
                    )}
                    {pauseReasonText && (
                      <span
                        data-testid="swarm-pause-reason"
                        className="text-[10.5px] font-medium text-amber-700 dark:text-amber-300 truncate min-w-0"
                        title={pauseReasonText}
                      >
                        {pauseReasonText}
                      </span>
                    )}
                  </div>
                  {swarm?.goal && (
                    <div className="mt-0.5">
                      <p
                        className={`text-[11.5px] text-[var(--text-muted)] leading-snug break-words ${
                          goalExpanded ? '' : 'line-clamp-2 sm:line-clamp-1'
                        }`}
                      >
                        {swarm.goal}
                      </p>
                      {isGoalLong && (
                        <button
                          type="button"
                          aria-expanded={goalExpanded}
                          onClick={() => setGoalExpanded((prev) => !prev)}
                          className="text-[10.5px] text-[var(--accent-brand)] hover:opacity-80 cursor-pointer mt-0.5"
                        >
                          {t(goalExpanded ? 'swarm.drawer.collapseGoal' : 'swarm.drawer.expandGoal')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <button
                ref={mobileCloseBtnRef}
                type="button"
                aria-label={t('swarm.drawer.close')}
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
                    data-testid="swarm-action-complete"
                    disabled={busy}
                    onClick={() => {
                      setCloseError('');
                      setCloseSummary('');
                      setCloseOutcome('completed');
                    }}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-emerald-500/30 text-[11.5px] text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('swarm.action.complete')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="swarm-action-cancel"
                    disabled={busy}
                    onClick={() => {
                      setCloseError('');
                      setCloseSummary('');
                      setCloseOutcome('cancelled');
                    }}
                    className="inline-flex items-center gap-1 min-h-7 px-2.5 sm:px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/25 text-[11.5px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('swarm.action.cancel')}</span>
                  </button>
                </>
              )}
              <button
                ref={desktopCloseBtnRef}
                type="button"
                aria-label={t('swarm.drawer.close')}
                onClick={closeSwarmDrawer}
                className="hidden sm:flex w-7 h-7 rounded-[var(--radius-sm)] items-center justify-center text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex flex-col items-stretch gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2 pt-0.5 sm:pt-1">
            <SegmentedControl<SwarmDrawerTab>
              value={tab}
              onChange={setSwarmDrawerTab}
              className="w-full max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:w-auto sm:overflow-visible max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1.5 max-sm:[&>button]:text-[11.5px] max-sm:[&>button]:focus-visible:outline-offset-[-2px]"
              options={[
                { value: 'progress', label: t('swarm.tabs.progress') },
                { value: 'board', label: `${t('swarm.tabs.board')} (${swarm?.boardSeq ?? messages.length})` },
                { value: 'members', label: `${t('swarm.tabs.members')} (${swarm?.members.length ?? 0})` },
              ]}
            />
            {swarm && !terminal && nearBudget && (
              <span
                data-testid="swarm-drawer-budget"
                title={t('swarm.drawer.budgetTitle', {
                  wakes: swarm.autoWakeCount,
                  maxWakes: swarm.maxAutoWakes,
                  wakesLeft,
                  msgs: swarm.botMessageCount,
                  maxMsgs: swarm.maxBoardMessages,
                  msgsLeft,
                })}
                className={`text-[11px] tabular-nums sm:text-right ${
                  nearBudget ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-[var(--text-muted)]'
                }`}
              >
                {t('swarm.drawer.budget', {
                  wakesLeft,
                  maxWakes: swarm.maxAutoWakes,
                  msgsLeft,
                  maxMsgs: swarm.maxBoardMessages,
                })}
              </span>
            )}
          </div>
        </div>

        {actionError && (
          <div className="mx-3.5 sm:mx-4 mt-2 rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-[11.5px] text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
            <span className="break-words">{actionError}</span>
            <button type="button" onClick={() => setActionError('')} className="shrink-0 cursor-pointer" aria-label={t('swarm.drawer.dismissError')}>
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
                    void fetchSwarmDetail(retainedSwarmId);
                    void fetchSwarmMessages(retainedSwarmId);
                  }}
                  className="px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {t('swarm.action.retry')}
                </button>
              </div>
            ) : (
              <div className="p-6 text-[12px] text-[var(--text-muted)]">{t('swarm.drawer.loading')}</div>
            )
          ) : tab === 'progress' ? (
            <SwarmProgressTab swarm={swarm} messages={messages} />
          ) : tab === 'board' ? (
            <SwarmBoardTab swarm={swarm} messages={messages} />
          ) : (
            <SwarmMembersTab swarm={swarm} availableModels={availableModels} messages={messages} />
          )}
        </div>
      </aside>
      {swarm && closeConfirmPresence.present && retainedCloseOutcome && (
        <DialogShell
          open={closeConfirmPresence.visible}
          onOpenChange={(open) => {
            if (!open && !busy) {
              setCloseOutcome(null);
              setCloseError('');
            }
          }}
          title={t(retainedCloseOutcome === 'completed' ? 'swarm.closeDialog.completeTitle' : 'swarm.closeDialog.cancelTitle')}
          description={t(retainedCloseOutcome === 'completed' ? 'swarm.confirm.complete' : 'swarm.confirm.cancel')}
          maxWidthClassName="max-w-md"
          footer={
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setCloseOutcome(null);
                  setCloseError('');
                }}
                className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
              >
                {t('swarm.closeDialog.cancelBtn')}
              </button>
              <button
                type="button"
                data-testid="swarm-close-confirm"
                disabled={busy}
                onClick={() => void handleConfirmClose()}
                className={`px-3 py-1.5 rounded-[var(--radius-sm)] text-[12px] font-medium text-white disabled:opacity-50 cursor-pointer ${
                  retainedCloseOutcome === 'completed'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {t(retainedCloseOutcome === 'completed' ? 'swarm.closeDialog.confirmComplete' : 'swarm.closeDialog.confirmCancel')}
              </button>
            </>
          }
        >
          <div className="space-y-2">
            <label htmlFor="swarm-close-summary" className="block text-[12px] font-medium text-[var(--text-secondary)]">
              {t('swarm.closeDialog.summaryLabel')}
            </label>
            <textarea
              id="swarm-close-summary"
              data-testid="swarm-close-summary-input"
              rows={3}
              maxLength={1000}
              value={closeSummary}
              onChange={(e) => setCloseSummary(e.target.value)}
              placeholder={t('swarm.closeDialog.summaryPlaceholder')}
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] resize-none"
            />
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span className="text-rose-600 dark:text-rose-400 break-words">{closeError}</span>
              <span className="tabular-nums shrink-0">{closeSummaryLen}/1000</span>
            </div>
          </div>
        </DialogShell>
      )}
      <SwarmCoordinatorTranscriptHost />
    </div>
  );
};
