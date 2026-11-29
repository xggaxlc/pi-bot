import { useState } from 'react';
import { BotConfig, BotGroup } from '../../types';
import { resolveBotGroupId } from './sidebarHelpers';

/** 管理侧栏折叠态与各确认/重命名/导出弹窗状态。 */
export function useSidebarDialogs(groups: BotGroup[], activeBot: BotConfig | undefined) {
  const [userToggledGroups, setUserToggledGroups] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [botToDelete, setBotToDelete] = useState<BotConfig | null>(null);
  const [botToExport, setBotToExport] = useState<BotConfig | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<BotGroup | null>(null);
  const [groupToRename, setGroupToRename] = useState<BotGroup | null>(null);

  const activeBotGroupId = resolveBotGroupId(activeBot, groups);

  const isGroupCollapsed = (groupId: string): boolean => {
    if (userToggledGroups[groupId] !== undefined) {
      return userToggledGroups[groupId];
    }
    // 默认折叠：只有当前激活 Bot 所在分组、或置顶分组才展开；未激活且未置顶的分组默认折叠
    const group = groups.find((g) => g.id === groupId);
    const isPinned = Boolean(group?.pinned);
    const isActiveBotGroup = activeBotGroupId === groupId;
    return !(isPinned || isActiveBotGroup);
  };

  const toggleGroup = (groupId: string) => {
    const current = isGroupCollapsed(groupId);
    setUserToggledGroups((prev) => ({ ...prev, [groupId]: !current }));
  };

  const expandGroup = (groupId: string) => {
    setUserToggledGroups((prev) => (prev[groupId] === false ? prev : { ...prev, [groupId]: false }));
  };

  const collapseKey = `${activeBotGroupId ?? ''}|${Object.entries(userToggledGroups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v ? 1 : 0}`)
    .join(',')}`;

  return {
    showHidden,
    setShowHidden,
    botToDelete,
    setBotToDelete,
    botToExport,
    setBotToExport,
    groupToDelete,
    setGroupToDelete,
    groupToRename,
    setGroupToRename,
    isGroupCollapsed,
    toggleGroup,
    expandGroup,
    collapseKey,
  };
}
