import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, Monitor, MoreHorizontal, PanelRight, Square, Zap } from 'lucide-react';
import { ContextRing, formatTokens } from '../../../components/ContextRing';
import { usePresence } from '../../../lib/usePresence';
import { cn } from '../../../lib/utils';
import { useI18n } from '../../../lib/i18n';
import { resolvePluginText, usePluginPanels } from '../../../plugins/workbenchRegistry';

export interface ChatHeaderMoreMenuProps {
  /** 没有选中 Bot 时「定时任务 / 全部停止」不该出现（与栏上那两颗同一条门控）。 */
  hasActiveBot: boolean;
  activeBotId?: string | null;
  turns: number | null;
  maxTurns: number | null;
  turnBudgetTight: boolean;
  contextTokens: number | null;
  contextWindow: number | null;
  enabledBotSchedulesCount: number;
  runningBotSchedulesCount: number;
  stoppableCount: number;
  desktopOpen: boolean;
  rightPanelOpen: boolean;
  hasRunningTasks: boolean;
  onOpenSchedulesInspector: () => void;
  onOpenStopAll: () => void;
  onToggleDesktop?: () => void;
  onToggleRightPanel: () => void;
  /** 受控开合（静态渲染测试与截图证据用）；不传则组件自己管。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** 面板里一行：图标 + 名称 + 右侧值，动作行与只读行共用（只读行的图标位置用等宽占位）。 */
const ROW = 'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-xs transition-colors duration-75';
const ACTION_ROW = cn(
  ROW,
  'cursor-pointer text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
);
const VALUE = 'ml-auto shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]';

/**
 * 窄屏（< sm）顶栏的「更多」：把**独立于正在做的事**的指示与开关收进一个可点的弹层里
 * （轮次 / 上下文环 / 定时任务 / 全部停止 / 电脑桌面 / 工作台面板）；未读与新话题留在栏上。
 *
 * 为什么不是 `@radix-ui/react-dropdown-menu`（侧栏 Bot 行用的是它）：本项要能在**静态渲染**里
 * 断言「展开态」——Radix 的 Portal 在 `renderToStaticMarkup` 下恒为空串（`test/helpers/web.ts` 的
 * `installSsrDialogPortal` 只盖了 react-dialog）。这里用 `role="group"` + 普通按钮，不做菜单式的
 * 方向键巡航，换取「展开态可静态渲染、可截图」，交互（点外部 / Esc / Tab 出去就收起）自己实现。
 *
 * 出现位置固定在触发按钮下方（`top-[calc(100%+6px)]`），宽度 `w-56` 且被视口宽度夹住，只盖住
 * 转录区顶部，不碰输入框。
 */
export const ChatHeaderMoreMenu: React.FC<ChatHeaderMoreMenuProps> = ({
  hasActiveBot,
  activeBotId = null,
  turns,
  maxTurns,
  turnBudgetTight,
  contextTokens,
  contextWindow,
  enabledBotSchedulesCount,
  runningBotSchedulesCount,
  stoppableCount,
  desktopOpen,
  rightPanelOpen,
  hasRunningTasks,
  onOpenSchedulesInspector,
  onOpenStopAll,
  onToggleDesktop,
  onToggleRightPanel,
  open: controlledOpen,
  onOpenChange,
}) => {
  const { t } = useI18n();
  const pluginPanels = usePluginPanels(activeBotId);
  const headerPluginPanels = pluginPanels.panels.filter((p) => p.showInHeader);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const { present, visible } = usePresence(open, 120);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const setOpen = useCallback(
    (next: boolean) => {
      setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) return;
    // capture 阶段先于任何按钮自己的 onClick：点面板外面那一下顺手把菜单收起，不会再被它弹回来。
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, setOpen]);

  /** 焦点移出整块（Tab 走）就收起。`relatedTarget` 为空（点到不可聚焦处）时不收 —— 那种用手势关。 */
  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!open) return;
    const next = event.relatedTarget;
    if (!(next instanceof Node)) return;
    if (rootRef.current?.contains(next)) return;
    setOpen(false);
  };

  /** 动作一律「先收起再执行」：手机上别让浮层压在刚弹出的对话框 / 抽屉上。 */
  const runAndClose = (action?: () => void) => () => {
    setOpen(false);
    action?.();
  };

  // 收起态也要让「有东西可停 / 有东西在跑」在栏上留个点：收进菜单不等于把信号也藏了。
  const attention = stoppableCount > 0 || runningBotSchedulesCount > 0 || hasRunningTasks;
  // 分隔线只隔「有内容 / 没内容」两半：没有选中 Bot 又没有轮次与上下文时，别在面板顶上留一条孤线。
  const hasRowsAboveDivider =
    turns !== null || (contextTokens !== null && contextWindow !== null) || hasActiveBot;

  return (
    <div ref={rootRef} onBlur={handleBlur} className="sm:hidden relative" data-chat-header-more-root="">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(!open)}
        aria-label={t('chat.header.moreActions')}
        aria-expanded={open}
        data-chat-header-more-trigger=""
        className={cn(
          'relative w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center transition-colors cursor-pointer',
          open
            ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-xs'
            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
        )}
      >
        <MoreHorizontal className="w-4 h-4" />
        {attention && (
          <span
            aria-hidden="true"
            className={cn(
              'w-1.5 h-1.5 rounded-full absolute top-1 right-1',
              stoppableCount > 0 ? 'bg-rose-500' : 'bg-sky-500',
            )}
          />
        )}
      </button>

      {present && (
        <div
          role="group"
          aria-label={t('chat.header.moreActions')}
          data-chat-header-more-panel=""
          data-side="bottom"
          aria-hidden={!visible || undefined}
          className={cn(
            'absolute right-0 top-[calc(100%+6px)] z-50 w-56 max-w-[calc(100vw-1.5rem)] p-1.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-lg text-xs select-none',
            visible ? 'animate-popover-in' : 'animate-popover-out pointer-events-none',
          )}
        >
          {turns !== null && (
            <div data-more-info="turns" className={cn(ROW, 'text-[var(--text-secondary)]')}>
              <Zap
                aria-hidden="true"
                className={cn(
                  'w-3.5 h-3.5 shrink-0',
                  turnBudgetTight ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--text-muted)]',
                )}
              />
              <span>{t('chat.header.moreMenuTurns')}</span>
              <span className={cn(VALUE, turnBudgetTight && 'text-amber-700 dark:text-amber-300')}>
                {turns}
                {maxTurns !== null ? ` / ${maxTurns}` : ''}
              </span>
            </div>
          )}

          {contextTokens !== null && contextWindow !== null && (
            <div data-more-info="context" className={cn(ROW, 'text-[var(--text-secondary)]')}>
              <ContextRing tokens={contextTokens} window={contextWindow} />
              <span>{t('chat.header.moreMenuContext')}</span>
              <span className={VALUE}>
                {formatTokens(contextTokens)} / {formatTokens(contextWindow)}
              </span>
            </div>
          )}

          {hasActiveBot && (
            <button
              type="button"
              onClick={runAndClose(onOpenSchedulesInspector)}
              aria-label={t('chat.header.schedulesAria')}
              data-more-item="schedules"
              className={ACTION_ROW}
            >
              <CalendarClock
                className={cn(
                  'w-3.5 h-3.5 shrink-0',
                  runningBotSchedulesCount > 0 ? 'text-sky-600 dark:text-sky-400' : 'text-[var(--text-muted)]',
                )}
              />
              <span>{t('chat.header.moreMenuSchedules')}</span>
              <span className={VALUE}>
                {runningBotSchedulesCount > 0
                  ? t('chat.header.moreMenuRunning', { count: runningBotSchedulesCount })
                  : enabledBotSchedulesCount > 0
                    ? t('chat.header.moreMenuEnabled', { count: enabledBotSchedulesCount })
                    : t('chat.header.moreMenuView')}
              </span>
            </button>
          )}

          {hasActiveBot && stoppableCount > 0 && (
            <button
              type="button"
              onClick={runAndClose(onOpenStopAll)}
              aria-label={t('chat.header.stopAll')}
              data-more-item="stop-all"
              className={cn(
                ROW,
                'cursor-pointer text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/25 hover:bg-rose-500/20',
              )}
            >
              <Square className="w-3.5 h-3.5 shrink-0 fill-current" />
              <span>{t('chat.header.stopAll')}</span>
              <span className={cn(VALUE, 'font-semibold text-rose-600 dark:text-rose-300')}>{stoppableCount}</span>
            </button>
          )}

          {/* 上面是指示 / 动作，下面是两个「开关」，一条细线分开。 */}
          {hasRowsAboveDivider && <div className="my-1 h-px bg-[var(--border-subtle)]" aria-hidden="true" />}

          {onToggleDesktop && (
            <button
              type="button"
              onClick={runAndClose(onToggleDesktop)}
              aria-label={desktopOpen ? t('chat.header.hideDesktop') : t('chat.header.openDesktop')}
              aria-pressed={desktopOpen}
              data-more-item="desktop"
              className={ACTION_ROW}
            >
              <Monitor className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t('chat.header.moreMenuDesktop')}</span>
              <span className={VALUE}>{desktopOpen ? t('chat.header.moreMenuExpanded') : t('chat.header.moreMenuCollapsed')}</span>
            </button>
          )}

          {headerPluginPanels.map((panel) => {
            const PanelIcon = panel.icon;
            const panelOpen = pluginPanels.isOpen(panel.id);
            const title = resolvePluginText(panel.title, panel.id);
            const panelLabel = panelOpen
              ? resolvePluginText(panel.closeLabel, title)
              : resolvePluginText(panel.openLabel, title);
            return (
              <button
                key={panel.id}
                type="button"
                onClick={runAndClose(() => pluginPanels.toggle(panel.id))}
                aria-label={panelLabel}
                aria-pressed={panelOpen}
                data-more-item={panel.id}
                className={ACTION_ROW}
              >
                <PanelIcon className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>{title}</span>
                <span className={VALUE}>{panelOpen ? t('chat.header.moreMenuExpanded') : t('chat.header.moreMenuCollapsed')}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={runAndClose(onToggleRightPanel)}
            aria-label={rightPanelOpen ? t('chat.header.hideInspector') : t('chat.header.openInspector')}
            aria-pressed={rightPanelOpen}
            data-more-item="right-panel"
            className={ACTION_ROW}
          >
            <PanelRight className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
            <span>{t('chat.header.moreMenuInspectorPanel')}</span>
            <span className={VALUE}>{rightPanelOpen ? t('chat.header.moreMenuExpanded') : t('chat.header.moreMenuCollapsed')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
