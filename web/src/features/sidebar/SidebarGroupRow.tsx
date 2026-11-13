import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronDown, MoreVertical, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { BotGroup } from '../../types';
import { formatUnreadCount } from './sidebarHelpers';

interface SidebarGroupRowProps {
  group: BotGroup;
  botCount: number;
  groupUnread: number;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  onTogglePin: () => void;
  onRename?: () => void;
  onDelete?: () => void;
  children: React.ReactNode;
}

/** 渲染单个分组标题栏、未读汇总徽标、分组操作菜单及展开内容。 */
export const SidebarGroupRow: React.FC<SidebarGroupRowProps> = ({
  group,
  botCount,
  groupUnread,
  isCollapsed,
  onToggleCollapse,
  onTogglePin,
  onRename,
  onDelete,
  children,
}) => {
  const groupUnreadLabel = `${group.name} 分组内 ${formatUnreadCount(groupUnread)} 条未读`;

  return (
    <div className="space-y-1">
      <div className="w-full flex items-center justify-between px-2.5 py-1 text-xs font-semibold text-zinc-500 hover:text-zinc-800 transition-colors group">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer"
        >
          {group.pinned && <Pin className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />}
          <span className="truncate">{group.name}</span>
          {groupUnread > 0 && (
            // 与 Bot 行徽标同款（rose 底白字圆角），字号/高度适配标题行；aria-label + title 兜底读屏与长按提示。
            <span
              role="status"
              aria-label={groupUnreadLabel}
              title={groupUnreadLabel}
              className="min-w-[14px] h-[15px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[15px] text-center tabular-nums shrink-0"
            >
              {formatUnreadCount(groupUnread)}
            </span>
          )}
          <span className="text-[10px] text-zinc-400 font-normal">{botCount}</span>
        </button>

        <div className="flex items-center gap-0.5">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                aria-label="分组操作"
                title="分组操作"
                type="button"
                className="w-5 h-5 rounded-md flex items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-zinc-200/80 text-zinc-400 hover:text-zinc-700 transition-all cursor-pointer"
              >
                <MoreVertical className="w-3 h-3" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                className="w-36 bg-white rounded-xl shadow-xl border border-zinc-200 p-1 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
              >
                <DropdownMenu.Item
                  onClick={onTogglePin}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
                >
                  {group.pinned ? (
                    <>
                      <PinOff className="w-3.5 h-3.5 text-amber-500" />
                      <span>取消置顶</span>
                    </>
                  ) : (
                    <>
                      <Pin className="w-3.5 h-3.5 text-zinc-400" />
                      <span>置顶分组</span>
                    </>
                  )}
                </DropdownMenu.Item>

                {onRename && (
                  <DropdownMenu.Item
                    onClick={onRename}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-zinc-50 text-zinc-700 outline-none"
                  >
                    <Pencil className="w-3.5 h-3.5 text-zinc-400" />
                    <span>重命名分组</span>
                  </DropdownMenu.Item>
                )}

                {onDelete && (
                  <DropdownMenu.Item
                    onClick={onDelete}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-red-50 text-red-600 outline-none"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>删除分组</span>
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          <button
            type="button"
            onClick={onToggleCollapse}
            className="p-0.5 text-zinc-400 hover:text-zinc-600 cursor-pointer"
          >
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isCollapsed ? '-rotate-90' : ''}`} />
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className="space-y-0.5">
          {botCount === 0 ? (
            <div className="px-3 py-2 text-[11px] text-zinc-400 italic">
              暂无智能体（可通过右上角菜单移入）
            </div>
          ) : (
            children
          )}
        </div>
      )}
    </div>
  );
};
