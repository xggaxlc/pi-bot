import React from 'react';
import type { ThreadAttachment, ThreadEntry } from '../../../types';
import { AttachmentList } from '../AttachmentList';
import { EntryTimestamp } from '../../../components/EntryTimestamp';
import { CollapsibleTextBubble } from './CollapsibleTextBubble';
import { useI18n } from '../../../lib/i18n';

export interface FeishuMessageRowProps {
  entry: ThreadEntry;
  displayTs: number;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
}

/** 飞书群消息行：复用用户气泡的右侧纯文本折叠与复制样式，抬头标明来源与成员身份。 */
export const FeishuMessageRow: React.FC<FeishuMessageRowProps> = ({
  entry,
  displayTs,
  onOpenLightbox,
}) => {
  const { t } = useI18n();
  const feishu = entry.feishu;
  if (!feishu) return null;

  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const hasText = Boolean(feishu.text.trim());
  if (!hasText && !hasAttachments) return null;

  const senderName = feishu.sender.trim();
  const isMember = feishu.role === 'member';

  return (
    <div
      data-feishu-message=""
      className="group flex flex-col items-end gap-1.5 min-w-0 max-w-full"
    >
      <div
        data-feishu-header=""
        className="flex flex-wrap items-center justify-end gap-1.5 pr-1 max-w-full text-[11px] text-[var(--text-muted)] select-none"
      >
        <span className="shrink-0">{t('chat.row.feishuLabel')}</span>
        {senderName && (
          <>
            <span className="text-[10px]" aria-hidden="true">·</span>
            <span
              title={senderName}
              className="font-medium text-[var(--text-secondary)] max-w-[min(200px,60vw)] truncate"
            >
              {senderName}
            </span>
          </>
        )}
        {isMember && (
          <span
            data-feishu-role="member"
            className="inline-flex shrink-0 items-center rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-px text-[10px] font-medium leading-[1.3] text-[var(--text-secondary)]"
          >
            {t('chat.row.feishuMemberBadge')}
          </span>
        )}
        {displayTs > 0 && (
          <>
            <span className="text-[10px]" aria-hidden="true">·</span>
            <span className="tabular-nums shrink-0">
              <EntryTimestamp ts={displayTs} />
            </span>
          </>
        )}
      </div>

      {hasAttachments && (
        <AttachmentList
          attachments={entry.attachments!}
          align="end"
          entryId={entry.id}
          conversationId={entry.conversationId}
          deletable={false}
          onOpenLightbox={onOpenLightbox}
          className="max-w-[min(85%,600px)] min-w-0"
        />
      )}

      {hasText && (
        <CollapsibleTextBubble
          text={feishu.text}
          copyText={feishu.text}
        />
      )}
    </div>
  );
};
