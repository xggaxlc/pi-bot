import React, { Suspense, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Loader2,
  PauseCircle,
  Play,
  Radio,
  XCircle,
} from 'lucide-react';
import type { SwarmDetailView, SwarmMemberView, SwarmMessageView } from '../../types';
import { InlineMarkdown } from '../../components/InlineMarkdown';
import { resumeSwarm, retrySwarmCoordinator } from '../../lib/api/swarms';
import {
  fetchSwarmDetail,
  fetchSwarmMessages,
  loadOlderSwarmMessages,
  openCoordinatorTranscript,
  openSwarmBoardAtSeq,
  setSwarmDrawerTab,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { getServerNow, subscribeSwarmIdleTick } from './swarmIdleClock';
import { SwarmMessageBadge } from './SwarmMessageBadge';
import {
  formatShortClock,
  formatSwarmDuration,
  isKeyBoardMessage,
  isOverviewSummaryRedundant,
  isSwarmTerminal,
  parseAutoFallbackBody,
  parseCloseSystemMessage,
  stripMarkdownPreview,
} from './swarmDisplay';
import { SwarmFlowDiagram } from './SwarmFlowDiagram';
import { buildSwarmFlowModel, deriveSwarmHeadline } from './swarmFlowLayout';
import { SwarmMemberTranscriptDialog } from './SwarmMemberTranscriptDialog';
import { SwarmRunDetails } from './SwarmRunDetails';

const EMPTY_MESSAGES: SwarmMessageView[] = [];

function renderGroupStatusIcon(status: string) {
  switch (status) {
    case 'done':
      return <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />;
    case 'in_progress':
      return <Loader2 className="w-4 h-4 text-sky-600 dark:text-sky-400 motion-safe:animate-spin shrink-0 mt-0.5" aria-hidden="true" />;
    case 'blocked':
      return <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />;
    default:
      return <Circle className="w-4 h-4 text-[var(--text-muted)] opacity-70 shrink-0 mt-0.5" aria-hidden="true" />;
  }
}

export const SwarmProgressTab: React.FC<{
  swarm: SwarmDetailView;
  messages?: SwarmMessageView[];
}> = ({ swarm, messages = EMPTY_MESSAGES }) => {
  const { t } = useI18n();
  const loadedInitial = useSwarmSelector((s) => s.loadedInitialBySwarm[swarm.id] === true);
  const messagesError = useSwarmSelector((s) => s.messagesErrors[swarm.id]);
  const hasOlder = useSwarmSelector((s) => s.hasOlderBySwarm[swarm.id] === true);
  const loadingOlder = useSwarmSelector((s) => s.loadingOlderBySwarm[swarm.id] === true);
  const terminal = isSwarmTerminal(swarm.status);
  const [nowTick, setNowTick] = useState(() => getServerNow());
  const [retryingCoordinator, setRetryingCoordinator] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [actionErrorState, setActionErrorState] = useState<{ swarmId: string; message: string } | null>(null);
  const [viewingMemberName, setViewingMemberName] = useState<string | null>(null);

  useEffect(() => {
    if (terminal) return;
    const now = Date.now();
    setNowTick(getServerNow(now));
    const unsubIdle = subscribeSwarmIdleTick((serverNow) => setNowTick(serverNow));
    if (!Number.isFinite(swarm.createdAt) || swarm.createdAt <= 0) return unsubIdle;
    const start = swarm.createdAt <= now ? swarm.createdAt : now;
    const unsubMinute = subscribeElapsedMinuteTick(start, () => setNowTick(getServerNow()));
    return () => {
      unsubIdle();
      unsubMinute();
    };
  }, [terminal, swarm.createdAt]);

  useEffect(() => {
    setViewingMemberName(null);
  }, [swarm.id]);

  const overviewSummary = swarm.overview?.summary?.trim() ?? '';
  const overviewGroups = swarm.overview?.groups ?? [];
  const headline = useMemo(() => deriveSwarmHeadline(swarm, messages), [swarm, messages]);
  const flowModel = useMemo(
    () => buildSwarmFlowModel(swarm, messages, { hasOlder, historyComplete: loadedInitial }),
    [swarm, messages, hasOlder, loadedInitial],
  );
  const closeSummary = headline.closeSummary;
  const showOverviewSummary =
    Boolean(overviewSummary) &&
    !isOverviewSummaryRedundant(overviewSummary, swarm.goal) &&
    !(terminal && closeSummary && isOverviewSummaryRedundant(overviewSummary, closeSummary));

  const viewingMember: SwarmMemberView | undefined = viewingMemberName
    ? swarm.members.find((m) => m.name === viewingMemberName)
    : undefined;
  const viewingMemberPresence = usePresenceValue(viewingMember ?? null, DIALOG_HOST_EXIT_MS);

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

  const authorLabel = (name: string): string => {
    if (name === 'coordinator') return t('swarm.board.coordinator');
    if (name === 'user') return t('swarm.board.user');
    return name;
  };

  const pauseReasonLabel = headline.pauseReasonKey
    ? t(`swarm.pauseReason.${headline.pauseReasonKey}`)
    : headline.pauseReasonRaw;
  const hasCoordinatorWorkSession = Boolean(swarm.coordinatorWorkConversationId?.trim());
  const canRetryCoordinator = swarm.status === 'active' && headline.coordinatorFailed;
  const actionError = actionErrorState && actionErrorState.swarmId === swarm.id ? actionErrorState.message : '';

  const handleRetryCoordinator = async () => {
    if (!canRetryCoordinator || retryingCoordinator) return;
    const targetSwarmId = swarm.id;
    setRetryingCoordinator(true);
    setActionErrorState(null);
    try {
      await retrySwarmCoordinator(targetSwarmId);
      await fetchSwarmDetail(targetSwarmId);
    } catch (err) {
      setActionErrorState({ swarmId: targetSwarmId, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setRetryingCoordinator(false);
    }
  };

  const handleResume = async () => {
    if (swarm.status !== 'paused' || resuming) return;
    const targetSwarmId = swarm.id;
    setResuming(true);
    setActionErrorState(null);
    try {
      await resumeSwarm(targetSwarmId, { resetBudget: true });
      await Promise.all([fetchSwarmDetail(targetSwarmId), fetchSwarmMessages(targetSwarmId)]);
    } catch (err) {
      setActionErrorState({ swarmId: targetSwarmId, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setResuming(false);
    }
  };

  const durationMs =
    swarm.closedAt && swarm.createdAt
      ? Math.max(0, swarm.closedAt - swarm.createdAt)
      : Math.max(0, Math.max(swarm.updatedAt, nowTick) - swarm.createdAt);
  const durationText = formatSwarmDuration(durationMs);

  const coordinatorStatusLabel = (
    status: NonNullable<typeof headline.coordinatorStatus>,
  ): string =>
    status === 'failed'
      ? t('swarm.coordinator.status.failed')
      : `${t('swarm.flow.coordinatorLabel')} · ${t(`swarm.coordinator.status.${status}`)}`;

  const formatProgressText = (): string => {
    const p = flowModel.progress;
    if (!p) return '';
    if (p.target === 'verifier' && p.reviewCounts) {
      const rc = p.reviewCounts;
      const parts: string[] = [];
      if (rc.passed > 0) parts.push(t('swarm.flow.progressPassed', { count: rc.passed }));
      if (rc.rejected > 0) parts.push(t('swarm.flow.progressRejected', { count: rc.rejected }));
      if (rc.pendingReview > 0) parts.push(t('swarm.flow.progressPendingReview', { count: rc.pendingReview }));
      if (rc.waitingReview > 0) parts.push(t('swarm.flow.progressWaitingReview', { count: rc.waitingReview }));
      if (rc.notHandedOff > 0) parts.push(t('swarm.flow.progressNotHandedOff', { count: rc.notHandedOff }));
      return parts.join(' · ');
    }
    return p.target === 'verifier'
      ? t('swarm.flow.headlineProgressVerifier', { handedOff: p.handedOff, total: p.total })
      : t('swarm.flow.headlineProgressCoordinator', { handedOff: p.handedOff, total: p.total });
  };

  const headlineSentence = (): string => {
    const progressText = formatProgressText();
    if (headline.kind === 'paused') {
      const base = pauseReasonLabel
        ? t('swarm.flow.headlinePaused', { reason: pauseReasonLabel })
        : t('swarm.flow.headlinePausedNoReason');
      return progressText ? `${base} · ${progressText}` : base;
    }
    if (headline.kind === 'failed') {
      let base = '';
      if (headline.coordinatorFailed && headline.failedMembers.length > 0) {
        base = t('swarm.flow.headlineFailedBoth', { count: headline.failedMembers.length });
      } else if (headline.coordinatorFailed) {
        base = headline.coordinatorLastError
          ? t('swarm.flow.headlineFailedCoord', { error: headline.coordinatorLastError })
          : t('swarm.coordinator.status.failed');
      } else {
        const names = headline.failedMembers.slice(0, 2).map((m) => m.name).join('、');
        base =
          headline.failedMembers.length <= 2
            ? t('swarm.flow.headlineFailedMembers', { names })
            : t('swarm.flow.headlineFailedMembersMany', {
                names,
                count: headline.failedMembers.length,
              });
      }
      return progressText ? `${base} · ${progressText}` : base;
    }
    if (headline.kind === 'closing') {
      const base = t('swarm.flow.headlineClosing');
      return progressText ? `${base} · ${progressText}` : base;
    }
    const decisionText =
      headline.kind === 'active' && headline.openDecisionCount > 0
        ? t('swarm.flow.headlineOpenDecisions', { count: headline.openDecisionCount })
        : '';
    if (swarm.members.length === 0) {
      const empty = t('swarm.flow.headlineActiveEmpty');
      return decisionText ? `${empty} · ${decisionText}` : empty;
    }
    let base = '';
    if (progressText) {
      const parts = [progressText];
      if (swarm.memberCounts.working > 0) {
        parts.push(t('swarm.flow.headlineWorkingCount', { count: swarm.memberCounts.working }));
      } else if (swarm.memberCounts.waiting > 0) {
        parts.push(t('swarm.flow.headlineWaitingCount', { count: swarm.memberCounts.waiting }));
      }
      base = parts.join(' · ');
    } else {
      base = t('swarm.flow.headlineActiveSummary', {
        working: swarm.memberCounts.working,
        waiting: swarm.memberCounts.waiting,
      });
    }
    const withDecisions = decisionText ? `${base} · ${decisionText}` : base;
    return headline.stoppedNoErrorCount > 0
      ? `${withDecisions} ${t('swarm.flow.headlineActiveStoppedNote', { count: headline.stoppedNoErrorCount })}`
      : withDecisions;
  };

  const hasHeavyActions =
    headline.kind === 'paused' ||
    canRetryCoordinator ||
    headline.failedMembers.length > 0 ||
    headline.stoppedNoErrorCount > 0;

  const recentHighlights = useMemo(() => {
    const picked: SwarmMessageView[] = [];
    for (let i = messages.length - 1; i >= 0 && picked.length < 3; i -= 1) {
      const msg = messages[i]!;
      if (parseCloseSystemMessage(msg)) continue;
      if (isKeyBoardMessage(msg)) picked.push(msg);
    }
    return picked;
  }, [messages]);

  const totalCount = overviewGroups.length;
  const doneCount = overviewGroups.filter((g) => g.status === 'done').length;
  const inProgressCount = overviewGroups.filter((g) => g.status === 'in_progress').length;
  const blockedCount = overviewGroups.filter((g) => g.status === 'blocked').length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const hasAnyBodyContent =
    terminal ||
    showOverviewSummary ||
    totalCount > 0 ||
    recentHighlights.length > 0 ||
    swarm.members.length > 0 ||
    hasCoordinatorWorkSession ||
    Boolean(swarm.coordinatorStatus);

  if (!hasAnyBodyContent) {
    return (
      <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3">
        <div className="flex flex-col items-center justify-center gap-2.5 py-10 text-center">
          <p className="text-[12.5px] text-[var(--text-muted)]">{t('swarm.progress.empty')}</p>
          <button
            type="button"
            onClick={() => setSwarmDrawerTab('board')}
            className="min-h-[40px] sm:min-h-[32px] px-3 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {t('swarm.progress.openBoard')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-3 pb-[calc(0.875rem_+_env(safe-area-inset-bottom,0px))] sm:pb-4 space-y-3.5">
      {/* 1. One-sentence status (or final conclusion when terminal) */}
      {terminal ? (
        <section
          data-testid="swarm-overview-conclusion"
          className={`rounded-[var(--radius-lg)] border px-3.5 py-3 space-y-1.5 ${
            swarm.status === 'cancelled'
              ? 'border-rose-500/25 bg-rose-500/[0.05]'
              : 'border-emerald-500/30 bg-emerald-500/[0.055]'
          }`}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
              {swarm.status === 'cancelled' ? (
                <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              )}
              <span>
                {t(swarm.status === 'cancelled' ? 'swarm.progress.cancelledTitle' : 'swarm.progress.conclusionTitle')}
              </span>
            </div>
            {durationText && (
              <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                {t('swarm.progress.metricElapsed', { value: durationText })}
              </span>
            )}
          </div>
          {closeSummary ? (
            <div className="text-[13px] leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">
              <Suspense fallback={<div className="whitespace-pre-wrap">{closeSummary}</div>}>
                <InlineMarkdown text={closeSummary} />
              </Suspense>
            </div>
          ) : (
            <p className="text-[12px] text-[var(--text-muted)]">{t('swarm.progress.noCloseSummary')}</p>
          )}
          {(hasCoordinatorWorkSession || headline.coordinatorStatus) && (
            <div className="flex items-center justify-between flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
              {headline.coordinatorStatus && (
                <span data-testid="swarm-progress-coordinator-status">
                  {coordinatorStatusLabel(headline.coordinatorStatus)}
                </span>
              )}
              {hasCoordinatorWorkSession && (
                <button
                  type="button"
                  data-testid="swarm-progress-coordinator-transcript"
                  onClick={() => openCoordinatorTranscript(swarm.id)}
                  className="inline-flex items-center px-1.5 py-2 -my-2 -mr-1.5 sm:px-0 sm:py-0.5 sm:-my-0.5 sm:mr-0 font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
                >
                  {t('swarm.coordinator.openTranscriptLink')}
                </button>
              )}
            </div>
          )}
        </section>
      ) : (
        <section
          data-testid="swarm-overview-live"
          className={`rounded-[var(--radius-lg)] border px-3.5 py-2.5 space-y-1.5 ${
            headline.kind === 'failed'
              ? 'border-amber-500/30 bg-amber-500/[0.06]'
              : headline.kind === 'paused' || headline.needsAttention
                ? 'border-amber-500/35 bg-amber-500/[0.06]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              {headline.kind === 'paused' ? (
                <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              ) : headline.kind === 'failed' ? (
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <Radio className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center flex-wrap gap-1.5">
                  <span
                    className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[11px] font-medium leading-none ${
                      headline.needsAttention
                        ? 'bg-amber-500/15 text-amber-800 dark:text-amber-200'
                        : 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {t(headline.needsAttention ? 'swarm.flow.headlineNeedsYou' : 'swarm.flow.headlineNoAction')}
                  </span>
                  {headline.coordinatorStatus && (
                    <span
                      data-testid="swarm-progress-coordinator-status"
                      className={`text-[11px] ${
                        headline.coordinatorFailed
                          ? 'font-medium text-rose-700 dark:text-rose-300'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {coordinatorStatusLabel(headline.coordinatorStatus)}
                    </span>
                  )}
                  {durationText && (
                    <span className="ml-auto text-[11px] text-[var(--text-muted)] tabular-nums whitespace-nowrap shrink-0">
                      {t('swarm.progress.metricRunning', { value: durationText })}
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <p className="text-[13px] font-medium text-[var(--text-primary)] leading-snug min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {headlineSentence()}
                  </p>
                  {hasCoordinatorWorkSession && !hasHeavyActions && (
                    <button
                      type="button"
                      data-testid="swarm-progress-coordinator-transcript"
                      onClick={() => openCoordinatorTranscript(swarm.id)}
                      className="inline-flex items-center shrink-0 min-h-[40px] sm:min-h-[28px] px-1.5 py-2 -my-2 -mr-1.5 sm:px-0 sm:py-0 sm:my-0 sm:mr-0 text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
                    >
                      {t('swarm.coordinator.openTranscriptLink')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {hasHeavyActions && (
            <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 pl-6">
              {headline.kind === 'paused' && (
                <button
                  type="button"
                  data-testid="swarm-progress-resume-btn"
                  disabled={resuming}
                  onClick={() => void handleResume()}
                  className="inline-flex items-center gap-1 min-h-[40px] sm:min-h-[30px] px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg,white)] text-[11.5px] font-medium hover:opacity-90 whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('swarm.action.resumeReset')}</span>
                </button>
              )}
              {canRetryCoordinator && (
                <button
                  type="button"
                  data-testid="swarm-progress-coordinator-retry-btn"
                  disabled={retryingCoordinator}
                  onClick={() => void handleRetryCoordinator()}
                  className="inline-flex items-center min-h-[40px] sm:min-h-[30px] px-2.5 py-1 rounded-[var(--radius-sm)] border border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/25 text-[11.5px] font-medium text-amber-800 dark:text-amber-200 whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {t('swarm.action.retryCoordinator')}
                </button>
              )}
              {headline.failedMembers.length === 1 && (
                <button
                  type="button"
                  data-testid="swarm-progress-inspect-failed-btn"
                  onClick={() => setViewingMemberName(headline.failedMembers[0]!.name)}
                  className="inline-flex items-center min-h-[40px] sm:min-h-[30px] px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-strong)] text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] whitespace-nowrap cursor-pointer"
                >
                  {t('swarm.flow.inspectMember', { name: headline.failedMembers[0]!.name })}
                </button>
              )}
              {(headline.failedMembers.length > 1 || headline.stoppedNoErrorCount > 0) && (
                <button
                  type="button"
                  onClick={() => setSwarmDrawerTab('members')}
                  className="text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer min-h-[40px] sm:min-h-[30px] inline-flex items-center"
                >
                  {t('swarm.progress.openMembers')}
                </button>
              )}
              {hasCoordinatorWorkSession && (
                <button
                  type="button"
                  data-testid="swarm-progress-coordinator-transcript"
                  onClick={() => openCoordinatorTranscript(swarm.id)}
                  className="text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap min-h-[40px] sm:min-h-[28px] px-1 py-1.5 -my-1.5 sm:py-0 sm:my-0 inline-flex items-center"
                >
                  {t('swarm.coordinator.openTranscriptLink')}
                </button>
              )}
            </div>
          )}

          {actionError && (
            <p
              data-testid="swarm-progress-coordinator-retry-error"
              className="pl-6 text-[11.5px] text-rose-600 dark:text-rose-400 break-words"
            >
              {actionError}
            </p>
          )}
        </section>
      )}

      {showOverviewSummary && (
        <p className="px-0.5 text-[12px] leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {overviewSummary}
        </p>
      )}

      {/* 2. Collaboration Flowchart */}
      <SwarmFlowDiagram
        swarm={swarm}
        model={flowModel}
        nowTick={nowTick}
        hasOlder={hasOlder}
        messagesLoaded={loadedInitial}
        messagesError={messagesError}
        onRetryMessages={() => void fetchSwarmMessages(swarm.id)}
        loadingOlder={loadingOlder}
        onLoadOlder={() => void loadOlderSwarmMessages(swarm.id)}
        onOpenMemberTranscript={(member) => setViewingMemberName(member.name)}
        onOpenCoordinatorTranscript={() => openCoordinatorTranscript(swarm.id)}
        onJumpToBoardSeq={(seq) => openSwarmBoardAtSeq(swarm.id, seq)}
      />

      {/* 3. Stage progress (only when overview.groups has items) */}
      {totalCount > 0 && (
        <section className="space-y-2 min-w-0">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
              {t(terminal ? 'swarm.progress.stagesTitleTerminal' : 'swarm.progress.stagesTitle')}
            </span>
            {!terminal && (
              <span className="text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
                {t('swarm.progress.completedCount', { done: doneCount, total: totalCount })}
              </span>
            )}
          </div>
          {!terminal && totalCount >= 2 && (
            <div className="h-1.5 rounded-full bg-[var(--bg-hover)] overflow-hidden flex">
              {doneCount > 0 && (
                <div
                  className="h-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${(doneCount / totalCount) * 100}%` }}
                />
              )}
              {inProgressCount > 0 && (
                <div
                  className="h-full bg-sky-500 transition-all duration-300"
                  style={{ width: `${(inProgressCount / totalCount) * 100}%` }}
                />
              )}
              {blockedCount > 0 && (
                <div
                  className="h-full bg-rose-500 transition-all duration-300"
                  style={{ width: `${(blockedCount / totalCount) * 100}%` }}
                />
              )}
              <span className="sr-only">{pct}%</span>
            </div>
          )}
          <ul className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {overviewGroups.map((g) => {
              const isDone = g.status === 'done';
              const isInProgress = g.status === 'in_progress';
              const isBlocked = g.status === 'blocked';
              const statusText = groupStatusLabel(g.status);
              const note = g.note?.trim() ?? '';
              const members = g.members ?? [];
              const showStatusBadge = !terminal && (isInProgress || isBlocked);
              return (
                <li key={g.id} className="px-3 py-2.5 flex items-start gap-2.5 min-w-0">
                  {renderGroupStatusIcon(g.status)}
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <span
                        className={
                          isInProgress || isBlocked
                            ? 'text-[12.5px] leading-snug min-w-0 break-words font-medium text-[var(--text-primary)]'
                            : isDone
                              ? 'text-[12.5px] leading-snug min-w-0 break-words text-[var(--text-secondary)]'
                              : 'text-[12.5px] leading-snug min-w-0 break-words text-[var(--text-secondary)]'
                        }
                      >
                        {g.title}
                      </span>
                      {showStatusBadge ? (
                        <span
                          className={
                            isBlocked
                              ? 'text-[11px] font-medium px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-rose-500/10 text-rose-600 dark:text-rose-400 whitespace-nowrap shrink-0'
                              : 'text-[11px] font-medium px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-sky-500/10 text-sky-700 dark:text-sky-300 whitespace-nowrap shrink-0'
                          }
                        >
                          {statusText}
                        </span>
                      ) : (
                        <span className="sr-only">{statusText}</span>
                      )}
                    </div>
                    {note && (
                      <p className="text-[11.5px] text-[var(--text-muted)] leading-snug break-words">
                        {note}
                      </p>
                    )}
                    {members.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5 min-w-0">
                        {members.map((name) => (
                          <span
                            key={name}
                            className="px-1.5 py-0.5 rounded-full bg-[var(--bg-hover)] text-[11px] text-[var(--text-secondary)] break-all"
                          >
                            {name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 4. Recent key messages (max 3) */}
      {recentHighlights.length > 0 && (
        <section className="space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="inline-flex items-baseline gap-1.5 min-w-0 flex-wrap">
              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t('swarm.progress.recentTitle')}
              </span>
              {hasOlder && (
                <span data-testid="swarm-progress-loaded-hint" className="text-[11px] text-[var(--text-muted)]">
                  {t('swarm.progress.loadedMessagesHint')}
                </span>
              )}
            </span>
            <button
              type="button"
              onClick={() => setSwarmDrawerTab('board')}
              className="text-[11.5px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
            >
              {t('swarm.progress.viewAllMessages')}
            </button>
          </div>
          <ul className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {recentHighlights.map((msg) => {
              const parsed = parseAutoFallbackBody(msg.body);
              return (
                <li key={msg.seq}>
                  <button
                    type="button"
                    onClick={() => openSwarmBoardAtSeq(swarm.id, msg.seq)}
                    className="w-full min-h-[44px] sm:min-h-[38px] text-left px-3 py-2 flex items-start gap-2 hover:bg-[color-mix(in_srgb,var(--bg-hover)_60%,transparent)] transition-colors cursor-pointer min-w-0"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] min-w-0">
                        <span className="font-semibold text-[var(--text-primary)] truncate">
                          {authorLabel(msg.author)}
                        </span>
                        <SwarmMessageBadge msg={msg} t={t} compact />
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)] truncate">
                        {stripMarkdownPreview(parsed.cleanBody, 72) || (parsed.isAutoFallback ? t('swarm.board.autoSummary') : '')}
                      </p>
                    </div>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0 pt-0.5">
                      {formatShortClock(msg.createdAt)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 5. Collapsible Run Details (default collapsed; alerts stay outside when near limit / expired) */}
      <SwarmRunDetails swarm={swarm} messages={messages} nowTick={nowTick} />

      {viewingMemberPresence.present && viewingMemberPresence.value && (
        <SwarmMemberTranscriptDialog
          open={viewingMemberPresence.visible}
          member={viewingMemberPresence.value}
          onClose={() => setViewingMemberName(null)}
        />
      )}
    </div>
  );
};
