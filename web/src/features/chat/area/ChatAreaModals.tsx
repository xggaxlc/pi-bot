import React from 'react';
import type { BotConfig } from '../../../types';
import { ChatPreviewModals, type ChatLightboxModalState, type ChatPreviewModalsState } from './ChatPreviewModals';
import { ChatScheduleModals, type ChatScheduleModalsState } from './ChatScheduleModals';
import { ChatSessionModals, type ChatSessionModalsState } from './ChatSessionModals';

export type { ChatLightboxModalState, ChatPreviewModalsState, ChatScheduleModalsState, ChatSessionModalsState };

export interface ChatAreaModalsDisplay {
  showTools: boolean;
  showThinking: boolean;
  defaultTimezone?: string;
}

export interface ChatAreaModalsProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  botById: (id?: string) => BotConfig | undefined;
  conversationId: string | null;
  display: ChatAreaModalsDisplay;
  schedule: ChatScheduleModalsState;
  preview: ChatPreviewModalsState;
  session: ChatSessionModalsState;
  lightbox: ChatLightboxModalState;
  onSelectBot?: (botId: string) => void;
}

/**
 * `ChatArea` 挂载的弹窗宿主：拆分为预览/历史、定时任务、会话生命周期三个内聚子宿主，
 * 除 `ConfirmDialog` 外均按条件懒加载，不进首屏包。
 */
export const ChatAreaModals: React.FC<ChatAreaModalsProps> = ({
  activeBot,
  allBots,
  botById,
  conversationId,
  display,
  schedule,
  preview,
  session,
  lightbox,
  onSelectBot,
}) => (
  <>
    <ChatPreviewModals
      activeBot={activeBot}
      allBots={allBots}
      botById={botById}
      conversationId={conversationId}
      showTools={display.showTools}
      showThinking={display.showThinking}
      onSelectBot={onSelectBot}
      preview={preview}
      lightbox={lightbox}
    />
    <ChatScheduleModals
      activeBot={activeBot}
      allBots={allBots}
      botById={botById}
      showThinking={display.showThinking}
      defaultTimezone={display.defaultTimezone}
      onSelectBot={onSelectBot}
      schedule={schedule}
    />
    <ChatSessionModals activeBot={activeBot} botById={botById} session={session} />
  </>
);
