import React, { createContext, useContext, useMemo } from 'react';
import type { ChatAreaProps } from './chatAreaTypes';

/**
 * 聊天区稳定动作回调集合。
 * 由 `ChatArea` 在外层注入，供深层子组件（视口、输入坞、弹窗宿主）直接按需消费，
 * 避免沿多层组件树逐个透传 20+ 个回调 props。
 */
export interface ChatActions {
  onSendMessage?: ChatAreaProps['onSendMessage'];
  onResetThread?: ChatAreaProps['onResetThread'];
  onAbortThread?: ChatAreaProps['onAbortThread'];
  onSelectBot?: ChatAreaProps['onSelectBot'];
  onUpdateBot?: ChatAreaProps['onUpdateBot'];
  onSaveSchedule?: ChatAreaProps['onSaveSchedule'];
  onToggleScheduleEnabled?: ChatAreaProps['onToggleScheduleEnabled'];
  onRunScheduleNow?: ChatAreaProps['onRunScheduleNow'];
  onCancelScheduleRun?: ChatAreaProps['onCancelScheduleRun'];
  onDeleteSchedule?: ChatAreaProps['onDeleteSchedule'];
  onSteerQueue?: ChatAreaProps['onSteerQueue'];
  onInterruptQueue?: ChatAreaProps['onInterruptQueue'];
  onCancelQueue?: ChatAreaProps['onCancelQueue'];
  onBeginEditQueue?: ChatAreaProps['onBeginEditQueue'];
  onClearQueueEditDraft?: ChatAreaProps['onClearQueueEditDraft'];
  onReinsertQueue?: ChatAreaProps['onReinsertQueue'];
  onEditQueue?: ChatAreaProps['onEditQueue'];
  onDecideApproval?: ChatAreaProps['onDecideApproval'];
  onUpdateTodos?: ChatAreaProps['onUpdateTodos'];
  onCancelFollowUp?: ChatAreaProps['onCancelFollowUp'];
  onOpenProviders?: ChatAreaProps['onOpenProviders'];
  onOpenSettings?: ChatAreaProps['onOpenSettings'];
  onOpenCommandPalette?: ChatAreaProps['onOpenCommandPalette'];
  onOpenMobileMenu?: ChatAreaProps['onOpenMobileMenu'];
  onRetryTranscript?: ChatAreaProps['onRetryTranscript'];
}

const EMPTY_CHAT_ACTIONS: ChatActions = Object.freeze({});

const ChatActionsContext = createContext<ChatActions>(EMPTY_CHAT_ACTIONS);

export interface ChatActionsProviderProps {
  actions: ChatActions;
  children: React.ReactNode;
}

/**
 * 以字段级依赖 memoize `ChatActions`，确保父组件即使每次传入新包装对象，
 * 只要回调引用未变，context value 引用就保持稳定。
 */
export const ChatActionsProvider: React.FC<ChatActionsProviderProps> = ({ actions, children }) => {
  const {
    onSendMessage,
    onResetThread,
    onAbortThread,
    onSelectBot,
    onUpdateBot,
    onSaveSchedule,
    onToggleScheduleEnabled,
    onRunScheduleNow,
    onCancelScheduleRun,
    onDeleteSchedule,
    onSteerQueue,
    onInterruptQueue,
    onCancelQueue,
    onBeginEditQueue,
    onClearQueueEditDraft,
    onReinsertQueue,
    onEditQueue,
    onDecideApproval,
    onUpdateTodos,
    onCancelFollowUp,
    onOpenProviders,
    onOpenSettings,
    onOpenCommandPalette,
    onOpenMobileMenu,
    onRetryTranscript,
  } = actions;

  const value = useMemo<ChatActions>(
    () => ({
      onSendMessage,
      onResetThread,
      onAbortThread,
      onSelectBot,
      onUpdateBot,
      onSaveSchedule,
      onToggleScheduleEnabled,
      onRunScheduleNow,
      onCancelScheduleRun,
      onDeleteSchedule,
      onSteerQueue,
      onInterruptQueue,
      onCancelQueue,
      onBeginEditQueue,
      onClearQueueEditDraft,
      onReinsertQueue,
      onEditQueue,
      onDecideApproval,
      onUpdateTodos,
      onCancelFollowUp,
      onOpenProviders,
      onOpenSettings,
      onOpenCommandPalette,
      onOpenMobileMenu,
      onRetryTranscript,
    }),
    [
      onSendMessage,
      onResetThread,
      onAbortThread,
      onSelectBot,
      onUpdateBot,
      onSaveSchedule,
      onToggleScheduleEnabled,
      onRunScheduleNow,
      onCancelScheduleRun,
      onDeleteSchedule,
      onSteerQueue,
      onInterruptQueue,
      onCancelQueue,
      onBeginEditQueue,
      onClearQueueEditDraft,
      onReinsertQueue,
      onEditQueue,
      onDecideApproval,
      onUpdateTodos,
      onCancelFollowUp,
      onOpenProviders,
      onOpenSettings,
      onOpenCommandPalette,
      onOpenMobileMenu,
      onRetryTranscript,
    ],
  );

  return <ChatActionsContext.Provider value={value}>{children}</ChatActionsContext.Provider>;
};

/**
 * 读取 `ChatActionsContext`；在没有 Provider 的单测 / SSR 场景下安全回退到空对象（或可选直传 props）。
 */
export function useChatActions(overrides?: Partial<ChatActions>): ChatActions {
  const ctx = useContext(ChatActionsContext);
  if (!overrides) return ctx;
  return {
    ...ctx,
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
  };
}
