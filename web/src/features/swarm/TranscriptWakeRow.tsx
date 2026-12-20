import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Network } from 'lucide-react';
import type { ThreadEntry } from '../../types';
import { useI18n } from '../../lib/i18n';

export const TranscriptWakeRow: React.FC<{
  entry: ThreadEntry;
  clock: string;
  onJumpToBoardSeq?: (seq: number) => void;
}> = ({ entry, clock, onJumpToBoardSeq }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const wake = entry.swarmWake;
  const wakeLabel = wake
    ? t('swarm.wake.label', {
        count: wake.count || 1,
        from: wake.fromSeq,
        to: wake.toSeq,
      }) + (wake.authors.length > 0 ? ` (${wake.authors.join(', ')})` : '')
    : (entry.text ?? '').trim();
  const preview = wake?.preview?.trim() ?? '';
  const jumpSeq = wake ? wake.toSeq || wake.fromSeq : 0;
  const canJump = Boolean(onJumpToBoardSeq && jumpSeq > 0);
  const canExpand = Boolean(preview || canJump);

  if (!canExpand) {
    return (
      <div
        data-testid="swarm-transcript-wake"
        className="flex min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_20%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_5%,transparent)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]"
      >
        <Network className="w-3 h-3 shrink-0 text-[var(--accent-brand)] opacity-80" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{wakeLabel}</span>
        {clock && <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">{clock}</span>}
      </div>
    );
  }

  return (
    <div
      data-testid="swarm-transcript-wake"
      className="min-w-0 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent-brand)_20%,transparent)] bg-[color-mix(in_srgb,var(--accent-brand)_5%,transparent)]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--accent-brand)_8%,transparent)] transition-colors cursor-pointer"
      >
        {expanded ? (
          <ChevronDown className="w-3 h-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-3 h-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        )}
        <Network className="w-3 h-3 shrink-0 text-[var(--accent-brand)] opacity-80" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{wakeLabel}</span>
        {clock && <span className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0">{clock}</span>}
        <span className="text-[10px] font-medium text-[var(--accent-brand)] whitespace-nowrap shrink-0">
          {t(expanded ? 'swarm.coordinator.wakeCollapse' : 'swarm.coordinator.wakeExpand')}
        </span>
      </button>
      {expanded && (
        <div
          data-testid="swarm-transcript-wake-detail"
          className="border-t border-[color-mix(in_srgb,var(--accent-brand)_15%,transparent)] px-3 py-2 space-y-1.5 text-[11.5px] text-[var(--text-secondary)]"
        >
          {preview && (
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-snug">{preview}</p>
          )}
          {canJump && (
            <button
              type="button"
              data-testid="swarm-transcript-wake-jump"
              onClick={() => onJumpToBoardSeq?.(jumpSeq)}
              className="text-[11px] font-medium text-[var(--accent-brand)] hover:underline cursor-pointer"
            >
              {t('swarm.coordinator.viewInBoard')}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
