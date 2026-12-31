import { useCallback, useRef } from 'react';
import { api, renameGroup, reorderBots, reorderGroups } from '../lib/api';
import { avatarDiffers } from '../lib/avatar';
import { deleteBot } from '../lib/botData';
import { t } from '../lib/i18n';
import { clearBoardCollaborations, store } from '../store/state';
import type { BotAvatar, BotConfig, BotGroup, ReorderBotsRequest, ReorderGroupsRequest } from '../types';
import { reportActionError } from './actionNoticeStore';
import {
  setActiveBotId,
  setBots,
  setConversationId,
  setEntries,
  setGroups,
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
      clearBoardCollaborations();
      writeSchedules([]);
      writeApprovals([]);
    }
  }
  await context.loadBootstrap();
}

async function runOptimisticReorder<T>(params: {
  inFlightRef: { current: number };
  seqRef: { current: number };
  confirmedRef: { current: T[] | null };
  getCurrent: () => T[];
  apply: (next: T[]) => void;
  optimistic?: T[];
  request: () => Promise<T[] | undefined>;
  reload: () => Promise<void>;
  errorLabel: string;
}): Promise<void> {
  if (params.inFlightRef.current === 0) {
    params.confirmedRef.current = params.getCurrent();
  }
  params.inFlightRef.current += 1;
  const seq = ++params.seqRef.current;
  if (params.optimistic) {
    params.apply(params.optimistic);
  }
  try {
    const confirmed = await params.request();
    params.inFlightRef.current -= 1;
    if (seq !== params.seqRef.current) return;
    if (Array.isArray(confirmed)) {
      params.confirmedRef.current = confirmed;
      params.apply(confirmed);
    } else {
      await params.reload();
    }
  } catch (err: unknown) {
    params.inFlightRef.current -= 1;
    if (seq === params.seqRef.current) {
      if (params.confirmedRef.current) {
        params.apply(params.confirmedRef.current);
      }
      await params.reload().catch(() => {});
    }
    console.error(params.errorLabel, err);
    reportActionError(params.errorLabel, err);
  }
}

export function useBotActions(params: {
  loadBootstrap: () => Promise<void>;
  onCreatedFromTemplate: () => void;
}) {
  const { loadBootstrap, onCreatedFromTemplate } = params;
  const reorderBotsSeqRef = useRef(0);
  const reorderBotsInFlightRef = useRef(0);
  const confirmedBotsRef = useRef<BotConfig[] | null>(null);
  const reorderGroupsSeqRef = useRef(0);
  const reorderGroupsInFlightRef = useRef(0);
  const confirmedGroupsRef = useRef<BotGroup[] | null>(null);

  const handleCreateBot = useCallback(
    async (input: {
      name: string;
      avatar: BotAvatar;
      group?: string;
      soul?: string;
      template?: string;
      acpAgentId?: string;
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
    },
    [loadBootstrap, onCreatedFromTemplate],
  );

  const handleCreateGroup = useCallback(
    async (name: string) => {
      await api('/api/groups', {
        method: 'POST',
        body: { name },
      });
      await loadBootstrap();
    },
    [loadBootstrap],
  );

  const handleRenameGroup = useCallback(
    async (groupId: string, name: string) => {
      await renameGroup(groupId, name);
      await loadBootstrap();
    },
    [loadBootstrap],
  );

  const handleDeleteGroup = useCallback(
    async (groupId: string) => {
      try {
        await api(`/api/groups/${encodeURIComponent(groupId)}`, {
          method: 'DELETE',
        });
        await loadBootstrap();
      } catch (err: unknown) {
        console.error(`删除分组失败:`, err);
        reportActionError(t('app.action.deleteGroupFailed'), err);
      }
    },
    [loadBootstrap],
  );

  const handleToggleBotLocked = useCallback(async (botId: string, locked: boolean) => {
    try {
      const updated = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: { locked },
      });
      setBots((prev) => prev.map((bot) => (bot.id === botId ? { ...bot, locked: updated.locked } : bot)));
    } catch (err: unknown) {
      console.error('切换智能体锁定失败:', err);
      reportActionError(t('app.action.toggleLockFailed'), err);
    }
  }, []);

  const handleMoveBot = useCallback(
    async (botId: string, targetGroupId: string | null) => {
      try {
        await api(`/api/bots/${encodeURIComponent(botId)}`, {
          method: 'PATCH',
          body: { group: targetGroupId },
        });
        await loadBootstrap();
      } catch (err: unknown) {
        console.error(`移动失败:`, err);
        reportActionError(t('app.action.moveBotFailed'), err);
      }
    },
    [loadBootstrap],
  );

  const handleToggleBotPin = useCallback(
    async (botId: string, pinned: boolean) => {
      try {
        await api(`/api/bots/${encodeURIComponent(botId)}`, {
          method: 'PATCH',
          body: { pinned },
        });
        await loadBootstrap();
      } catch (err: unknown) {
        console.error('切换 Bot 置顶失败:', err);
        reportActionError(t('app.action.toggleBotPinFailed'), err);
      }
    },
    [loadBootstrap],
  );

  const handleToggleGroupPin = useCallback(
    async (groupId: string, pinned: boolean) => {
      try {
        await api(`/api/groups/${encodeURIComponent(groupId)}`, {
          method: 'PATCH',
          body: { pinned },
        });
        await loadBootstrap();
      } catch (err: unknown) {
        console.error('切换分组置顶失败:', err);
        reportActionError(t('app.action.toggleGroupPinFailed'), err);
      }
    },
    [loadBootstrap],
  );

  const handleCloneBot = useCallback(
    async (botId: string, name: string) => {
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
        reportActionError(t('app.action.cloneBotFailed'), err);
      }
    },
    [loadBootstrap],
  );

  // 删除 Bot（R-17 段 3 / D209：`purgeConversations` 来自删除弹窗的勾选，默认不勾）
  const handleDeleteBot = useCallback(
    async (botId: string, options?: { purgeConversations?: boolean }) => {
      try {
        const { bots: currentBots, activeBotId: currentActiveBotId } = store.get().session;
        await executeDeleteBot(botId, options, {
          bots: currentBots,
          activeBotId: currentActiveBotId,
          loadBootstrap,
        });
      } catch (err: unknown) {
        console.error(`删除失败:`, err);
        throw err;
      }
    },
    [loadBootstrap],
  );

  const handleUpdateBot = useCallback(async (botId: string, patch: Partial<BotConfig>) => {
    try {
      const updated = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: patch,
      });
      setBots((prev) =>
        prev.map((b) =>
          b.id === botId
            ? {
                ...b,
                ...updated,
                security: updated.security,
                sortOrder: updated.sortOrder,
                pinnedOrder: updated.pinnedOrder,
              }
            : b,
        ),
      );
    } catch (err: unknown) {
      console.error(`更新设置失败:`, err);
      reportActionError(t('app.action.updateBotFailed'), err);
    }
  }, []);

  const handleReorderBots = useCallback(
    async (input: ReorderBotsRequest, optimisticBots?: BotConfig[]) => {
      await runOptimisticReorder({
        inFlightRef: reorderBotsInFlightRef,
        seqRef: reorderBotsSeqRef,
        confirmedRef: confirmedBotsRef,
        getCurrent: () => store.get().session.bots,
        apply: setBots,
        optimistic: optimisticBots,
        request: async () => {
          const res = await reorderBots(input);
          return res?.bots;
        },
        reload: loadBootstrap,
        errorLabel: t('app.action.reorderBotsFailed'),
      });
    },
    [loadBootstrap],
  );

  const handleReorderGroups = useCallback(
    async (input: ReorderGroupsRequest, optimisticGroups?: BotGroup[]) => {
      await runOptimisticReorder({
        inFlightRef: reorderGroupsInFlightRef,
        seqRef: reorderGroupsSeqRef,
        confirmedRef: confirmedGroupsRef,
        getCurrent: () => store.get().session.groups,
        apply: setGroups,
        optimistic: optimisticGroups,
        request: async () => {
          const res = await reorderGroups(input);
          return res?.groups;
        },
        reload: loadBootstrap,
        errorLabel: t('app.action.reorderGroupsFailed'),
      });
    },
    [loadBootstrap],
  );

  return {
    handleCreateBot,
    handleCreateGroup,
    handleRenameGroup,
    handleDeleteGroup,
    handleMoveBot,
    handleToggleBotPin,
    handleToggleBotLocked,
    handleToggleGroupPin,
    handleCloneBot,
    handleDeleteBot,
    handleUpdateBot,
    handleReorderBots,
    handleReorderGroups,
  };
}
