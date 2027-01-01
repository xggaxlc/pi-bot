import React from 'react';
import { ArrowDownUp, Ban, Folder, GripVertical, Pin, X } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { useI18n } from '../../lib/i18n';
import { cn } from '../../lib/utils';
import { computeOverlayTop } from './sidebarDragOverlay';
import type { useSidebarDrag } from './useSidebarDrag';

type DragState = ReturnType<typeof useSidebarDrag>;

export interface SidebarDragOverlayProps {
  activeDrag: NonNullable<DragState['activeDrag']>;
  dropPreview: DragState['dropPreview'];
}

/**
 * 侧栏拖拽排序时的悬浮预览卡（桌面端停靠在侧栏外侧，窄屏跟随指针并通过 `computeOverlayTop` 读取落点线视口坐标选边）。
 */
export const SidebarDragOverlay: React.FC<SidebarDragOverlayProps> = ({ activeDrag, dropPreview }) => {
  const { t } = useI18n();
  const hintTone = dropPreview?.hintTone ?? 'neutral';
  const hintText = dropPreview?.hintLabel ?? t('sidebar.drag.defaultHint');
  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const sidebarRight = activeDrag.containerRight ?? 266;
  const dockRightOfSidebar = viewportW >= sidebarRight + 220;
  const maxLeft = Math.max(8, viewportW - 268);
  const dockedMaxTop = Math.max(8, viewportH - 64);
  const lineTop = dropPreview?.line?.viewportTop ?? null;
  const cardLeft = dockRightOfSidebar
    ? Math.max(8, Math.min(maxLeft, Math.max(sidebarRight + 14, activeDrag.pointerX + 16)))
    : Math.max(8, Math.min(maxLeft, activeDrag.pointerX + 14));
  const cardTop = dockRightOfSidebar
    ? Math.max(8, Math.min(dockedMaxTop, activeDrag.pointerY - 22))
    : computeOverlayTop({
        pointerY: activeDrag.pointerY,
        viewportHeight: viewportH,
        lineTop,
      });
  const isBlocked = hintTone === 'blocked';
  const isCancel = hintTone === 'cancel';
  const isValid = hintTone === 'valid';

  return (
    <div
      aria-hidden="true"
      data-drag-overlay="true"
      style={{ left: `${cardLeft}px`, top: `${cardTop}px` }}
      className={cn(
        'fixed z-[70] pointer-events-none flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-lg border min-w-[172px] max-w-[260px]',
        isValid &&
          'border-[var(--accent-brand)] ring-1 ring-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)]',
        isBlocked && 'border-amber-500/70 ring-1 ring-amber-500/25',
        isCancel && 'border-rose-500/45 opacity-95',
        !isValid && !isBlocked && !isCancel && 'border-[var(--border-strong)]',
      )}
    >
      <GripVertical
        className={cn(
          'w-3.5 h-3.5 shrink-0',
          isBlocked
            ? 'text-amber-500'
            : isCancel
              ? 'text-rose-500'
              : isValid
                ? 'text-[var(--accent-brand)]'
                : 'text-[var(--text-muted)]',
        )}
      />
      {activeDrag.kind === 'bot' ? (
        <BotAvatarIcon avatar={activeDrag.bot.avatar} name={activeDrag.bot.name} size="sm" />
      ) : activeDrag.group.pinned ? (
        <Pin className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
      ) : (
        <Folder className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-semibold leading-tight text-[var(--text-primary)]">
          {activeDrag.kind === 'bot' ? activeDrag.bot.name : activeDrag.group.name}
        </div>
        <div
          className={cn(
            'mt-0.5 flex items-center gap-1 truncate text-[10.5px] leading-tight',
            isValid && 'text-[var(--accent-brand-fill,var(--accent-brand))] font-medium',
            isBlocked && 'text-amber-700 dark:text-amber-300 font-medium',
            isCancel && 'text-rose-600 dark:text-rose-400 font-medium',
            !isValid && !isBlocked && !isCancel && 'text-[var(--text-muted)]',
          )}
        >
          {isBlocked && <Ban className="w-2.5 h-2.5 shrink-0" />}
          {isCancel && <X className="w-2.5 h-2.5 shrink-0" />}
          {isValid && <ArrowDownUp className="w-2.5 h-2.5 shrink-0" />}
          <span className="truncate">{hintText}</span>
        </div>
      </div>
    </div>
  );
};
