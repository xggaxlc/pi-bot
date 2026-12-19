import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Network } from 'lucide-react';
import type { ThreadEntry } from '../../types';
import { openSwarmDrawer } from '../../store/swarmStore';
import { useI18n } from '../../lib/i18n';

export const SwarmWakeRow: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const { t } = useI18n();
  const wake = entry.swarmWake;
  const [expanded, setExpanded] = useState(false);

  if (!wake) return null;

  return (
    <div className="my-1 pl-11 max-w-full min-w-0" data-swarm-wake={wake.swarmId}>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 max-w-full min-w-0 text-left px-2.5 py-1 rounded-[var(--radius-sm)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
      >
        {expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
        <Network className="w-3 h-3 shrink-0 text-[var(--accent-brand)] opacity-80" />
        <span className="whitespace-nowrap shrink-0">
          {t('swarm.wake.label', {
            count: wake.count || 1,
            from: wake.fromSeq,
            to: wake.toSeq,
          })}
        </span>
        {wake.authors.length > 0 && (
          <span className="text-[var(--text-secondary)] truncate min-w-0 sm:max-w-[180px]">
            ({wake.authors.join(', ')})
          </span>
        )}
      </button>
      {expanded && (
        <div className="mt-1 ml-2 px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-secondary)] max-w-lg">
          {wake.preview && <p className="break-words">{wake.preview}</p>}
          <button
            type="button"
            onClick={() => openSwarmDrawer(wake.swarmId, 'board')}
            className="mt-1.5 text-[11px] font-medium text-[var(--accent-brand)] hover:underline cursor-pointer"
          >
            {t('swarm.card.open')}
          </button>
        </div>
      )}
    </div>
  );
};
