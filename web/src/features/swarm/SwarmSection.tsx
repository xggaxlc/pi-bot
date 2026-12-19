import React from 'react';
import { ArrowUpRight, Network } from 'lucide-react';
import type { BotConfig, SwarmView } from '../../types';
import { openSwarmDrawer, useSwarmSelector } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

const EMPTY_SWARMS: SwarmView[] = [];

export const SwarmSection: React.FC<{ activeBot: BotConfig | null; conversationId?: string | null }> = ({
  conversationId,
}) => {
  const { t } = useI18n();
  const swarms = useSwarmSelector((s) => (conversationId ? (s.byConversation[conversationId] ?? EMPTY_SWARMS) : EMPTY_SWARMS));

  if (!conversationId || swarms.length === 0) return null;

  const latest = swarms[0]!;

  return (
    <section className="px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Network className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
          <h4 className="text-[12px] font-semibold text-[var(--text-primary)] truncate">{t('swarm.title')}</h4>
        </div>
        <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">{t(`swarm.status.${latest.status}`)}</span>
      </div>
      <button
        type="button"
        onClick={() => openSwarmDrawer(latest.id)}
        className="w-full text-left rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] px-2.5 py-2 transition-colors cursor-pointer"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--text-primary)] truncate">{latest.title}</span>
          <ArrowUpRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
        </div>
        <p className="text-[11px] text-[var(--text-muted)] mt-1 tabular-nums">
          {t('swarm.card.working', { count: latest.memberCounts.working })} · {t('swarm.card.waiting', { count: latest.memberCounts.waiting })} · {latest.autoWakeCount}/{latest.maxAutoWakes}
        </p>
      </button>
    </section>
  );
};
