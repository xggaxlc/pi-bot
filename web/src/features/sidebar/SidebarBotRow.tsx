import React, { useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { CalendarClock, GripVertical, MoreVertical, ShieldAlert } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { useI18n } from '../../lib/i18n';
import { cn } from '../../lib/utils';
import { BotConfig, ScheduledTask } from '../../types';
import {
  BOT_STATUS_CLASS,
  getBotStatusLabel,
  botStatusHint,
  botStatusOf,
  formatAcpSidebarLabel,
  formatScheduleTooltip,
  formatUnreadCount,
} from './sidebarHelpers';
import { RelativeActivityTime } from './RelativeActivityTime';

interface SidebarBotRowProps {
  bot: BotConfig;
  isActive: boolean;
  running: boolean;
  waitingForUser?: boolean;
  unread: number;
  pendingApprovalsCount: number;
  botSchedules: ScheduledTask[];
  groupLabel?: string | null;
  activityAt?: number;
  canDrag?: boolean;
  isDragging?: boolean;
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  onDragKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  onSelect: () => void;
  onOpenSchedules?: () => void;
  menuContent: React.ReactNode;
}

/** 渲染单个 Bot 行：头像（含状态点）、名称、副标题行（可选分组名 + 外部平台短名 + 状态）、至多 1 个右侧高优徽标及操作菜单。 */
export const SidebarBotRow: React.FC<SidebarBotRowProps> = ({
  bot,
  isActive,
  running,
  waitingForUser,
  unread,
  pendingApprovalsCount,
  botSchedules,
  groupLabel = null,
  activityAt,
  canDrag = false,
  isDragging = false,
  onPointerDown,
  onDragKeyDown,
  onSelect,
  onOpenSchedules,
  menuContent,
}) => {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const status = botStatusOf(unread, running, waitingForUser);
  const unreadLabel = t('sidebar.row.unread', { count: formatUnreadCount(unread) });
  const runningSchedulesCount = botSchedules.filter((s) => Boolean(s.runningRunId)).length;
  const enabledSchedulesCount = botSchedules.filter((s) => s.enabled).length;
  const scheduleTooltip = formatScheduleTooltip(botSchedules);
  const rawAcpAgentId = bot.acpAgentId?.trim() ?? '';
  const acpLabel = formatAcpSidebarLabel(rawAcpAgentId);

  // 右侧至多保留 1 个最高优先级徽标：待审批 > 未读 > 定时任务；显示待审批时把未读数放进 title / aria-label
  const pendingApprovalLabel = t('sidebar.row.pendingApproval');
  const pendingApprovalHint = unread > 0 ? `${pendingApprovalLabel} · ${unreadLabel}` : pendingApprovalLabel;

  const renderRightBadge = () => {
    if (pendingApprovalsCount > 0) {
      return (
        <span
          role="status"
          aria-label={pendingApprovalHint}
          title={pendingApprovalHint}
          className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-semibold border border-amber-500/25 animate-pulse"
        >
          <ShieldAlert className="w-2.5 h-2.5 shrink-0" />
          <span>{pendingApprovalLabel}</span>
        </span>
      );
    }

    if (unread > 0) {
      return (
        <span
          role="status"
          aria-label={unreadLabel}
          title={unreadLabel}
          className="min-w-[18px] h-[18px] px-1.5 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[18px] text-center tabular-nums shrink-0 shadow-xs"
        >
          {formatUnreadCount(unread)}
        </span>
      );
    }

    if (activityAt && activityAt > 0) {
      return <RelativeActivityTime ts={activityAt} />;
    }

    if (runningSchedulesCount > 0 || enabledSchedulesCount > 0) {
      return (
        <Hint label={scheduleTooltip}>
          <button
            type="button"
            data-no-drag="true"
            aria-label={t('sidebar.row.schedulesAria', { name: bot.name })}
            onClick={(e) => {
              e.stopPropagation();
              onOpenSchedules?.();
            }}
            className={cn(
              'inline-flex shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border tabular-nums cursor-pointer transition-colors',
              runningSchedulesCount > 0
                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/25'
                : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
            )}
          >
            <CalendarClock className="w-2.5 h-2.5 flex-shrink-0" />
            <span>{runningSchedulesCount > 0 ? t('sidebar.row.runningCount', { count: runningSchedulesCount }) : enabledSchedulesCount}</span>
          </button>
        </Hint>
      );
    }

    return null;
  };

  return (
    <div
      data-bot-row={canDrag ? bot.id : undefined}
      data-bot-item={bot.id}
      data-active={isActive ? 'true' : 'false'}
      tabIndex={0}
      aria-keyshortcuts={canDrag ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onClick={onSelect}
      onPointerDown={canDrag ? onPointerDown : undefined}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onSelect();
          return;
        }
        if (canDrag) {
          onDragKeyDown?.(event);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      className={cn(
        'group relative w-full flex items-center justify-between rounded-[var(--radius-md)] text-left transition-colors motion-reduce:transition-none cursor-pointer border outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)]',
        canDrag ? 'pl-4 pr-2 py-2' : 'px-2.5 py-2',
        isDragging
          ? 'bg-[var(--bg-surface-2)] border-dashed border-[color-mix(in_srgb,var(--accent-brand)_65%,transparent)] text-[var(--text-secondary)] shadow-none'
          : isActive
            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)] shadow-xs font-medium'
            : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
      )}
    >
      {canDrag && (
        <span
          aria-hidden="true"
          data-drag-grip="bot"
          title={t('sidebar.row.dragTitle')}
          className={cn(
            'absolute left-0.5 top-1/2 -translate-y-1/2 flex h-6 w-3 items-center justify-center rounded-[var(--radius-xs)] cursor-grab active:cursor-grabbing transition-opacity motion-reduce:transition-none',
            isDragging
              ? 'opacity-100 text-[var(--accent-brand)]'
              : 'opacity-35 text-[var(--text-muted)] group-hover:opacity-90 group-hover:text-[var(--text-secondary)] group-focus-visible:opacity-90',
          )}
        >
          <GripVertical className="w-3 h-3" />
        </span>
      )}

      <div className={cn('flex items-center gap-2.5 min-w-0 flex-1', isDragging && 'opacity-45')}>
        {/* 头像 + 集成状态圆点 */}
        <div className="relative flex items-center shrink-0">
          <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" status={status} />
          {status !== 'idle' && (
            <span
              aria-hidden="true"
              className={cn(
                'absolute -bottom-0.5 -right-0.5 flex h-2.5 w-2.5 items-center justify-center rounded-full ring-2',
                isActive ? 'ring-[var(--bg-elevated)]' : 'ring-[var(--bg-sidebar,var(--bg-surface))]',
              )}
            >
              {status === 'running' ? (
                <>
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                </>
              ) : (
                <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-500" />
              )}
            </span>
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            <span
              title={bot.name}
              className={cn(
                'min-w-0 flex-1 truncate text-[13px] leading-snug',
                isActive ? 'font-semibold text-[var(--text-primary)]' : 'font-medium text-[var(--text-primary)]',
              )}
            >
              {bot.name}
            </span>
            {renderRightBadge()}
          </div>

          <div
            data-bot-subtitle="true"
            className="mt-0.5 flex items-center gap-1 min-w-0 text-[11px] leading-tight"
          >
            {groupLabel && (
              <>
                <span
                  data-bot-group-label=""
                  title={groupLabel}
                  className="shrink min-w-0 max-w-[64px] truncate text-[10.5px] text-[var(--text-muted)]"
                >
                  {groupLabel}
                </span>
                <span aria-hidden="true" className="shrink-0 text-[var(--text-muted)]">
                  ·
                </span>
              </>
            )}
            {acpLabel && (
              <>
                <span
                  data-bot-acp-label={rawAcpAgentId}
                  title={t('sidebar.row.acpTitle', { agent: rawAcpAgentId })}
                  className={cn(
                    'shrink min-w-0 truncate text-[10.5px] font-mono font-medium text-[var(--text-secondary)]',
                    groupLabel ? 'max-w-[64px]' : 'max-w-[76px]',
                  )}
                >
                  {acpLabel}
                </span>
                <span aria-hidden="true" className="shrink-0 text-[var(--text-muted)]">
                  ·
                </span>
              </>
            )}
            {status === 'running' ? (
              <span
                data-bot-status={status}
                title={botStatusHint(status, unread)}
                className="min-w-0 truncate text-[var(--text-muted)]"
              >
                {t('sidebar.row.thinking')}
              </span>
            ) : (
              <>
                <span
                  data-bot-status={status}
                  title={botStatusHint(status, unread)}
                  className={cn(
                    running ? 'shrink-0 whitespace-nowrap' : 'min-w-0 truncate',
                    BOT_STATUS_CLASS[status],
                  )}
                >
                  {getBotStatusLabel(status)}
                </span>
                {running && (
                  <span className="min-w-0 truncate text-[var(--text-muted)]">· {t('sidebar.row.thinking')}</span>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* 操作菜单 ··· */}
      <div
        className={cn('ml-1 flex-shrink-0', isDragging && 'opacity-35 pointer-events-none')}
        data-no-drag="true"
        onClick={(e) => e.stopPropagation()}
      >
        <DropdownMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenu.Trigger asChild>
            <button
              aria-label={t('sidebar.row.moreActions')}
              title={t('sidebar.row.moreActions')}
              type="button"
              className="w-6 h-6 rounded-[var(--radius-xs)] flex items-center justify-center opacity-70 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--bg-active)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-[opacity,background-color,color] cursor-pointer"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          </DropdownMenu.Trigger>

          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              onContextMenu={(event) => event.stopPropagation()}
              className="w-48 bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-lg)] shadow-lg border border-[var(--border-subtle)] p-1.5 z-50 text-xs data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out data-[state=closed]:pointer-events-none outline-none select-none"
            >
              {menuContent}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );
};
