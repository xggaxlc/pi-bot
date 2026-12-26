import React from 'react';
import { Button } from 'pi-bot/client';
import type { FeishuCandidate } from '../shared/types.js';
import { formatFeishuShortDateTime, useFeishuI18n, type FeishuLocale } from './i18n';
import { AlertCircleIcon } from './icons';

export interface FeishuCandidateListProps {
  candidates: FeishuCandidate[];
  ownerKnown: boolean;
  busyAction: string | null;
  onConfirm: (messageId: string) => void;
  onReject: (messageId: string) => void;
}

function formatCandidateTime(ts: number, locale: FeishuLocale): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return formatFeishuShortDateTime(date, sameDay, locale);
}

export const FeishuCandidateList: React.FC<FeishuCandidateListProps> = ({
  candidates,
  ownerKnown,
  busyAction,
  onConfirm,
  onReject,
}) => {
  const { t, locale } = useFeishuI18n();

  if (candidates.length === 0) {
    return (
      <p className="pibot-feishu-candidates-empty">
        {t('feishu.waiting.empty')}
      </p>
    );
  }

  return (
    <div className="pibot-feishu-stack-md">
      <div className="pibot-feishu-candidates-title">
        {t('feishu.waiting.candidatesTitle', { count: candidates.length })}
      </div>
      <ul className="pibot-feishu-candidates-list">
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
              className="pibot-feishu-candidate-item"
            >
              <div className="pibot-feishu-candidate-head">
                <div className="pibot-feishu-candidate-sender">
                  <span className="pibot-feishu-candidate-name">
                    {candidate.senderName || t('feishu.waiting.candidate.unnamedSender')}
                  </span>
                  <span className="pibot-feishu-candidate-tail">
                    {t('feishu.waiting.candidate.tail', { tail: candidate.senderIdTail })}
                  </span>
                </div>
                {timeText && (
                  <span className="pibot-feishu-candidate-time">
                    {t('feishu.waiting.candidate.time')}: {timeText}
                  </span>
                )}
              </div>

              <div className="pibot-feishu-candidate-meta">
                <p className="pibot-feishu-candidate-line">
                  <span className="pibot-feishu-candidate-key">{t('feishu.waiting.candidate.chat')}: </span>
                  <span className="pibot-feishu-candidate-val">
                    {candidate.chatName || t('feishu.waiting.candidate.unnamedChat')}
                  </span>
                </p>
                <p className="pibot-feishu-candidate-line">
                  <span className="pibot-feishu-candidate-key">{t('feishu.waiting.candidate.preview')}: </span>
                  <span className="pibot-feishu-candidate-val">
                    {candidate.preview || t('feishu.waiting.candidate.emptyPreview')}
                  </span>
                </p>
              </div>

              {refusalText && (
                <p
                  role="alert"
                  className="pibot-feishu-alert pibot-feishu-alert--with-icon"
                >
                  <AlertCircleIcon className="pibot-feishu-icon-sm pibot-feishu-icon-offset" />
                  <span>{refusalText}</span>
                </p>
              )}

              <div className="pibot-feishu-actions pibot-feishu-actions--tight">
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
