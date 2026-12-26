import React, { useState } from 'react';
import { AlarmClock } from 'lucide-react';
import type { ThreadEntry } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { formatShortClock } from '../../swarm/swarmDisplay';

const REASON_COLLAPSE_CHARS = 90;
const REASON_COLLAPSE_LINES = 2;

function isLongReason(text: string): boolean {
  if (text.length > REASON_COLLAPSE_CHARS) return true;
  return text.split('\n').length > REASON_COLLAPSE_LINES;
}

/**
 * Lightweight card rendered when a scheduled follow-up reminder (`app.followup-wake`) triggers.
 * Uses its own `data-followup-notice` hook so skin overrides for generic short system notes do not turn it into a pill.
 */
export const FollowupNoticeRow: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const reason = (entry.followupNotice?.reason ?? entry.text ?? '').trim();
  if (!reason && !entry.followupNotice) return null;

  const clock = formatShortClock(entry.followupNotice?.at ?? entry.ts);
  const collapsible = isLongReason(reason);

  return (
    <div
      className="my-1.5 flex justify-start pl-0 sm:pl-11 min-w-0 max-w-full"
      role="note"
      data-followup-notice=""
    >
      <div className="w-full max-w-md rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_35%,transparent)] px-3 py-2 min-w-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlarmClock className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
            <span className="text-[12px] font-medium text-[var(--text-primary)] truncate">
              {t('chat.followup.noticeTriggered')}
            </span>
          </div>
          {clock && (
            <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums shrink-0">{clock}</span>
          )}
        </div>
        {reason && (
          <div className="mt-1 min-w-0">
            <p
              className={`text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${
                collapsible && !expanded ? 'line-clamp-2' : ''
              }`}
            >
              {reason}
            </p>
            {collapsible && (
              <div className="mt-0.5 flex justify-end">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((prev) => !prev)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer rounded-[var(--radius-xs)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-brand)]"
                >
                  {t(expanded ? 'chat.followup.collapseReason' : 'chat.followup.expandReason')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
