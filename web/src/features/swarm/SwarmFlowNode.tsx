import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Loader2,
  MinusCircle,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import type { SwarmDetailView, SwarmMemberView } from '../../types';
import type { MessageKey } from '../../lib/i18n';
import { isSwarmTerminal, memberStopReasonKey } from './swarmDisplay';
import {
  formatMemberActivityText,
  memberNodeKey,
  type FlowEdge,
  type FlowMemberItem,
  type SwarmFlowModel,
} from './swarmFlowLayout';
import { evaluateCoordinatorIdle, evaluateMemberIdle } from './swarmIdle';

type Translate = (k: MessageKey, p?: Record<string, string | number>) => string;

interface BadgeVisual {
  icon: React.ReactNode;
  label: string;
  cardClass: string;
  badgeClass: string;
}

export function memberStateBadge(
  member: SwarmMemberView,
  swarmStatus: SwarmDetailView['status'],
  terminal: boolean,
  isIdle: boolean,
  t: Translate,
): BadgeVisual {
  if (member.state === 'killed') {
    return {
      icon: <XCircle className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberState.killed'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)] opacity-70',
      badgeClass: 'text-[var(--text-muted)]',
    };
  }
  if (terminal) {
    if (member.error?.trim()) {
      return {
        icon: <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />,
        label: t('swarm.memberGroup.failed_terminal'),
        cardClass: 'border-rose-500/35 bg-rose-500/[0.04]',
        badgeClass: 'text-rose-700 dark:text-rose-300 font-medium',
      };
    }
    return {
      icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberGroup.ended'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      badgeClass: 'text-[var(--text-secondary)]',
    };
  }
  if (member.state === 'working' && isIdle) {
    return {
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />,
      label: t('swarm.memberState.working'),
      cardClass: 'border-amber-500/65 bg-amber-500/[0.09] dark:bg-amber-500/[0.13]',
      badgeClass: 'text-amber-800 dark:text-amber-200 font-medium',
    };
  }
  if (member.state === 'working') {
    return {
      icon: <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400 motion-safe:animate-spin" aria-hidden="true" />,
      label: t('swarm.memberState.working'),
      cardClass: 'border-sky-500/45 bg-sky-500/[0.045] dark:bg-sky-500/[0.07]',
      badgeClass: 'text-sky-700 dark:text-sky-300 font-medium',
    };
  }
  if (member.state === 'stopped') {
    const reason = memberStopReasonKey(member, swarmStatus);
    const hasErr = Boolean(member.error?.trim());
    return {
      icon: hasErr ? (
        <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
      ) : reason === 'paused' ? (
        <PauseCircle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      ) : (
        <MinusCircle className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      ),
      label: reason ? t(`swarm.stopReason.${reason}`) : t('swarm.memberState.stopped'),
      cardClass: hasErr
        ? 'border-rose-500/45 bg-rose-500/[0.05]'
        : 'border-[var(--border-strong)] bg-[var(--bg-surface)]',
      badgeClass: hasErr ? 'text-rose-700 dark:text-rose-300 font-medium' : 'text-[var(--text-secondary)]',
    };
  }
  return {
    icon: <Clock className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
    label: t('swarm.memberState.waiting'),
    cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
    badgeClass: 'text-[var(--text-muted)]',
  };
}

export function coordinatorBadge(
  status: SwarmFlowModel['coordinatorStatus'],
  terminal: boolean,
  isIdle: boolean,
  t: Translate,
): BadgeVisual {
  if (terminal) {
    return {
      icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
      label: t('swarm.memberGroup.ended'),
      cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
      badgeClass: 'text-[var(--text-secondary)]',
    };
  }
  if (status === 'failed') {
    return {
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />,
      label: t('swarm.coordinator.status.failed'),
      cardClass: 'border-rose-500/45 bg-rose-500/[0.05]',
      badgeClass: 'text-rose-700 dark:text-rose-300 font-medium',
    };
  }
  if (status === 'working' && isIdle) {
    return {
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />,
      label: t('swarm.coordinator.status.working'),
      cardClass: 'border-amber-500/65 bg-amber-500/[0.09] dark:bg-amber-500/[0.13]',
      badgeClass: 'text-amber-800 dark:text-amber-200 font-medium',
    };
  }
  if (status === 'working') {
    return {
      icon: <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400 motion-safe:animate-spin" aria-hidden="true" />,
      label: t('swarm.coordinator.status.working'),
      cardClass: 'border-sky-500/45 bg-sky-500/[0.045] dark:bg-sky-500/[0.07]',
      badgeClass: 'text-sky-700 dark:text-sky-300 font-medium',
    };
  }
  return {
    icon: <Clock className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />,
    label: t('swarm.coordinator.status.idle'),
    cardClass: 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
    badgeClass: 'text-[var(--text-muted)]',
  };
}

export const ReviewBadges: React.FC<{
  member: SwarmMemberView;
  t: Translate;
}> = ({ member, t }) => {
  const review = member.review;
  if (!review || member.role === 'verifier') return null;
  const hasState = Boolean(review.state);
  const hasRejects = review.rejectCount > 0;
  if (!hasState && !hasRejects) return null;

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" data-testid={`swarm-flow-review-${member.name}`}>
      {review.state === 'passed' && (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 text-[10.5px] font-medium leading-none whitespace-nowrap">
          <CheckCircle2 className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
          <span>{t('swarm.review.passed')}</span>
        </span>
      )}
      {review.state === 'rejected' && (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/35 text-[10.5px] font-medium leading-none whitespace-nowrap">
          <RotateCcw className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
          <span>{t('swarm.review.rejected')}</span>
        </span>
      )}
      {review.state === 'pending_review' && (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 text-[10.5px] font-medium leading-none whitespace-nowrap">
          <RefreshCw className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
          <span>{t('swarm.review.pendingReview')}</span>
        </span>
      )}
      {hasRejects && (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-orange-500/10 text-orange-800 dark:text-orange-200 border border-orange-500/25 text-[10.5px] leading-none tabular-nums whitespace-nowrap">
          <span>{t('swarm.review.rejectCount', { count: review.rejectCount })}</span>
        </span>
      )}
    </div>
  );
};

export const SwarmFlowMemberNode: React.FC<{
  item: FlowMemberItem;
  swarmStatus: SwarmDetailView['status'];
  nowTick: number;
  mode: 'desktop' | 'mobile';
  mobileEdges: readonly FlowEdge[];
  edgeTargetLabel: (toKey: string, toLabel: string) => string;
  edgeJumpAriaLabel: (edge: FlowEdge) => string;
  registerNodeRef?: (key: string) => (el: HTMLElement | null) => void;
  onOpenMemberTranscript: (member: SwarmMemberView) => void;
  onJumpToBoardSeq: (seq: number) => void;
  t: Translate;
}> = ({
  item,
  swarmStatus,
  nowTick,
  mode,
  mobileEdges,
  edgeTargetLabel,
  edgeJumpAriaLabel,
  registerNodeRef,
  onOpenMemberTranscript,
  onJumpToBoardSeq,
  t,
}) => {
  const { member, indentDepth, orphanParent, verdictCount, passCount, failCount } = item;
  const terminal = isSwarmTerminal(swarmStatus);
  const idle = evaluateMemberIdle(member, swarmStatus, nowTick);
  const visual = memberStateBadge(member, swarmStatus, terminal, idle.isIdle, t);
  const idleText = idle.isIdle
    ? t(idle.hasActiveTool ? 'swarm.flow.idleToolRunning' : 'swarm.flow.idleNoActivity', { count: idle.minutes })
    : '';
  const activityText =
    !terminal && member.state === 'working' && !idle.isIdle
      ? formatMemberActivityText(member.activity, nowTick, t)
      : '';
  const summary = member.summary?.trim() ?? '';
  const errorText = !terminal && member.state === 'stopped' ? (member.error?.trim() ?? '') : '';
  const roleLabel = member.role === 'verifier' ? t('swarm.role.verifier') : t('swarm.role.worker');
  const hasStructuredVerifier = member.role === 'verifier' && passCount + failCount > 0;
  const verifierStatText = hasStructuredVerifier
    ? t('swarm.flow.verifierCounts', { pass: passCount, fail: failCount })
    : member.role === 'verifier' && verdictCount > 0
      ? t('swarm.flow.verdictCount', { count: verdictCount })
      : '';

  const ariaParts = [
    t('swarm.flow.nodeAria', { role: roleLabel, name: member.name, state: visual.label }),
    summary,
    idleText || activityText,
    member.review?.state === 'passed' ? t('swarm.review.passed') : '',
    member.review?.state === 'rejected' ? t('swarm.review.rejected') : '',
    member.review?.state === 'pending_review' ? t('swarm.review.pendingReview') : '',
    member.review && member.review.rejectCount > 0
      ? t('swarm.review.rejectCount', { count: member.review.rejectCount })
      : '',
    verifierStatText,
  ].filter(Boolean);

  const indentPx = indentDepth === 0 ? 0 : indentDepth === 1 ? 14 : 26;

  const cardBody = (
    <>
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {visual.icon}
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
            {member.name}
          </span>
        </span>
        <span className={`text-[11px] whitespace-nowrap shrink-0 ${visual.badgeClass}`}>
          {visual.label}
        </span>
      </div>
      {(indentDepth > 0 || orphanParent) && (
        <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate">
          {orphanParent
            ? t('swarm.members.orphanParent', { name: orphanParent })
            : t('swarm.flow.parentTag', { parent: member.parentName?.trim() ?? '' })}
        </div>
      )}
      {summary && (
        <p className="mt-1 text-[11.5px] leading-snug text-[var(--text-secondary)] line-clamp-2 [overflow-wrap:anywhere]">
          {summary}
        </p>
      )}
      {idleText && (
        <p
          data-testid={`swarm-flow-idle-${member.name}`}
          className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium leading-snug text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>{idleText}</span>
        </p>
      )}
      {activityText && (
        <p
          data-testid={`swarm-flow-activity-${member.name}`}
          className="mt-1 text-[11px] leading-snug text-sky-700 dark:text-sky-300 truncate"
        >
          {activityText}
        </p>
      )}
      <ReviewBadges member={member} t={t} />
      {errorText && (
        <p className="mt-1 text-[11px] leading-snug text-rose-700 dark:text-rose-300 line-clamp-1 [overflow-wrap:anywhere]">
          {errorText}
        </p>
      )}
      {verifierStatText && (
        <p
          data-testid={`swarm-flow-verdict-count-${member.name}`}
          className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)] tabular-nums"
        >
          {verifierStatText}
        </p>
      )}
    </>
  );

  const cardNode =
    mode === 'mobile' && mobileEdges.length > 0 ? (
      <div className={`w-full min-w-0 rounded-[var(--radius-md)] border overflow-hidden ${visual.cardClass}`}>
        <button
          type="button"
          data-testid={`swarm-flow-node-${member.name}`}
          aria-label={ariaParts.join(' · ')}
          onClick={() => onOpenMemberTranscript(member)}
          className="w-full min-w-0 min-h-[44px] text-left px-2.5 py-1.5 transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] cursor-pointer"
        >
          {cardBody}
        </button>
        {mobileEdges.map((edge) => {
          const target = edgeTargetLabel(edge.toKey, edge.toLabel);
          if (edge.latestSeq !== undefined) {
            const jumpLabel = edgeJumpAriaLabel(edge);
            const jumpSeq = edge.activeReject ? (edge.latestRejectSeq ?? edge.latestSeq) : edge.latestSeq;
            const reviewState = member.review?.state;
            const lastVerdictByLower = member.review?.lastVerdictBy?.trim().toLowerCase();
            const matchesLastReviewer = !lastVerdictByLower || lastVerdictByLower === edge.toLabel.trim().toLowerCase();
            const isMobileReturned = edge.lane === 'worker-verifier' && Boolean(edge.activeReject);
            const isMobileResubmitted =
              edge.lane === 'worker-verifier' &&
              !isMobileReturned &&
              edge.state === 'handed_off' &&
              reviewState === 'pending_review' &&
              (matchesLastReviewer ||
                (member.review?.lastVerdictSeq !== undefined && edge.latestSeq > member.review.lastVerdictSeq));
            const isMobilePassed =
              edge.lane === 'worker-verifier' &&
              !isMobileReturned &&
              reviewState === 'passed' &&
              matchesLastReviewer;
            const edgeText = isMobileReturned
              ? t('swarm.flow.mobileReturned', { target })
              : isMobileResubmitted
                ? t('swarm.flow.mobileResubmitted', { target })
                : isMobilePassed
                  ? t('swarm.flow.mobilePassed', { target })
                  : edge.state === 'handed_off'
                    ? t('swarm.flow.mobileHandedOff', { target })
                    : t('swarm.flow.mobileMessaged', { target });
            const rowTone = isMobileReturned
              ? 'text-orange-700 dark:text-orange-300 bg-orange-500/[0.04]'
              : isMobilePassed
                ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/[0.04]'
                : edge.activeFlow
                  ? 'text-sky-700 dark:text-sky-300 bg-sky-500/[0.04]'
                  : 'text-[var(--text-secondary)]';
            const dotTone = isMobileReturned
              ? 'bg-orange-500'
              : isMobilePassed
                ? 'bg-emerald-500'
                : edge.activeFlow
                  ? 'bg-sky-500 dark:bg-sky-400'
                  : edge.state === 'handed_off'
                    ? 'bg-[var(--text-muted)]'
                    : 'border border-[var(--border-strong)]';
            return (
              <button
                key={edge.id}
                type="button"
                data-testid={`swarm-flow-mobile-edge-${edge.id}`}
                onClick={() => onJumpToBoardSeq(jumpSeq)}
                aria-label={jumpLabel}
                title={jumpLabel}
                className={`w-full min-h-[40px] px-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 text-left text-[11px] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)] cursor-pointer ${rowTone}`}
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotTone}`} />
                  <span className="truncate">{edgeText}</span>
                </span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
              </button>
            );
          }
          const pendingText =
            edge.state === 'unknown'
              ? t('swarm.flow.edgeUnknown')
              : edge.lane === 'verifier-coordinator'
                ? t('swarm.flow.mobilePendingTarget', { target })
                : t('swarm.flow.mobilePending');
          return (
            <div
              key={edge.id}
              className="w-full px-2.5 py-1.5 border-t border-[var(--border-subtle)] flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
            >
              <span className="truncate">{pendingText}</span>
            </div>
          );
        })}
      </div>
    ) : (
      <button
        type="button"
        ref={mode === 'desktop' && registerNodeRef ? registerNodeRef(memberNodeKey(member.name)) : undefined}
        data-testid={`swarm-flow-node-${member.name}`}
        aria-label={ariaParts.join(' · ')}
        onClick={() => onOpenMemberTranscript(member)}
        className={`w-full min-w-0 text-left rounded-[var(--radius-md)] border px-2.5 ${
          mode === 'mobile' ? 'py-1.5 min-h-[44px]' : 'py-2'
        } transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${visual.cardClass}`}
      >
        {cardBody}
      </button>
    );

  if (indentDepth === 0) return <div className="min-w-0">{cardNode}</div>;

  return (
    <div className="relative min-w-0" style={{ paddingLeft: `${indentPx}px` }}>
      <span
        aria-hidden="true"
        className="absolute top-0 bottom-0 border-l border-[var(--border-strong)] opacity-60"
        style={{ left: `${indentPx - 8}px` }}
      />
      <span
        aria-hidden="true"
        className="absolute top-4 w-2 border-t border-[var(--border-strong)] opacity-60"
        style={{ left: `${indentPx - 8}px` }}
      />
      {cardNode}
    </div>
  );
};

export const SwarmFlowCoordinatorNode: React.FC<{
  swarm: SwarmDetailView;
  model: SwarmFlowModel;
  nowTick: number;
  mode: 'desktop' | 'mobile';
  registerNodeRef?: (key: string) => (el: HTMLElement | null) => void;
  onOpenCoordinatorTranscript: () => void;
  t: Translate;
}> = ({ swarm, model, nowTick, mode, registerNodeRef, onOpenCoordinatorTranscript, t }) => {
  const terminal = isSwarmTerminal(swarm.status);
  const idle = evaluateCoordinatorIdle(swarm, nowTick);
  const visual = coordinatorBadge(model.coordinatorStatus, terminal, idle.isIdle, t);
  const hasWorkSession = Boolean(swarm.coordinatorWorkConversationId?.trim());
  const coordLabel = t('swarm.flow.coordinatorLabel');
  const modeLabel = t(hasWorkSession ? 'swarm.flow.coordinatorWorkSession' : 'swarm.flow.coordinatorMainChat');
  const idleText = idle.isIdle
    ? t(idle.hasActiveTool ? 'swarm.flow.idleToolRunning' : 'swarm.flow.idleNoActivity', { count: idle.minutes })
    : '';
  const body = (
    <>
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {visual.icon}
          <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
            {coordLabel}
          </span>
        </span>
        <span className={`text-[11px] whitespace-nowrap shrink-0 ${visual.badgeClass}`}>
          {visual.label}
        </span>
      </div>
      <div className="mt-1 text-[11px] text-[var(--text-muted)] truncate">{modeLabel}</div>
      {idleText && (
        <p
          data-testid="swarm-flow-idle-coordinator"
          className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium leading-snug text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span>{idleText}</span>
        </p>
      )}
    </>
  );

  if (hasWorkSession) {
    return (
      <button
        type="button"
        ref={mode === 'desktop' && registerNodeRef ? registerNodeRef('coordinator') : undefined}
        data-testid="swarm-flow-node-coordinator"
        aria-label={[t('swarm.flow.coordinatorAria', { state: visual.label }), idleText].filter(Boolean).join(' · ')}
        onClick={onOpenCoordinatorTranscript}
        className={`w-full min-w-0 text-left rounded-[var(--radius-md)] border px-2.5 ${
          mode === 'mobile' ? 'py-1.5 min-h-[44px]' : 'py-2'
        } transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] cursor-pointer ${visual.cardClass}`}
      >
        {body}
      </button>
    );
  }
  return (
    <div
      ref={mode === 'desktop' && registerNodeRef ? registerNodeRef('coordinator') : undefined}
      data-testid="swarm-flow-node-coordinator"
      className={`w-full min-w-0 rounded-[var(--radius-md)] border px-2.5 ${
        mode === 'mobile' ? 'py-1.5 min-h-[44px]' : 'py-2'
      } ${visual.cardClass}`}
    >
      {body}
    </div>
  );
};
