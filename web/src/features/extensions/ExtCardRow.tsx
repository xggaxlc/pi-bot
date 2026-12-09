import React, { useRef, useState } from 'react';
import { Ban, Check, Clock, Puzzle } from 'lucide-react';
import { submitExtCardAction } from '../../lib/api';
import type { ExtCardView, ExtensionActionPayload } from '../../types';
import { UiBlockRenderer } from './UiBlockRenderer';
import { useI18n } from '../../lib/i18n';

export interface ExtCardRowProps {
  card: ExtCardView;
  showId?: boolean;
  onCardUpdated?: (card: ExtCardView) => void;
}

function formatClock(at?: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const ExtCardRow: React.FC<ExtCardRowProps> = ({
  card,
  showId = false,
  onCardUpdated,
}) => {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState('');
  const [localCard, setLocalCard] = useState<ExtCardView | null>(null);

  const effective =
    localCard && localCard.cardId === card.cardId && localCard.updatedAt > card.updatedAt
      ? localCard
      : card;

  if (effective.status === 'resolved') {
    const time = formatClock(effective.updatedAt);
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-ext-card=""
        data-ext-card-id={effective.cardId}
        data-ext-card-status="resolved"
      >
        <div className="min-w-0">
          <p className="inline-flex items-start gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <Check className="w-3.5 h-3.5 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              {effective.resolvedText || effective.title || t('ws.ext.doneDefault')}
              {time ? ` · ${time}` : ''}
            </span>
            {showId ? (
              <span className="text-[var(--text-muted)] font-mono">
                {effective.extId}#{effective.cardId}
              </span>
            ) : null}
          </p>
        </div>
      </div>
    );
  }

  if (effective.status === 'closed' || effective.status === 'expired') {
    const time = formatClock(effective.updatedAt);
    const reasonText =
      effective.status === 'expired'
        ? t('ws.ext.expired')
        : effective.closedReason === 'answered_by_text'
          ? t('ws.ext.answeredByText')
          : effective.closedReason || t('ws.ext.closed');
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-ext-card=""
        data-ext-card-id={effective.cardId}
        data-ext-card-status={effective.status}
      >
        <div className="min-w-0">
          <p className="inline-flex items-start gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            {effective.status === 'expired' ? (
              <Clock className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
            ) : (
              <Ban className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
            )}
            <span>
              {effective.title ? `${effective.title} · ` : ''}
              {reasonText}
              {time ? ` · ${time}` : ''}
            </span>
            {showId ? (
              <span className="text-[var(--text-muted)] font-mono">
                {effective.extId}#{effective.cardId}
              </span>
            ) : null}
          </p>
        </div>
      </div>
    );
  }

  const handleAction = async (payload: ExtensionActionPayload) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError('');
    try {
      const res = await submitExtCardAction(effective.extId, effective.cardId, payload);
      if (res.card) {
        setLocalCard(res.card);
        onCardUpdated?.(res.card);
      }
      if (!res.ok && res.error) {
        setError(res.error);
      }
    } catch (err) {
      const conflictCard = (err as { card?: ExtCardView } | null)?.card;
      if (conflictCard && conflictCard.cardId === effective.cardId) {
        setLocalCard(conflictCard);
        onCardUpdated?.(conflictCard);
      }
      setError(err instanceof Error ? err.message : t('ws.ext.actionFailed'));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <div
      className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
      data-ext-card=""
      data-ext-card-id={effective.cardId}
      data-ext-card-status="active"
    >
      <div className="border border-[var(--border-subtle)] border-l-[3px] border-l-[var(--accent-brand)] bg-[var(--bg-elevated)] shadow-2xs overflow-hidden max-w-xl w-full min-w-0 rounded-[var(--radius-lg)]">
        <div className="p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)] min-w-0">
              <Puzzle className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
              <span className="truncate">{effective.title || effective.extId}</span>
            </div>
            {showId ? (
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {effective.extId}#{effective.cardId}
              </span>
            ) : null}
          </div>

          <UiBlockRenderer
            blocks={effective.blocks}
            disabled={pending}
            onAction={handleAction}
          />

          {error ? (
            <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};
