import React, { useEffect, useState } from 'react';
import { Clock, ExternalLink, Network, Sparkles } from 'lucide-react';
import type { BotConfig, SwarmStatus, SwarmView } from '../../types';
import {
  isActiveSwarmStatus,
  loadMoreSwarmsForConversation,
  openSwarmDrawer,
  useSwarmSelector,
} from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { formatTime } from '../chat/handoff/handoffDescribe';
import { InspectorSection } from '../inspector/InspectorSection';
import { WorkHistoryArchive } from '../inspector/WorkHistoryArchive';
import { isSwarmTerminal, resolveSwarmCardTimestamp } from './swarmDisplay';

const EMPTY_SWARMS: SwarmView[] = [];

function activeStatusTextClass(status: SwarmStatus): string {
  switch (status) {
    case 'paused':
      return 'text-amber-700 dark:text-amber-300';
    case 'closing':
      return 'text-sky-700 dark:text-sky-300';
    default:
      return 'text-emerald-700 dark:text-emerald-300';
  }
}

function activeStatusDotClass(status: SwarmStatus): string {
  switch (status) {
    case 'paused':
      return 'bg-amber-500';
    case 'closing':
      return 'bg-sky-500 animate-pulse';
    default:
      return 'bg-emerald-500 animate-pulse';
  }
}

function statusPillClass(status: SwarmStatus): string {
  switch (status) {
    case 'paused':
      return 'bg-amber-500/[0.12] text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'closing':
      return 'bg-sky-500/[0.12] text-sky-700 dark:text-sky-300 border-sky-500/25';
    case 'completed':
      return 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
    case 'cancelled':
      return 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20';
    default:
      return 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
  }
}

export const SwarmSection: React.FC<{ activeBot: BotConfig | null; conversationId?: string | null }> = ({
  activeBot,
  conversationId,
}) => {
  const { t } = useI18n();
  const swarms = useSwarmSelector((s) => (conversationId ? (s.byConversation[conversationId] ?? EMPTY_SWARMS) : EMPTY_SWARMS));
  const pagination = useSwarmSelector((s) => (conversationId ? s.paginationByConversation[conversationId] : undefined));
  const [historyExpanded, setHistoryExpanded] = useState(false);

  useEffect(() => {
    setHistoryExpanded(false);
  }, [conversationId]);

  const activeSwarms = swarms.filter((s) => isActiveSwarmStatus(s.status));
  const history = swarms.filter((s) => !isActiveSwarmStatus(s.status));
  const archivedCount = pagination ? Math.max(pagination.counts.archived, history.length) : history.length;

  if (!conversationId || (swarms.length === 0 && archivedCount <= 0)) return null;

  const activeCount = activeSwarms.length;
  const primary = activeSwarms[0] ?? null;

  const subtitle = activeBot
    ? t('swarm.section.subtitleWithBot', { name: activeBot.name })
    : t('swarm.section.subtitleAnon');

  const collapsedSummaryNode = primary ? (
    <span className={`${activeStatusTextClass(primary.status)} font-medium`}>
      {t('swarm.section.activeSummary', {
        status: t(`swarm.status.${primary.status}`),
        title: primary.title,
        more: activeCount > 1 ? t('swarm.section.moreActive', { count: activeCount }) : '',
      })}
    </span>
  ) : (
    <span>{t('swarm.section.idleCount', { count: archivedCount })}</span>
  );

  const badgeNode =
    primary && activeCount > 0 ? (
      <span
        className={`inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap shrink-0 ${activeStatusTextClass(activeCount === 1 ? primary.status : 'active')}`}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${activeStatusDotClass(activeCount === 1 ? primary.status : 'active')}`}
          aria-hidden="true"
        />
        <span>
          {activeCount === 1 && primary.status !== 'active'
            ? t(`swarm.status.${primary.status}`)
            : t('swarm.section.activeBadge', { count: activeCount })}
        </span>
      </span>
    ) : (
      <span className="text-[11px] font-mono tabular-nums text-[var(--text-muted)] whitespace-nowrap shrink-0">
        {`0 / ${archivedCount}`}
      </span>
    );

  const renderSwarmCard = (item: SwarmView, isArchive = false, primaryCard = false) => {
    const isTerminal = isSwarmTerminal(item.status);
    const summaryText = (isTerminal ? item.overview?.closeSummary?.trim() : '') || item.goal?.trim() || '';
    const memberSummary = isTerminal
      ? t('swarm.card.memberTotal', { count: item.memberCounts.total })
      : [
          t('swarm.card.working', { count: item.memberCounts.working }),
          t('swarm.card.waiting', { count: item.memberCounts.waiting }),
          ...(item.memberCounts.stopped > 0
            ? [t('swarm.card.stopped', { count: item.memberCounts.stopped })]
            : []),
        ].join(' · ');
    const deadlineLabel = item.deadlineAt && item.deadlineAt > 0 ? formatTime(item.deadlineAt) : '';
    const timeLabel = formatTime(resolveSwarmCardTimestamp(item));

    return (
      <button
        key={item.id}
        type="button"
        data-testid={isArchive ? 'swarm-history-item' : primaryCard ? 'swarm-section-primary' : 'swarm-section-active'}
        data-swarm-id={item.id}
        onClick={() => openSwarmDrawer(item.id)}
        className={`group block w-full text-left p-2 rounded-[var(--radius-sm)] border transition-colors cursor-pointer space-y-1.5 min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)] ${
          isArchive
            ? 'bg-transparent border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
            : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]'
        }`}
      >
        {/* 顶部标题与状态徽标 */}
        <div className="flex items-start justify-between gap-1.5 min-w-0">
          <span
            className={`text-xs font-medium leading-snug line-clamp-2 min-w-0 flex-1 group-hover:text-[var(--accent-brand)] transition-colors ${
              isArchive ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'
            }`}
          >
            {item.title}
          </span>
          <span
            className={`px-1.5 py-0.5 text-[10px] font-medium rounded-full border whitespace-nowrap shrink-0 ${statusPillClass(item.status)}`}
          >
            {t(`swarm.status.${item.status}`)}
          </span>
        </div>

        {/* 内容行：终态优先收口摘要，否则显示目标 */}
        {summaryText && (
          <p
            data-testid="swarm-card-summary"
            className="text-[11px] text-[var(--text-secondary)] leading-snug line-clamp-2 break-words"
          >
            {summaryText}
          </p>
        )}

        {/* 元信息行：成员状态/总数、自动唤醒预算与可选截止时间 */}
        <div
          data-testid="swarm-card-meta"
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[var(--text-muted)] tabular-nums"
        >
          <span>{memberSummary}</span>
          <span aria-hidden="true">·</span>
          <span>{t('swarm.card.autoWake', { count: item.autoWakeCount, max: item.maxAutoWakes })}</span>
          {deadlineLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span data-testid="swarm-card-deadline">
                {t('swarm.card.deadline', { time: deadlineLabel })}
              </span>
            </>
          )}
        </div>

        {/* 底部绝对时间与查看详情提示 */}
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] group-hover:text-[var(--accent-brand)] transition-colors pt-0.5">
          <span
            data-testid={isArchive ? 'swarm-history-card-time' : 'swarm-card-time'}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] whitespace-nowrap shrink-0 tabular-nums"
          >
            {timeLabel && <Clock className="w-3 h-3 shrink-0 opacity-70" aria-hidden="true" />}
            <span>{timeLabel}</span>
          </span>
          <span className="inline-flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0">
            {t('swarm.section.viewDetail')} <ExternalLink className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
          </span>
        </div>
      </button>
    );
  };

  return (
    <InspectorSection
      id="swarm"
      icon={Network}
      title={t('swarm.title')}
      subtitle={subtitle}
      collapsedSummary={collapsedSummaryNode}
      badge={badgeNode}
      defaultOpen={true}
    >
      <div className="space-y-2">
        {activeSwarms.length > 0 ? (
          <div className="space-y-2">
            {activeSwarms.map((item, idx) => renderSwarmCard(item, false, idx === 0))}
          </div>
        ) : (
          <div
            data-testid="swarm-section-empty"
            className="py-0.5 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
          >
            <Sparkles className="w-3 h-3 text-[var(--text-muted)] opacity-60 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('swarm.section.empty')}</span>
          </div>
        )}

        <WorkHistoryArchive
          label={t('swarm.section.historyLabel')}
          items={history}
          archivedCount={archivedCount}
          open={historyExpanded}
          onToggle={() => setHistoryExpanded((prev) => !prev)}
          renderCard={(item) => renderSwarmCard(item, true)}
          hasMore={Boolean(pagination?.nextCursor)}
          loadingMore={Boolean(pagination?.loadingMore)}
          loadMoreError={pagination?.loadMoreError ?? null}
          onLoadMore={() => {
            if (conversationId) void loadMoreSwarmsForConversation(conversationId);
          }}
          testIdPrefix="swarm"
        />
      </div>
    </InspectorSection>
  );
};
