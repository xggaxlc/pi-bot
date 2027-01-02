import { useCallback, useState } from 'react';
import { getBotThreadId } from '../lib/api';
import { DIALOG_HOST_EXIT_MS, usePresence, usePresenceValue } from '../lib/usePresence';
import type { BotConfig } from '../types';
import { setSettingsTab } from './appStore';

/**
 * 集中管理 `App` 的弹窗开关、退场 presence、模板建 Bot 参数、记忆弹窗目标与命令面板序列号。
 */
export function useAppModals(params: {
  activeBotId: string | null;
  activeConversationId: string;
  conversationId: string | null;
}) {
  const { activeBotId, activeConversationId, conversationId } = params;

  const [editingBotState, setEditingBot] = useState<BotConfig | null>(null);
  const editingBotPresence = usePresenceValue(editingBotState, DIALOG_HOST_EXIT_MS);
  const [memoryModalTargetState, setMemoryModalTarget] = useState<{ bot: BotConfig; conversationId: string } | null>(null);
  const memoryModalPresence = usePresenceValue(memoryModalTargetState, DIALOG_HOST_EXIT_MS);
  const [memoryRefreshSeq, setMemoryRefreshSeq] = useState(0);
  const [createBotRequested, setCreateBotOpen] = useState(false);
  const createBotPresence = usePresence(createBotRequested, DIALOG_HOST_EXIT_MS);
  const [createBotTemplateId, setCreateBotTemplateId] = useState<string | null>(null);
  const [createGroupRequested, setCreateGroupOpen] = useState(false);
  const createGroupPresence = usePresence(createGroupRequested, DIALOG_HOST_EXIT_MS);
  const [cloningBotState, setCloningBot] = useState<BotConfig | null>(null);
  const cloningBotPresence = usePresenceValue(cloningBotState, DIALOG_HOST_EXIT_MS);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [newTopicSeq, setNewTopicSeq] = useState(0);
  const [stopAllSeq, setStopAllSeq] = useState(0);

  const handleCreatedFromTemplate = useCallback(() => setCreateBotTemplateId(null), []);
  const handleOpenCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
  const handleCreateBotOpen = useCallback(() => setCreateBotOpen(true), []);
  const handleCreateGroupOpen = useCallback(() => setCreateGroupOpen(true), []);
  const handleEditBot = useCallback((bot: BotConfig) => setEditingBot(bot), []);
  const handleCloneBot = useCallback((bot: BotConfig) => setCloningBot(bot), []);

  const handleOpenBotMemory = useCallback(
    async (bot: BotConfig) => {
      const currentCid = bot.id === activeBotId ? activeConversationId || conversationId : '';
      const resolvedCid = currentCid || (await getBotThreadId(bot.id)).conversationId;
      setMemoryModalTarget({ bot, conversationId: resolvedCid });
    },
    [activeBotId, activeConversationId, conversationId],
  );

  const handleUseTemplate = useCallback((template: { id: string }) => {
    setSettingsTab(null);
    setCreateBotTemplateId(template.id);
    setCreateBotOpen(true);
  }, []);

  const handleCloseEditBot = useCallback((open: boolean) => {
    if (!open) setEditingBot(null);
  }, []);

  const handleCloseMemoryModal = useCallback((open: boolean) => {
    if (!open) setMemoryModalTarget(null);
  }, []);

  const handleMemoryChanged = useCallback(() => {
    setMemoryRefreshSeq((n) => n + 1);
  }, []);

  const handleCreateBotOpenChange = useCallback((next: boolean) => {
    setCreateBotOpen(next);
    if (!next) setCreateBotTemplateId(null);
  }, []);

  const handleCloseCloneBot = useCallback((open: boolean) => {
    if (!open) setCloningBot(null);
  }, []);

  return {
    editingBot: editingBotPresence.value,
    editingBotVisible: editingBotPresence.visible,
    memoryModalTarget: memoryModalPresence.value,
    memoryModalVisible: memoryModalPresence.visible,
    memoryRefreshSeq,
    createBotOpen: createBotPresence.present,
    createBotVisible: createBotPresence.visible,
    createBotTemplateId,
    createGroupOpen: createGroupPresence.present,
    createGroupVisible: createGroupPresence.visible,
    cloningBot: cloningBotPresence.value,
    cloningBotVisible: cloningBotPresence.visible,
    commandPaletteOpen,
    setCommandPaletteOpen,
    newTopicSeq,
    setNewTopicSeq,
    stopAllSeq,
    setStopAllSeq,
    setCreateBotOpen,
    setCreateGroupOpen,
    handleCreatedFromTemplate,
    handleOpenCommandPalette,
    handleCreateBotOpen,
    handleCreateGroupOpen,
    handleEditBot,
    handleCloneBot,
    handleOpenBotMemory,
    handleUseTemplate,
    handleCloseEditBot,
    handleCloseMemoryModal,
    handleMemoryChanged,
    handleCreateBotOpenChange,
    handleCloseCloneBot,
  };
}
