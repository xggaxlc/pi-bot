import React from 'react';
import { evaluateMessageFooterBadges } from '../../lib/extExpr';
import { useI18n } from '../../lib/i18n';
import type { EntryTelemetry, ExtensionView, UiTone } from '../../types';

export interface MessageFooterSlotProps {
  extensions?: readonly ExtensionView[];
  botId?: string | null;
  telemetry?: EntryTelemetry;
  /** Optional inline actions (copy/reply) rendered alongside visible telemetry badges so action buttons do not reserve an extra line. */
  trailingActions?: React.ReactNode;
  /** Render only badge spans (and optional trailingActions) without the outer flex container, for composing with kernel `message.footer` slots. */
  bare?: boolean;
}

const FOOTER_TONE_CLASS: Record<UiTone, string> = {
  neutral: 'text-[var(--text-muted)] border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)]',
  info: 'text-sky-700 dark:text-sky-300 border-sky-500/25 bg-sky-500/10',
  success: 'text-emerald-700 dark:text-emerald-300 border-emerald-500/25 bg-emerald-500/10',
  warning: 'text-amber-700 dark:text-amber-300 border-amber-500/25 bg-amber-500/10',
  danger: 'text-rose-700 dark:text-rose-300 border-rose-500/25 bg-rose-500/10',
};

/**
 * Declarative per-message footer slot rendered below assistant bubbles.
 * Telemetry badges stay outside the hover-only wrapper so they remain visible; optional `trailingActions` share the same row to avoid an idle spacer line.
 */
export const MessageFooterSlot: React.FC<MessageFooterSlotProps> = React.memo(
  function MessageFooterSlot({ extensions, botId, telemetry, trailingActions, bare = false }) {
    const { locale } = useI18n();
    const badges = evaluateMessageFooterBadges(extensions, botId, telemetry, locale);
    if (badges.length === 0) return null;

    const content = (
      <>
        {badges.map((badge) => (
          <span
            key={badge.key}
            title={badge.tooltip}
            data-ext-footer-badge={badge.extId}
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] leading-none tabular-nums ${
              FOOTER_TONE_CLASS[badge.tone] ?? FOOTER_TONE_CLASS.neutral
            }`}
          >
            {badge.label ? <span className="opacity-75">{badge.label}</span> : null}
            <span className="font-medium">{badge.text}</span>
          </span>
        ))}
        {trailingActions}
      </>
    );

    if (bare) return content;

    return (
      <div
        className="flex flex-wrap items-center gap-1.5 pt-1 select-none"
        data-ext-message-footer=""
      >
        {content}
      </div>
    );
  },
);
