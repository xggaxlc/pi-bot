import React, { useEffect, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronDown, GripVertical, MoreVertical, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { COLLAPSE_EXIT_MS, usePresence } from '../../lib/usePresence';
import { useI18n } from '../../lib/i18n';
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
  canDropIntoCollapsed?: boolean;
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
  canDropIntoCollapsed = true,
  dropHint,
  onHeaderPointerDown,
  onHeaderKeyDown,
  onToggleCollapse,
  onTogglePin,
  onRename,
  onDelete,
  children,
}) => {
  const { t } = useI18n();
  const groupUnreadLabel = t('sidebar.group.unreadAria', { name: group.name, count: formatUnreadCount(groupUnread) });
  const isExpanded = !isCollapsed;
  const { present, visible } = usePresence(isExpanded, COLLAPSE_EXIT_MS);
  const [expandedVisual, setExpandedVisual] = useState<boolean>(isExpanded);

  useEffect(() => {
    if (!visible) {
      setExpandedVisual(false);
      return;
    }
    if (expandedVisual) return;
    if (typeof requestAnimationFrame !== 'function') {
      setExpandedVisual(true);
      return;
    }
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setExpandedVisual(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [visible, expandedVisual]);

  const isOpenVisual = visible && expandedVisual;

  return (
    <div
      data-drop-group-id={group.id}
      data-group-root=""
      data-drop-group-pinned={group.pinned ? 'true' : 'false'}
      className={cn(
        'rounded-[var(--radius-md)] border transition-colors motion-reduce:transition-none',
        isDragging
          ? 'border-dashed border-[color-mix(in_srgb,var(--accent-brand)_65%,transparent)] bg-[var(--bg-surface-2)]'
          : 'border-transparent',
        isDropTarget &&
          !isCollapsed &&
          'bg-[var(--accent-brand-soft)] ring-2 ring-[color-mix(in_srgb,var(--accent-brand)_65%,transparent)]',
      )}
    >
      <div
        data-group-header={group.id}
        onPointerDown={canDrag ? onHeaderPointerDown : undefined}
        className={cn(
          'w-full flex items-center justify-between py-1 text-[11px] font-semibold transition-colors group rounded-[var(--radius-md)]',
          canDrag ? 'pl-1 pr-2 gap-1' : 'px-2',
          isDragging && 'opacity-55',
          isDropTarget && isCollapsed
            ? 'bg-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] text-[var(--text-primary)] ring-2 ring-[var(--accent-brand)] shadow-xs'
            : isDropTarget && !isCollapsed
              ? 'text-[var(--text-primary)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
        )}
      >
        {canDrag && (
          <span
            aria-hidden="true"
            data-drag-grip="group"
            title={t('sidebar.group.dragTitle')}
            className={cn(
              'flex h-4 w-3 shrink-0 items-center justify-center rounded-[var(--radius-xs)] cursor-grab active:cursor-grabbing transition-opacity motion-reduce:transition-none',
              isDragging
                ? 'opacity-100 text-[var(--accent-brand)]'
                : 'opacity-35 text-[var(--text-muted)] group-hover:opacity-90 group-hover:text-[var(--text-secondary)] group-focus-within:opacity-90',
            )}
          >
            <GripVertical className="w-3 h-3" />
          </span>
        )}
        <button
          type="button"
          aria-keyshortcuts={canDrag ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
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
            <span
              className={cn(
                'ml-auto px-1.5 py-0.5 rounded-full text-[10px] leading-none shrink-0',
                canDropIntoCollapsed
                  ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] font-semibold'
                  : 'bg-[var(--bg-surface-2)] border border-[var(--border-strong)] text-[var(--text-secondary)] font-medium',
              )}
            >
              {canDropIntoCollapsed ? t('sidebar.group.dropEnd') : t('sidebar.group.hoverExpand')}
            </span>
          )}
          {isDropTarget && !isCollapsed && botCount > 0 && (
            <span className="ml-1 px-1.5 py-0.5 rounded-full bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] text-[10px] font-semibold leading-none shrink-0">
              {t('sidebar.group.moveHere')}
            </span>
          )}
        </button>

        <div className="flex items-center gap-0.5">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                aria-label={t('sidebar.group.actionsAria')}
                title={t('sidebar.group.actionsAria')}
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
                className="w-36 bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-md)] shadow-lg border border-[var(--border-subtle)] p-1 z-50 text-xs data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out data-[state=closed]:pointer-events-none outline-none select-none"
              >
                <DropdownMenu.Item
                  onClick={onTogglePin}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                >
                  {group.pinned ? (
                    <>
                      <PinOff className="w-3.5 h-3.5 text-amber-500" />
                      <span>{t('sidebar.group.unpin')}</span>
                    </>
                  ) : (
                    <>
                      <Pin className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{t('sidebar.group.pin')}</span>
                    </>
                  )}
                </DropdownMenu.Item>

                {onRename && (
                  <DropdownMenu.Item
                    onClick={onRename}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
                  >
                    <Pencil className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    <span>{t('sidebar.group.rename')}</span>
                  </DropdownMenu.Item>
                )}

                {onDelete && (
                  <DropdownMenu.Item
                    onClick={onDelete}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 outline-none"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('sidebar.group.delete')}</span>
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          <button
            type="button"
            data-no-drag="true"
            onClick={onToggleCollapse}
            aria-label={isCollapsed ? t('sidebar.group.expand', { name: group.name }) : t('sidebar.group.collapse', { name: group.name })}
            className="p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <ChevronDown className={cn('w-3.5 h-3.5 transition-transform duration-150', isCollapsed && '-rotate-90')} />
          </button>
        </div>
      </div>

      {present && (
        <div
          data-group-collapse=""
          className={cn('pibot-collapse', !visible && 'pointer-events-none')}
          data-open={isOpenVisual ? 'true' : 'false'}
          aria-hidden={!visible || undefined}
        >
          <div className="pibot-collapse-inner">
            <div className={cn('pt-1 space-y-0.5', isDragging && 'opacity-45')}>
              {botCount === 0 ? (
                <div
                  className={cn(
                    'px-3 py-2 text-[11px] rounded-[var(--radius-sm)] transition-colors',
                    isDropTarget
                      ? 'border-2 border-dashed border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_16%,transparent)] text-[var(--text-primary)] font-semibold text-center py-2.5'
                      : 'text-[var(--text-muted)] italic',
                  )}
                >
                  {isDropTarget && dropHint ? dropHint : t('sidebar.group.empty')}
                </div>
              ) : (
                children
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
