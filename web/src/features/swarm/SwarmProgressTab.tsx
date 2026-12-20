import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Circle, Folder, Loader2, PauseCircle, Radio, XCircle } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageView } from '../../types';
import { InlineMarkdown } from '../../components/InlineMarkdown';
import { retrySwarmCoordinator } from '../../lib/api/swarms';
import { fetchSwarmDetail, openCoordinatorTranscript, setSwarmDrawerTab, useSwarmSelector } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';
import {
  extractCloseSummary,
  formatRemainingDuration,
  formatShortClock,
  formatSwarmDuration,
  isKeyBoardMessage,
  isOverviewSummaryRedundant,
  isSwarmTerminal,
  parseAutoFallbackBody,
  parseCloseSystemMessage,
  resolvePauseReasonKey,
  stripMarkdownPreview,
} from './swarmDisplay';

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
  const hasOlder = useSwarmSelector((s) => s.hasOlderBySwarm[swarm.id] === true);
  const terminal = isSwarmTerminal(swarm.status);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [retryingCoordinator, setRetryingCoordinator] = useState(false);
  const [retryErrorState, setRetryErrorState] = useState<{ swarmId: string; message: string } | null>(null);
  useEffect(() => {
    if (terminal) return;
    const now = Date.now();
    setNowTick(now);
    if (!Number.isFinite(swarm.createdAt) || swarm.createdAt <= 0) return;
    // Fall back to `now` when createdAt is slightly ahead of client clock so elapsed still refreshes.
    const start = swarm.createdAt <= now ? swarm.createdAt : now;
    return subscribeElapsedMinuteTick(start, () => setNowTick(Date.now()));
  }, [terminal, swarm.createdAt]);
  const overviewSummary = swarm.overview?.summary?.trim() ?? '';
  const overviewGroups = swarm.overview?.groups ?? [];
  const closeSummary = useMemo(() => extractCloseSummary(swarm, messages), [swarm, messages]);
  const showOverviewSummary =
    Boolean(overviewSummary) &&
    !isOverviewSummaryRedundant(overviewSummary, swarm.goal) &&
    !(terminal && closeSummary && isOverviewSummaryRedundant(overviewSummary, closeSummary));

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

  const msgKindLabel = (kind: string): string => {
    switch (kind) {
      case 'brief':
      case 'update':
      case 'question':
      case 'handoff':
      case 'verdict':
      case 'user_note':
      case 'system':
      case 'model_switch':
        return t(`swarm.msgKind.${kind}`);
      default:
        return kind;
    }
  };

  const errorMembersCount = swarm.members.filter(
    (m) => m.state === 'stopped' && Boolean(m.error?.trim()),
  ).length;
  const hasCoordinatorWorkSession = Boolean(swarm.coordinatorWorkConversationId?.trim());
  const rawCoordinatorStatus = swarm.coordinatorStatus;
  const coordinatorStatus =
    swarm.status !== 'active' && rawCoordinatorStatus === 'failed'
      ? 'idle'
      : rawCoordinatorStatus;
  const coordinatorFailed = coordinatorStatus === 'failed';
  const coordinatorLastError = coordinatorFailed ? (swarm.coordinatorLastError?.trim() ?? '') : '';
  const canRetryCoordinator = swarm.status === 'active' && coordinatorFailed;
  const retryError = retryErrorState && retryErrorState.swarmId === swarm.id ? retryErrorState.message : '';
  const handleRetryCoordinator = async () => {
    if (retryingCoordinator) return;
    setRetryingCoordinator(true);
    setRetryErrorState(null);
    try {
      await retrySwarmCoordinator(swarm.id);
      await fetchSwarmDetail(swarm.id);
    } catch (err) {
      setRetryErrorState({ swarmId: swarm.id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setRetryingCoordinator(false);
    }
  };
  const hasCoordWakes =
    typeof swarm.coordinatorWakeCount === 'number' && Number.isFinite(swarm.coordinatorWakeCount);
  const hasCoordDelivered =
    typeof swarm.coordinatorLastDeliveredSeq === 'number' && Number.isFinite(swarm.coordinatorLastDeliveredSeq);
  const coordinatorStatsText =
    hasCoordWakes && hasCoordDelivered
      ? t('swarm.coordinator.stats', {
          wakes: swarm.coordinatorWakeCount!,
          seq: swarm.coordinatorLastDeliveredSeq!,
        })
      : hasCoordWakes
        ? t('swarm.coordinator.statsWakes', { wakes: swarm.coordinatorWakeCount! })
        : hasCoordDelivered
          ? t('swarm.coordinator.statsDelivered', { seq: swarm.coordinatorLastDeliveredSeq! })
          : '';
  const showCoordinatorSummary = hasCoordinatorWorkSession || Boolean(coordinatorStatus) || Boolean(coordinatorFailed && coordinatorLastError);
  const durationMs =
    swarm.closedAt && swarm.createdAt
      ? Math.max(0, swarm.closedAt - swarm.createdAt)
      : Math.max(0, Math.max(swarm.updatedAt, nowTick) - swarm.createdAt);
  const durationText = formatSwarmDuration(durationMs);

  const nearBotMsgLimit =
    swarm.maxBoardMessages > 0 && swarm.botMessageCount / swarm.maxBoardMessages >= 0.75;
  const nearWakeLimit =
    swarm.maxAutoWakes > 0 && swarm.autoWakeCount / swarm.maxAutoWakes >= 0.75;
  const workDir = swarm.workDir?.trim() ?? '';
  const botMsgsLeft = Math.max(0, swarm.maxBoardMessages - swarm.botMessageCount);
  const pauseReasonKey = resolvePauseReasonKey(swarm.pauseReason);
  const pauseReasonLabel =
    swarm.status === 'paused'
      ? pauseReasonKey
        ? t(`swarm.pauseReason.${pauseReasonKey}`)
        : swarm.pauseReason?.trim() || ''
      : '';
  const hasDeadline =
    !terminal && typeof swarm.deadlineAt === 'number' && Number.isFinite(swarm.deadlineAt) && swarm.deadlineAt > 0;
  const deadlineRemainingMs = hasDeadline ? swarm.deadlineAt! - nowTick : 0;
  const deadlineExpired = hasDeadline && deadlineRemainingMs <= 0;
  const deadlineText = hasDeadline
    ? deadlineExpired
      ? t('swarm.progress.metricDeadlineExpired', { time: formatShortClock(swarm.deadlineAt!, nowTick) })
      : t('swarm.progress.metricDeadline', {
          time: formatShortClock(swarm.deadlineAt!, nowTick),
          remaining: formatRemainingDuration(deadlineRemainingMs),
        })
    : '';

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
    showCoordinatorSummary;

  if (!hasAnyBodyContent) {
    return (
      <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3">
        <div className="flex flex-col items-center justify-center gap-2.5 py-10 text-center">
          <p className="text-[12px] text-[var(--text-muted)]">{t('swarm.progress.empty')}</p>
          <button
            type="button"
            onClick={() => setSwarmDrawerTab('board')}
            className="px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {t('swarm.progress.openBoard')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto overscroll-contain px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] sm:pb-3 space-y-3">
      {/* 1. Final conclusion (terminal) or live status summary */}
      {terminal ? (
        <section
          data-testid="swarm-overview-conclusion"
          className={`rounded-[var(--radius-md)] border px-3 py-2.5 space-y-1.5 ${
            swarm.status === 'cancelled'
              ? 'border-rose-500/25 bg-rose-500/[0.06]'
              : 'border-emerald-500/30 bg-emerald-500/[0.06]'
          }`}
        >
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold">
            {swarm.status === 'cancelled' ? (
              <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
            )}
            <span className="text-[var(--text-primary)]">
              {t(swarm.status === 'cancelled' ? 'swarm.progress.cancelledTitle' : 'swarm.progress.conclusionTitle')}
            </span>
          </div>
          {closeSummary ? (
            <div className="text-[12.5px] leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">
              <Suspense fallback={<div className="whitespace-pre-wrap">{closeSummary}</div>}>
                <InlineMarkdown text={closeSummary} />
              </Suspense>
            </div>
          ) : (
            <p className="text-[12px] text-[var(--text-muted)]">{t('swarm.progress.noCloseSummary')}</p>
          )}
          {showCoordinatorSummary && (
            <div className="pt-1 flex items-center flex-wrap gap-x-2.5 gap-y-1 text-[11px] text-[var(--text-muted)]">
              {coordinatorStatus && (
                <span
                  data-testid="swarm-progress-coordinator-status"
                  className={
                    coordinatorFailed
                      ? 'inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300'
                      : 'inline-flex items-center gap-1 text-[var(--text-secondary)]'
                  }
                >
                  {coordinatorFailed && <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />}
                  <span>
                    {coordinatorFailed && coordinatorLastError
                      ? t('swarm.coordinator.lastError', { error: coordinatorLastError })
                      : t(`swarm.coordinator.status.${coordinatorStatus}`)}
                  </span>
                </span>
              )}
              {coordinatorStatsText && <span className="tabular-nums">{coordinatorStatsText}</span>}
              {hasCoordinatorWorkSession && (
                <button
                  type="button"
                  data-testid="swarm-progress-coordinator-transcript"
                  onClick={() => openCoordinatorTranscript(swarm.id)}
                  className="text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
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
          className={`rounded-[var(--radius-md)] border px-3 py-2.5 flex items-start gap-2.5 ${
            swarm.status === 'paused' || errorMembersCount > 0 || coordinatorFailed
              ? 'border-amber-500/30 bg-amber-500/[0.05]'
              : 'border-sky-500/25 bg-sky-500/[0.04]'
          }`}
        >
          {swarm.status === 'paused' ? (
            <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : errorMembersCount > 0 || coordinatorFailed ? (
            <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <Radio className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="flex-1 min-w-0 space-y-1">
            <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
              {t('swarm.progress.liveTitle')}
            </div>
            <p className="text-[12.5px] text-[var(--text-primary)] leading-snug">
              {swarm.status === 'paused'
                ? pauseReasonLabel
                  ? t('swarm.progress.livePausedWithReason', { reason: pauseReasonLabel })
                  : t('swarm.progress.livePaused')
                : swarm.status === 'closing'
                  ? t('swarm.progress.liveClosing')
                  : swarm.members.length === 0
                    ? t('swarm.progress.liveEmpty')
                    : (
                      <>
                        {t('swarm.progress.liveSummary', {
                          working: swarm.memberCounts.working,
                          waiting: swarm.memberCounts.waiting,
                        })}
                        {swarm.memberCounts.stopped > 0 && (
                          <span className="text-amber-700 dark:text-amber-300">
                            {t('swarm.progress.liveStoppedNote', { count: swarm.memberCounts.stopped })}
                          </span>
                        )}
                      </>
                    )}
            </p>
            {showCoordinatorSummary && (
              <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-muted)]">
                {coordinatorStatus && (
                  <span
                    data-testid="swarm-progress-coordinator-status"
                    className={
                      coordinatorFailed
                        ? 'inline-flex items-start gap-1 font-medium text-amber-700 dark:text-amber-300 break-words [overflow-wrap:anywhere]'
                        : 'inline-flex items-center gap-1.5 text-[var(--text-secondary)]'
                    }
                  >
                    {coordinatorFailed ? (
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
                    ) : (
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          coordinatorStatus === 'working' ? 'bg-sky-500 motion-safe:animate-pulse' : 'bg-[var(--text-muted)]'
                        }`}
                        aria-hidden="true"
                      />
                    )}
                    <span>
                      {coordinatorFailed && coordinatorLastError
                        ? t('swarm.coordinator.lastError', { error: coordinatorLastError })
                        : `${t('swarm.board.coordinator')} · ${t(`swarm.coordinator.status.${coordinatorStatus}`)}`}
                    </span>
                  </span>
                )}
                {coordinatorStatsText && <span className="tabular-nums">{coordinatorStatsText}</span>}
              </div>
            )}
            {(canRetryCoordinator || errorMembersCount > 0 || swarm.memberCounts.stopped > 0 || hasCoordinatorWorkSession) && (
              <div className="flex items-center flex-wrap gap-x-3 gap-y-1">
                {canRetryCoordinator && (
                  <button
                    type="button"
                    data-testid="swarm-progress-coordinator-retry-btn"
                    disabled={retryingCoordinator}
                    onClick={() => void handleRetryCoordinator()}
                    className="inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-sm)] border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-[11px] font-medium text-amber-800 dark:text-amber-200 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {t('swarm.action.retryCoordinator')}
                  </button>
                )}
                {(errorMembersCount > 0 || swarm.memberCounts.stopped > 0) && (
                  <button
                    type="button"
                    onClick={() => setSwarmDrawerTab('members')}
                    className="text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
                  >
                    {t('swarm.progress.openMembers')}
                  </button>
                )}
                {hasCoordinatorWorkSession && (
                  <button
                    type="button"
                    data-testid="swarm-progress-coordinator-transcript"
                    onClick={() => openCoordinatorTranscript(swarm.id)}
                    className="text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
                  >
                    {t('swarm.coordinator.openTranscriptLink')}
                  </button>
                )}
              </div>
            )}
            {retryError && (
              <p
                data-testid="swarm-progress-coordinator-retry-error"
                className="text-[11px] text-rose-600 dark:text-rose-400 break-words"
              >
                {retryError}
              </p>
            )}
          </div>
        </section>
      )}

      {/* 2. Human-readable metrics row */}
      <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 px-0.5 text-[11.5px] text-[var(--text-muted)] tabular-nums">
        {terminal ? (
          <>
            {durationText && <span>{t('swarm.progress.metricElapsed', { value: durationText })}</span>}
            {durationText && <span>·</span>}
            <span>{t('swarm.progress.metricMembers', { count: swarm.members.length })}</span>
            <span>·</span>
            <span>{t('swarm.progress.metricMessages', { count: swarm.boardSeq || messages.length })}</span>
          </>
        ) : (
          <>
            {durationText && <span>{t('swarm.progress.metricRunning', { value: durationText })}</span>}
            {durationText && <span>·</span>}
            <span>
              {t('swarm.progress.metricMembersQuota', {
                count: swarm.members.filter((m) => m.state !== 'killed').length,
                max: swarm.maxMembers,
              })}
            </span>
            <span>·</span>
            <span className={nearBotMsgLimit || nearWakeLimit ? 'text-amber-700 dark:text-amber-300 font-medium' : undefined}>
              {t('swarm.progress.metricBotMsgsQuota', {
                left: botMsgsLeft,
                max: swarm.maxBoardMessages,
              })}
            </span>
            {deadlineText && (
              <>
                <span>·</span>
                <span
                  data-testid="swarm-progress-deadline"
                  className={deadlineExpired ? 'text-amber-700 dark:text-amber-300 font-medium' : undefined}
                >
                  {deadlineText}
                </span>
              </>
            )}
          </>
        )}
      </div>

      {workDir && (
        <div className="px-0.5 min-w-0">
          <span
            data-testid="swarm-progress-workdir"
            title={workDir}
            className="inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10.5px] text-[var(--text-secondary)] font-mono min-w-0"
          >
            <Folder className="w-3 h-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="truncate">{workDir}</span>
          </span>
        </div>
      )}

      {/* 3. Coordinator overview summary (only when not duplicating goal) & stages */}
      {showOverviewSummary && (
        <p className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-secondary)] leading-relaxed break-words">
          {overviewSummary}
        </p>
      )}

      {totalCount > 0 && (
        <section className="space-y-2 min-w-0">
          {totalCount >= 2 && (
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2 text-[11.5px] min-w-0 flex-wrap">
                <span className="font-medium text-[var(--text-primary)] tabular-nums">
                  {t('swarm.progress.stagesTitle')} · {t('swarm.progress.completedCount', { done: doneCount, total: totalCount })}
                </span>
                <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  {inProgressCount > 0 && (
                    <span className="text-sky-700 dark:text-sky-300 tabular-nums">
                      {t('swarm.groupStatus.in_progress')} {inProgressCount}
                    </span>
                  )}
                  {blockedCount > 0 && (
                    <span className="text-rose-600 dark:text-rose-400 tabular-nums">
                      {t('swarm.groupStatus.blocked')} {blockedCount}
                    </span>
                  )}
                </div>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--bg-hover)] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${doneCount === totalCount ? 'bg-emerald-500' : 'bg-[var(--accent-brand)]'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          )}

          <ul className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] min-w-0">
            {overviewGroups.map((g) => {
              const isDone = g.status === 'done';
              const isInProgress = g.status === 'in_progress';
              const isBlocked = g.status === 'blocked';
              const showStatusBadge = isInProgress || isBlocked;
              const note = g.note?.trim() ?? '';
              const members = Array.isArray(g.members) ? g.members.filter(Boolean) : [];
              const statusText = groupStatusLabel(g.status);

              return (
                <li key={g.id} className="flex items-start gap-2.5 px-3 py-2.5 min-w-0">
                  {renderGroupStatusIcon(g.status)}
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <span
                        className={
                          isDone
                            ? 'text-[12.5px] leading-snug min-w-0 break-words text-[var(--text-secondary)]'
                            : isInProgress || isBlocked
                              ? 'text-[12.5px] leading-snug min-w-0 break-words font-medium text-[var(--text-primary)]'
                              : 'text-[12.5px] leading-snug min-w-0 break-words text-[var(--text-secondary)]'
                        }
                      >
                        {g.title}
                      </span>
                      {showStatusBadge ? (
                        <span
                          className={
                            isBlocked
                              ? 'text-[10.5px] font-medium px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-rose-500/10 text-rose-600 dark:text-rose-400 whitespace-nowrap shrink-0'
                              : 'text-[10.5px] font-medium px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-sky-500/10 text-sky-700 dark:text-sky-300 whitespace-nowrap shrink-0'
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
                            className="px-1.5 py-0.5 rounded-full bg-[var(--bg-hover)] text-[10.5px] text-[var(--text-secondary)] break-all"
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

      {/* 4. Recent key highlights */}
      {recentHighlights.length > 0 && (
        <section className="space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="inline-flex items-baseline gap-1.5 min-w-0 flex-wrap">
              <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t('swarm.progress.recentTitle')}
              </span>
              {hasOlder && (
                <span data-testid="swarm-progress-loaded-hint" className="text-[10.5px] text-[var(--text-muted)]">
                  {t('swarm.progress.loadedMessagesHint')}
                </span>
              )}
            </span>
            <button
              type="button"
              onClick={() => setSwarmDrawerTab('board')}
              className="text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-80 cursor-pointer whitespace-nowrap"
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
                    onClick={() => setSwarmDrawerTab('board')}
                    className="w-full text-left px-3 py-2 flex items-start gap-2 hover:bg-[color-mix(in_srgb,var(--bg-hover)_60%,transparent)] transition-colors cursor-pointer min-w-0"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] min-w-0">
                        <span className="font-semibold text-[var(--text-primary)] truncate">
                          {authorLabel(msg.author)}
                        </span>
                        <span className="px-1 py-0.5 rounded bg-[var(--bg-hover)] text-[10px] leading-none text-[var(--text-secondary)] whitespace-nowrap shrink-0">
                          {msgKindLabel(msg.kind)}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)] truncate">
                        {stripMarkdownPreview(parsed.cleanBody, 72) || (parsed.isAutoFallback ? t('swarm.board.autoSummary') : '')}
                      </p>
                    </div>
                    <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums shrink-0 pt-0.5">
                      {formatShortClock(msg.createdAt)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
};
