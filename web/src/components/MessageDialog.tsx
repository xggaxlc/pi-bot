import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { MessageRenderer } from '../features/chat/MessageRenderer';
import type { BotConfig } from '../types';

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
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
      <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-2xl bg-white rounded-2xl border border-zinc-200 shadow-2xl z-50 animate-in zoom-in-95 duration-150 focus:outline-none">
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-zinc-100">
          <Dialog.Title className="min-w-0 text-sm font-semibold text-zinc-900 tracking-tight">
            {title}
          </Dialog.Title>
          <Dialog.Close asChild>
            <button
              type="button"
              className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors -mr-1"
              aria-label="关闭"
            >
              <X className="w-4 h-4" />
            </button>
          </Dialog.Close>
        </div>

        {/* Description 包住正文：既是滚动容器，也免掉 Radix 的「缺少 description」告警。 */}
        <Dialog.Description asChild>
          <div className="max-h-[80vh] overflow-y-auto px-5 py-4 select-text">
            <MessageRenderer content={content} allBots={allBots} onSelectBot={onSelectBot} />
          </div>
        </Dialog.Description>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
);
