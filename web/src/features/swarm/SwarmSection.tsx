import React, { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Network } from 'lucide-react';
import type { BotConfig, SwarmView } from '../../types';
import { openSwarmDrawer, useSwarmSelector } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

const EMPTY_SWARMS: SwarmView[] = [];

export const SwarmSection: React.FC<{ activeBot: BotConfig | null; conversationId?: string | null }> = ({
  conversationId,
}) => {
  const { t } = useI18n();
  const swarms = useSwarmSelector((s) => (conversationId ? (s.byConversation[conversationId] ?? EMPTY_SWARMS) : EMPTY_SWARMS));
  const [historyExpanded, setHistoryExpanded] = useState(false);

  useEffect(() => {
    setHistoryExpanded(false);
  }, [conversationId]);

  if (!conversationId || swarms.length === 0) return null;

  const primary =
    swarms.find((s) => s.status === 'active' || s.status === 'paused' || s.status === 'closing') ??
    swarms[0]!;
  const history = swarms.filter((s) => s.id !== primary.id);

  return (
    <section className="px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Network className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
          <h4 className="text-[12px] font-semibold text-[var(--text-primary)] truncate">{t('swarm.title')}</h4>
        </div>
        <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">{t(`swarm.status.${primary.status}`)}</span>
      </div>
      <button
        type="button"
        data-testid="swarm-section-primary"
        data-swarm-id={primary.id}
        onClick={() => openSwarmDrawer(primary.id)}
        className="w-full text-left rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] px-2.5 py-2 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--text-primary)] truncate">{primary.title}</span>
          <ArrowUpRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        </div>
        <p className="text-[11px] text-[var(--text-muted)] mt-1 tabular-nums">
          {t('swarm.card.working', { count: primary.memberCounts.working })} · {t('swarm.card.waiting', { count: primary.memberCounts.waiting })} · {primary.autoWakeCount}/{primary.maxAutoWakes}
        </p>
      </button>

      {history.length > 0 && (
        <div className="mt-2">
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
    </section>
  );
};
