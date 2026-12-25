import React from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, RefreshCw, RotateCcw } from 'lucide-react';
import type { SwarmDetailView, SwarmMemberActivity, SwarmView } from '../../types';
import type { MessageKey } from '../../lib/i18n';
import { selectMiniCardMembers, type MiniCardMemberItem } from './swarmCardModel';
import { evaluateCoordinatorIdle } from './swarmIdle';

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

function shortActivityLabel(activity: SwarmMemberActivity | undefined, t: Translate): string {
  if (!activity) return '';
  const file = activity.label?.trim() ?? '';
  switch (activity.kind) {
    case 'thinking':
      return t('swarm.flow.activity.thinking');
    case 'reading':
      return file ? t('swarm.flow.activity.readingFile', { file }) : t('swarm.flow.activity.reading');
    case 'editing':
      return file ? t('swarm.flow.activity.editingFile', { file }) : t('swarm.flow.activity.editing');
    case 'testing':
      return t('swarm.flow.activity.testing');
    case 'command':
      return t('swarm.flow.activity.command');
    case 'messaging':
      return t('swarm.flow.activity.messaging');
    default:
      return '';
  }
}

function chipStyle(item: MiniCardMemberItem, t: Translate): {
  boxClass: string;
  dotClass: string;
  icon?: React.ReactNode;
  subText: string;
} {
  const { member, idle } = item;
  if (idle.isIdle) {
    return {
      boxClass: 'border-amber-500/60 bg-amber-500/[0.1] text-amber-900 dark:text-amber-100',
      dotClass: 'bg-amber-500',
      icon: <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />,
      subText: t(idle.hasActiveTool ? 'swarm.card.miniToolIdle' : 'swarm.card.miniIdle', { count: idle.minutes }),
    };
  }
  if (member.review?.state === 'rejected') {
    const count = member.review.rejectCount;
    return {
      boxClass: 'border-orange-500/50 bg-orange-500/[0.08] text-orange-900 dark:text-orange-100',
      dotClass: 'bg-orange-500',
      icon: <RotateCcw className="w-2.5 h-2.5 shrink-0 text-orange-600 dark:text-orange-400" aria-hidden="true" />,
      subText: count > 1 ? t('swarm.review.rejectCount', { count }) : t('swarm.review.rejected'),
    };
  }
  if (member.review?.state === 'pending_review') {
    return {
      boxClass: 'border-sky-500/45 bg-sky-500/[0.08] text-sky-900 dark:text-sky-100',
      dotClass: 'bg-sky-500',
      icon: <RefreshCw className="w-2.5 h-2.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />,
      subText: t('swarm.review.pendingReview'),
    };
  }
  if (member.state === 'working') {
    const act = shortActivityLabel(member.activity, t);
    return {
      boxClass: 'border-sky-500/35 bg-sky-500/[0.05] text-[var(--text-primary)]',
      dotClass: 'bg-sky-500 motion-safe:animate-pulse',
      subText: act || t('swarm.memberState.working'),
    };
  }
  if (member.review?.state === 'passed') {
    return {
      boxClass: 'border-emerald-500/40 bg-emerald-500/[0.07] text-emerald-900 dark:text-emerald-100',
      dotClass: 'bg-emerald-500',
      icon: <CheckCircle2 className="w-2.5 h-2.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />,
      subText: t('swarm.review.passed'),
    };
  }
  if (member.state === 'stopped' && member.error?.trim()) {
    return {
      boxClass: 'border-rose-500/45 bg-rose-500/[0.07] text-rose-800 dark:text-rose-200',
      dotClass: 'bg-rose-500',
      subText: t('swarm.stopReason.error'),
    };
  }
  if (member.role === 'verifier' && member.review && ((member.review.passCount ?? 0) > 0 || (member.review.failCount ?? 0) > 0)) {
    return {
      boxClass: 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]',
      dotClass: 'bg-emerald-500/80',
      subText: t('swarm.flow.verifierCounts', { pass: member.review.passCount ?? 0, fail: member.review.failCount ?? 0 }),
    };
  }
  return {
    boxClass: 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
    dotClass: member.state === 'stopped' ? 'bg-amber-500/70' : 'bg-[var(--text-muted)] opacity-60',
    subText: t(`swarm.memberState.${member.state}`),
  };
}

const MemberChip: React.FC<{ item: MiniCardMemberItem; t: Translate }> = ({ item, t }) => {
  const style = chipStyle(item, t);
  return (
    <span
      data-testid={`swarm-card-mini-node-${item.member.name}`}
      data-idle={item.idle.isIdle ? 'true' : undefined}
      className={`inline-flex items-center gap-1 min-w-0 max-w-full sm:max-w-[152px] h-[21px] sm:h-[22px] px-1.5 rounded-[var(--radius-sm)] border text-[10px] sm:text-[10.5px] leading-none ${style.boxClass}`}
    >
      {style.icon ?? <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${style.dotClass}`} aria-hidden="true" />}
      <span className="font-medium truncate max-w-[68px]">{item.member.name}</span>
      <span className="text-[10px] opacity-80 truncate">{style.subText}</span>
    </span>
  );
};

export const SwarmCardMiniFlow: React.FC<{
  swarm: SwarmView;
  detail?: SwarmDetailView;
  nowMs: number;
  t: Translate;
}> = ({ swarm, detail, nowMs, t }) => {
  if (!detail) {
    return (
      <div
        data-testid="swarm-card-mini-flow"
        className="mt-2 h-[28px] flex items-center text-[11px] text-[var(--text-muted)]"
      >
        {t('swarm.card.miniLoading')}
      </div>
    );
  }

  const selection = selectMiniCardMembers(detail.members, swarm.status, nowMs);
  const coordIdle = evaluateCoordinatorIdle(detail, nowMs);
  const coordStatus = swarm.status !== 'active' && swarm.coordinatorStatus === 'failed'
    ? 'idle'
    : swarm.coordinatorStatus ?? 'idle';

  const coordClass = coordIdle.isIdle
    ? 'border-amber-500/60 bg-amber-500/[0.1] text-amber-900 dark:text-amber-100'
    : coordStatus === 'failed'
      ? 'border-rose-500/45 bg-rose-500/[0.08] text-rose-800 dark:text-rose-200'
      : coordStatus === 'working'
        ? 'border-sky-500/45 bg-sky-500/[0.07] text-sky-900 dark:text-sky-100'
        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]';
  const coordDot = coordIdle.isIdle
    ? 'bg-amber-500'
    : coordStatus === 'failed'
      ? 'bg-rose-500'
      : coordStatus === 'working'
        ? 'bg-sky-500 motion-safe:animate-pulse'
        : 'bg-[var(--text-muted)] opacity-60';
  const coordSub = coordIdle.isIdle
    ? t(coordIdle.hasActiveTool ? 'swarm.card.miniToolIdle' : 'swarm.card.miniIdle', { count: coordIdle.minutes })
    : t(`swarm.coordinator.status.${coordStatus}`);

  if (selection.totalAlive === 0) {
    return (
      <div
        data-testid="swarm-card-mini-flow"
        className="mt-2 h-[28px] flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
      >
        <span className="truncate">{t('swarm.flow.noMembersYet')}</span>
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-card-mini-flow"
      className="mt-1.5 sm:mt-2 flex flex-col gap-1 min-w-0"
    >
      {selection.workers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 min-w-0">
          {selection.workers.map((item) => (
            <MemberChip key={item.member.name} item={item} t={t} />
          ))}
          {selection.verifiers.length === 0 && selection.hiddenCount > 0 && (
            <span
              data-testid="swarm-card-mini-more"
              className="inline-flex items-center h-[22px] px-1.5 rounded-[var(--radius-sm)] border border-dashed border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)] whitespace-nowrap shrink-0"
            >
              {t('swarm.card.moreMembers', { count: selection.hiddenCount })}
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap sm:flex-nowrap items-center gap-1 sm:gap-1.5 min-w-0 shrink-0">
        {selection.verifiers.length > 0 && (
          <>
            <ArrowRight className="w-3 h-3 text-[var(--text-muted)] opacity-70 shrink-0" aria-hidden="true" />
            {selection.verifiers.map((item) => (
              <MemberChip key={item.member.name} item={item} t={t} />
            ))}
            {selection.hiddenCount > 0 && (
              <span
                data-testid="swarm-card-mini-more"
                className="inline-flex items-center h-[21px] sm:h-[22px] px-1.5 rounded-[var(--radius-sm)] border border-dashed border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)] whitespace-nowrap shrink-0"
              >
                {t('swarm.card.moreMembers', { count: selection.hiddenCount })}
              </span>
            )}
          </>
        )}
        <ArrowRight className="w-3 h-3 text-[var(--text-muted)] opacity-70 shrink-0" aria-hidden="true" />
        <span
          data-testid="swarm-card-mini-coordinator"
          className={`inline-flex items-center gap-1 min-w-0 max-w-full sm:max-w-[128px] h-[21px] sm:h-[22px] px-1.5 rounded-[var(--radius-sm)] border text-[10px] sm:text-[10.5px] leading-none shrink-0 ${coordClass}`}
        >
          {coordIdle.isIdle ? (
            <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          ) : (
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${coordDot}`} aria-hidden="true" />
          )}
          <span className="font-medium shrink-0">{t('swarm.flow.coordinatorLabel')}</span>
          <span className="text-[10px] opacity-80 truncate">{coordSub}</span>
        </span>
      </div>
    </div>
  );
};
