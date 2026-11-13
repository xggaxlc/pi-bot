import React from 'react';
import type { BotConfig } from '../../types';
import { DialogShell } from '../../ui/DialogShell';
import { MessageRenderer } from '../chat/MessageRenderer';

interface MessageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 形如「收到 PM 的消息」「已发消息给 Dev」。 */
  title: React.ReactNode;
  /** 原始 markdown 文本。 */
  content: string;
  allBots: BotConfig[];
  /** 透传给 MessageRenderer：正文里的 @提及 可以点开对应 Bot。 */
  onSelectBot?: (botId: string) => void;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/**
 * Bot 间消息的全文弹窗。折叠行只是一条摘要（任务书可能有整屏），点开后在这里按 markdown 渲染，
 * 代码块、列表、表格都正常显示；`Esc` / 遮罩关闭由 Radix 负责。
 */
export const MessageDialog: React.FC<MessageDialogProps> = ({
  open,
  onOpenChange,
  title,
  content,
  allBots,
  onSelectBot,
}) => (
  <DialogShell
    open={open}
    onOpenChange={onOpenChange}
    title={title}
    maxWidthClassName="max-w-2xl"
    contentClassName={MOBILE_SHEET_CLASS}
  >
    <div className="select-text pb-safe">
      <MessageRenderer content={content} allBots={allBots} onSelectBot={onSelectBot} />
    </div>
  </DialogShell>
);
