import React from 'react';
import type { BotConfig, ThreadAttachment, ThreadEntry } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { MessageRenderer } from '../MessageRenderer';
import { AttachmentList } from '../AttachmentList';
import { MessageCopyButton } from '../MessageCopyButton';
import { AlertCircle } from 'lucide-react';
import { formatEntryTimestamp } from './rowModel';

export interface MessageBubbleRowProps {
  entry: ThreadEntry;
  displayTs: number;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  onSelectBot: (botId: string) => void;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
}

/** 常规用户 / Bot 气泡行（含附件、思考、模型报错与复制按钮）。 */
export const MessageBubbleRow: React.FC<MessageBubbleRowProps> = ({
  entry,
  displayTs,
  activeBot,
  allBots,
  showThinking,
  onSelectBot,
  onOpenLightbox,
}) => {
  const isUser = entry.role === 'user';
  const isAssistantError = !isUser && Boolean(entry.error);
  const displayText = entry.text;
  // 只推理、正文为空（或只有 toolCall）的 assistant 条目也要出气泡：否则思考卡片没处渲染，
  // 这正是结构化 thinking 在 UI 里完全消失的原因。showThinking=false 时不为此破例。
  const hasThinking = !isUser && showThinking && Boolean(entry.thinking);

  return (
    <div className={`group flex items-start gap-3 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}>
      <div className="mt-1 select-none">
        {isUser ? (
          <div className="w-8 h-8 rounded-full bg-zinc-900 text-white flex items-center justify-center font-bold text-xs shadow-2xs">
            U
          </div>
        ) : (
          <BotAvatarIcon
            avatar={activeBot?.avatar}
            name={activeBot?.name || 'Bot'}
            size="md"
          />
        )}
      </div>

      <div
        className={`flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-1 ${
          isUser ? 'items-end' : 'items-start'
        }`}
      >
        <div
          className={`flex items-center gap-1.5 text-[11px] text-zinc-400 select-none ${
            isUser ? 'justify-end pr-1' : 'justify-start pl-1'
          }`}
        >
          <span className="font-semibold text-zinc-700">
            {isUser ? '你' : activeBot?.name || '智能体'}
          </span>
          <span className="text-[10px]">·</span>
          <span className="tabular-nums">
            {displayTs > 0 ? formatEntryTimestamp(displayTs) : '刚刚'}
          </span>
        </div>

        {entry.attachments && entry.attachments.length > 0 && (
          <AttachmentList
            attachments={entry.attachments}
            align={isUser ? 'end' : 'start'}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
            onOpenLightbox={onOpenLightbox}
            className="mb-1.5"
          />
        )}

        {isAssistantError ? (
          <div className="flex flex-col items-start w-full">
            <div className="min-w-0 max-w-full p-3.5 rounded-2xl bg-rose-50/90 border border-rose-200/80 text-rose-950 rounded-tl-xs shadow-2xs space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-rose-800">
                <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                <span>模型调用失败</span>
              </div>
              <div className="text-xs text-rose-700/90 font-mono whitespace-pre-wrap break-words bg-rose-100/50 p-2.5 rounded-xl border border-rose-200/50">
                {entry.error || entry.text || '模型响应异常，未返回有效输出'}
              </div>
            </div>
            <div className="flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity justify-start">
              <MessageCopyButton text={entry.error || entry.text} isBot={true} />
            </div>
          </div>
        ) : (displayText || hasThinking) ? (
          <div className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
            <div
              className={`min-w-0 max-w-full p-4 rounded-2xl ${
                isUser
                  ? 'bg-zinc-900 text-white rounded-tr-xs shadow-2xs whitespace-pre-wrap text-sm leading-relaxed break-words font-sans select-text selection:bg-blue-600/50 selection:text-white'
                  : 'bg-[#f4f4f6] text-zinc-900 rounded-tl-xs shadow-2xs'
              }`}
            >
              {isUser ? (
                displayText
              ) : (
                <MessageRenderer
                  content={entry.text}
                  thinking={entry.thinking}
                  allBots={allBots}
                  onSelectBot={onSelectBot}
                  showThinking={showThinking}
                />
              )}
            </div>

            {displayText && (
              <div
                className={`flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity ${
                  isUser ? 'justify-end' : 'justify-start'
                }`}
              >
                <MessageCopyButton text={displayText} isBot={!isUser} />
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};
