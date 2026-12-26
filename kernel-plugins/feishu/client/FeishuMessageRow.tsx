import React from 'react';
import {
  AttachmentList,
  CollapsibleTextBubble,
  EntryTimestamp,
} from 'pi-bot/client';
import type { FeishuMessagePluginData } from '../shared/types.js';
import { useFeishuI18n } from './i18n';

export interface FeishuAttachmentLike {
  name: string;
  kind: 'image' | 'video' | 'text' | 'file';
  url: string;
  size?: number;
  mime?: string;
}

export interface FeishuMessageEntryLike {
  id: string;
  conversationId?: string;
  attachments?: FeishuAttachmentLike[];
  pluginData?: Record<string, unknown>;
  feishu?: FeishuMessagePluginData;
}

export interface FeishuMessageRowProps {
  entry: FeishuMessageEntryLike;
  displayTs: number;
  onOpenLightbox?: (options: { entryId?: string; images?: FeishuAttachmentLike[]; index: number }) => void;
}

export function parseFeishuMessagePluginData(raw: unknown): FeishuMessagePluginData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text !== 'string') return null;
  const sender = typeof obj.sender === 'string' ? obj.sender : '';
  const role = obj.role === 'owner' || obj.role === 'member' ? obj.role : undefined;
  return {
    sender,
    ...(role ? { role } : {}),
    text: obj.text,
  };
}

/** 飞书群消息行：复用用户气泡的右侧纯文本折叠与复制样式，抬头标明来源与成员身份。 */
export const FeishuMessageRow: React.FC<FeishuMessageRowProps> = ({
  entry,
  displayTs,
  onOpenLightbox,
}) => {
  const { t } = useFeishuI18n();
  const feishu = parseFeishuMessagePluginData(entry.pluginData) ?? parseFeishuMessagePluginData(entry.feishu);
  if (!feishu) return null;

  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const hasText = Boolean(feishu.text.trim());
  if (!hasText && !hasAttachments) return null;

  const senderName = feishu.sender.trim();
  const isMember = feishu.role === 'member';

  return (
    <div data-feishu-message="" className="pibot-feishu-msg">
      <div data-feishu-header="" className="pibot-feishu-msg-header">
        <span className="pibot-feishu-msg-label">{t('chat.row.feishuLabel')}</span>
        {senderName && (
          <>
            <span className="pibot-feishu-msg-sep" aria-hidden="true">·</span>
            <span title={senderName} className="pibot-feishu-msg-sender">
              {senderName}
            </span>
          </>
        )}
        {isMember && (
          <span data-feishu-role="member" className="pibot-feishu-msg-badge">
            {t('chat.row.feishuMemberBadge')}
          </span>
        )}
        {displayTs > 0 && (
          <>
            <span className="pibot-feishu-msg-sep" aria-hidden="true">·</span>
            <span className="pibot-feishu-msg-ts">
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
          className="pibot-feishu-msg-attachments"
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
