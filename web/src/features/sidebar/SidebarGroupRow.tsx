import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronDown, MoreVertical, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { cn } from '../../lib/utils';
import { BotGroup } from '../../types';
import { formatUnreadCount } from './sidebarHelpers';

interface SidebarGroupRowProps {
  group: BotGroup;
  botCount: number;
  groupUnread: number;
  isCollapsed: boolean;
  canDrag?: boolean;
  isDragging?: boolean;
  isDropTarget?: boolean;
  dropHint?: string | null;
  onHeaderPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  onHeaderKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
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
  canDrag = false,
  isDragging = false,
  isDropTarget = false,
  dropHint,
  onHeaderPointerDown,
  onHeaderKeyDown,
  onToggleCollapse,
  onTogglePin,
  onRename,
  onDelete,
  children,
}) => {
  const groupUnreadLabel = `${group.name} 分组内 ${formatUnreadCount(groupUnread)} 条未读`;

  return (
    <div
      data-drop-group-id={group.id}
      data-drop-group-pinned={group.pinned ? 'true' : 'false'}
      className={cn(
        'space-y-1 rounded-[var(--radius-md)] transition-colors',
        isDropTarget && !isCollapsed && 'bg-[color-mix(in_srgb,var(--accent-brand-soft)_25%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]',
        isDragging && 'opacity-45',
      )}
    >
      <div
        data-group-header={group.id}
        onPointerDown={canDrag ? onHeaderPointerDown : undefined}
        className={cn(
          'w-full flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors group rounded-[var(--radius-md)]',
          isDropTarget && isCollapsed && 'bg-[color-mix(in_srgb,var(--accent-brand-soft)_50%,transparent)] text-[var(--accent-brand)] ring-1 ring-[var(--accent-brand)]',
        )}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          onKeyDown={canDrag ? onHeaderKeyDown : undefined}
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer rounded-[var(--radius-xs)] outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)]"
        >
          {group.pinned && <Pin className="w-3 h-3 text-amber-500 fill-amber-500 shrink-0" />}
          <span className="truncate tracking-wide">{group.name}</span>
          {groupUnread > 0 && (
            <span
              role="status"
              aria-label={groupUnreadLabel}
              title={groupUnreadLabel}
              className="min-w-[15px] h-[15px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[15px] text-center tabular-nums shrink-0"
            >
              {formatUnreadCount(groupUnread)}
            </span>
          )}
          <span className="text-[10px] text-[var(--text-muted)] font-normal tabular-nums">{botCount}</span>
          {isDropTarget && isCollapsed && (
            <span className="ml-auto pr-1 text-[10px] font-medium text-[var(--accent-brand)] shrink-0">
              放入末尾
            </span>
          )}
        </button>

        <div className="flex items-center gap-0.5">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                aria-label="分组操作"
                title="分组操作"
                type="button"
                data-no-drag="true"
                className="w-5 h-5 rounded-[var(--radius-xs)] flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-all cursor-pointer"
              >
                <MoreVertical className="w-3 h-3" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                className="w-36 bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-md)] shadow-lg border border-[var(--border-subtle)] p-1 z-50 text-xs animate-in fade-in outline-none select-none"
              >
                <DropdownMenu.Item
                  onClick={onTogglePin}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                >
                  {group.pinned ? (
                    <>
                      <PinOff className="w-3.5 h-3.5 text-amber-500" />
                      <span>取消置顶</span>
                    </>
                  ) : (
                    <>
                      <Pin className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>置顶分组</span>
                    </>
                  )}
                </DropdownMenu.Item>

                {onRename && (
                  <DropdownMenu.Item
                    onClick={onRename}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                  >
                    <Pencil className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>重命名分组</span>
                  </DropdownMenu.Item>
                )}

                {onDelete && (
                  <DropdownMenu.Item
                    onClick={onDelete}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 outline-none"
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
            data-no-drag="true"
            onClick={onToggleCollapse}
            aria-label={isCollapsed ? `展开 ${group.name}` : `折叠 ${group.name}`}
            className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <ChevronDown className={cn('w-3.5 h-3.5 transition-transform', isCollapsed && '-rotate-90')} />
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className="space-y-0.5">
          {botCount === 0 ? (
            <div
              className={cn(
                'px-3 py-2 text-[11px] rounded-[var(--radius-sm)] transition-colors',
                isDropTarget
                  ? 'border border-dashed border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand-soft)_35%,transparent)] text-[var(--accent-brand)] font-medium'
                  : 'text-[var(--text-muted)] italic',
              )}
            >
              {isDropTarget && dropHint ? dropHint : '暂无智能体（可通过右上角菜单移入）'}
            </div>
          ) : (
            children
          )}
        </div>
      )}
    </div>
  );
};
