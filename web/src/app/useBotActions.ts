import { api, renameGroup } from '../lib/api';
import { avatarDiffers } from '../lib/avatar';
import { deleteBot } from '../lib/botData';
import type { BotAvatar, BotConfig } from '../types';
import {
  setActiveBotId,
  setBots,
  setConversationId,
  setEntries,
  setLiveState,
  setTranscriptTruncated,
  writeApprovals,
  writeSchedules,
  writeTasks,
  writeTasksError,
} from './appStore';

// 删除 Bot（R-17 段 3 / D209：`purgeConversations` 来自删除弹窗的勾选，默认不勾）
export async function executeDeleteBot(
  botId: string,
  options: { purgeConversations?: boolean } | undefined,
  context: {
    bots: BotConfig[];
    activeBotId: string | null;
    loadBootstrap: () => Promise<void>;
  },
): Promise<void> {
  await deleteBot(botId, options?.purgeConversations === true);
  const remaining = context.bots.filter((b) => b.id !== botId);
  setBots(remaining);
  writeSchedules((prev) => prev.filter((s) => s.botId !== botId));
  if (context.activeBotId === botId) {
    if (remaining.length > 0) {
      setActiveBotId(remaining[0].id);
    } else {
      setActiveBotId(null);
      setConversationId(null);
      setEntries([]);
      setTranscriptTruncated(false);
      setLiveState(null);
      writeTasks([]);
      writeTasksError(null);
      writeSchedules([]);
      writeApprovals([]);
    }
  }
  await context.loadBootstrap();
}

export function useBotActions(params: {
  bots: BotConfig[];
  activeBotId: string | null;
  loadBootstrap: () => Promise<void>;
  onCreatedFromTemplate: () => void;
}) {
  const { bots, activeBotId, loadBootstrap, onCreatedFromTemplate } = params;

  const handleCreateBot = async (input: {
    name: string;
    avatar: BotAvatar;
    group?: string;
    soul?: string;
    template?: string;
  }) => {
    const newBot = await api<BotConfig>('/api/bots', {
      method: 'POST',
      body: input,
    });
    if (input.template && avatarDiffers(input.avatar, newBot.avatar)) {
      await api(`/api/bots/${newBot.id}`, { method: 'PATCH', body: { avatar: input.avatar } });
    }
    await loadBootstrap();
    setActiveBotId(newBot.id);
    onCreatedFromTemplate();
  };

  const handleCreateGroup = async (name: string) => {
    await api('/api/groups', {
      method: 'POST',
      body: { name },
    });
    await loadBootstrap();
  };

  const handleRenameGroup = async (groupId: string, name: string) => {
    await renameGroup(groupId, name);
    await loadBootstrap();
  };

  const handleDeleteGroup = async (groupId: string) => {
    try {
      await api(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: 'DELETE',
      });
      await loadBootstrap();
    } catch (err: unknown) {
      console.error(`删除分组失败:`, err);
    }
  };

  const handleMoveBot = async (botId: string, targetGroupId: string | null) => {
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: { group: targetGroupId },
      });
      await loadBootstrap();
    } catch (err: unknown) {
      console.error(`移动失败:`, err);
    }
  };

  const handleToggleBotPin = async (botId: string, pinned: boolean) => {
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: { pinned },
      });
      await loadBootstrap();
    } catch (err: unknown) {
      console.error('切换 Bot 置顶失败:', err);
    }
  };

  const handleToggleGroupPin = async (groupId: string, pinned: boolean) => {
    try {
      await api(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        body: { pinned },
      });
      await loadBootstrap();
    } catch (err: unknown) {
      console.error('切换分组置顶失败:', err);
    }
  };

  const handleCloneBot = async (botId: string, name: string) => {
    try {
      const cloned = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}/clone`, {
        method: 'POST',
        body: { name },
      });
      await loadBootstrap();
      if (cloned?.id) {
        setActiveBotId(cloned.id);
      }
    } catch (err: unknown) {
      console.error(`克隆失败:`, err);
    }
  };

  // 删除 Bot（R-17 段 3 / D209：`purgeConversations` 来自删除弹窗的勾选，默认不勾）
  const handleDeleteBot = async (botId: string, options?: { purgeConversations?: boolean }) => {
    try {
      await executeDeleteBot(botId, options, { bots, activeBotId, loadBootstrap });
    } catch (err: unknown) {
      console.error(`删除失败:`, err);
      throw err;
    }
  };

  const handleUpdateBot = async (botId: string, patch: Partial<BotConfig>) => {
    try {
      const updated = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: patch,
      });
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...updated } : b)));
    } catch (err: unknown) {
      console.error(`更新设置失败:`, err);
    }
  };

  return {
    handleCreateBot,
    handleCreateGroup,
    handleRenameGroup,
    handleDeleteGroup,
    handleMoveBot,
    handleToggleBotPin,
    handleToggleGroupPin,
    handleCloneBot,
    handleDeleteBot,
    handleUpdateBot,
  };
}
