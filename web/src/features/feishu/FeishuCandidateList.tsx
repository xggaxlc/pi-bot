import React from 'react';
import { AlertCircle } from 'lucide-react';
import type { FeishuCandidate } from '../../types';
import { formatShortDateTime, useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';

export interface FeishuCandidateListProps {
  candidates: FeishuCandidate[];
  ownerKnown: boolean;
  busyAction: string | null;
  onConfirm: (messageId: string) => void;
  onReject: (messageId: string) => void;
}

function formatCandidateTime(ts: number, locale: 'zh-Hans' | 'zh-Hant' | 'en'): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return formatShortDateTime(date, sameDay, locale);
}

export const FeishuCandidateList: React.FC<FeishuCandidateListProps> = ({
  candidates,
  ownerKnown,
  busyAction,
  onConfirm,
  onReject,
}) => {
  const { t, locale } = useI18n();

  if (candidates.length === 0) {
    return (
      <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
        {t('feishu.waiting.empty')}
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium text-[var(--text-secondary)]">
        {t('feishu.waiting.candidatesTitle', { count: candidates.length })}
      </div>
      <ul className="space-y-2">
        {candidates.map((candidate) => {
          const confirmBusy = busyAction === `confirm:${candidate.messageId}`;
          const rejectBusy = busyAction === `reject:${candidate.messageId}`;
          const anyBusy = busyAction !== null;
          const refusalText = candidate.refusal
            ? t(
                candidate.refusal === 'external_group'
                  ? 'feishu.waiting.refusal.external_group'
                  : 'feishu.waiting.refusal.chat_unreadable',
              )
            : '';
          const timeText = formatCandidateTime(candidate.createdAt, locale);

          return (
            <li
              key={candidate.messageId}
              className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[var(--text-primary)] break-words">
                    {candidate.senderName || t('feishu.waiting.candidate.unnamedSender')}
                  </span>
                  <span className="inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {t('feishu.waiting.candidate.tail', { tail: candidate.senderIdTail })}
                  </span>
                </div>
                {timeText && (
                  <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">
                    {t('feishu.waiting.candidate.time')}: {timeText}
                  </span>
                )}
              </div>

              <div className="space-y-1 text-[11px] text-[var(--text-secondary)]">
                <p className="break-words">
                  <span className="text-[var(--text-muted)]">{t('feishu.waiting.candidate.chat')}: </span>
                  <span className="text-[var(--text-primary)]">
                    {candidate.chatName || t('feishu.waiting.candidate.unnamedChat')}
                  </span>
                </p>
                <p className="break-words">
                  <span className="text-[var(--text-muted)]">{t('feishu.waiting.candidate.preview')}: </span>
                  <span className="text-[var(--text-primary)]">
                    {candidate.preview || t('feishu.waiting.candidate.emptyPreview')}
                  </span>
                </p>
              </div>

              {refusalText && (
                <p
                  role="alert"
                  className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-rose-700 dark:text-rose-300"
                >
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{refusalText}</span>
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  loading={rejectBusy}
                  disabled={anyBusy}
                  onClick={() => onReject(candidate.messageId)}
                >
                  {t('feishu.waiting.candidate.ignore')}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  loading={confirmBusy}
                  disabled={anyBusy || Boolean(candidate.refusal)}
                  onClick={() => onConfirm(candidate.messageId)}
                >
                  {ownerKnown
                    ? t('feishu.waiting.candidate.confirmMe')
                    : t('feishu.waiting.candidate.setOwner')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
};
