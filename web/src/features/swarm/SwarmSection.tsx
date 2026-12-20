import React, { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Network, Sparkles } from 'lucide-react';
import type { BotConfig, SwarmStatus, SwarmView } from '../../types';
import { openSwarmDrawer, useSwarmSelector } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';
import { InspectorSection } from '../inspector/InspectorSection';

const EMPTY_SWARMS: SwarmView[] = [];

function isActiveSwarmStatus(status: SwarmStatus): boolean {
  return status === 'active' || status === 'paused' || status === 'closing';
}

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

function activeStatusPillClass(status: SwarmStatus): string {
  switch (status) {
    case 'paused':
      return 'bg-amber-500/[0.12] text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'closing':
      return 'bg-sky-500/[0.12] text-sky-700 dark:text-sky-300 border-sky-500/25';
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
  const [historyExpanded, setHistoryExpanded] = useState(false);

  useEffect(() => {
    setHistoryExpanded(false);
  }, [conversationId]);

  if (!conversationId || swarms.length === 0) return null;

  const activeSwarms = swarms.filter((s) => isActiveSwarmStatus(s.status));
  const history = swarms.filter((s) => !isActiveSwarmStatus(s.status));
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
    <span>{t('swarm.section.idleCount', { count: history.length })}</span>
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
        {`0 / ${history.length}`}
      </span>
    );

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
            {activeSwarms.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                data-testid={idx === 0 ? 'swarm-section-primary' : 'swarm-section-active'}
                data-swarm-id={item.id}
                onClick={() => openSwarmDrawer(item.id)}
                className="w-full text-left rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] px-2.5 py-2 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-[12px] font-medium text-[var(--text-primary)] truncate min-w-0 flex-1">
                    {item.title}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 text-[10px] font-medium rounded-full border whitespace-nowrap shrink-0 ${activeStatusPillClass(item.status)}`}
                  >
                    {t(`swarm.status.${item.status}`)}
                  </span>
                  <ArrowUpRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                </div>
                <p className="text-[11px] text-[var(--text-muted)] mt-1 tabular-nums">
                  {t('swarm.card.working', { count: item.memberCounts.working })} · {t('swarm.card.waiting', { count: item.memberCounts.waiting })} · {item.autoWakeCount}/{item.maxAutoWakes}
                </p>
              </button>
            ))}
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

        {history.length > 0 && (
          <div>
            <button
              type="button"
              data-testid="swarm-history-toggle"
              aria-expanded={historyExpanded}
              onClick={() => setHistoryExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)] cursor-pointer tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)] rounded-[var(--radius-xs)]"
            >
              {historyExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{t('swarm.section.historyToggle', { count: history.length })}</span>
            </button>
            {historyExpanded && (
              <ul data-testid="swarm-history-list" className="mt-1.5 space-y-1">
                {history.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-testid="swarm-history-item"
                      data-swarm-id={item.id}
                      onClick={() => openSwarmDrawer(item.id)}
                      className="w-full flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] px-2 py-1.5 text-left transition-colors cursor-pointer min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
                    >
                      <span className="text-[11.5px] text-[var(--text-secondary)] truncate min-w-0 flex-1">
                        {item.title}
                      </span>
                      <span className="text-[10px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
                        {t(`swarm.status.${item.status}`)}
                      </span>
                      <ArrowUpRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
