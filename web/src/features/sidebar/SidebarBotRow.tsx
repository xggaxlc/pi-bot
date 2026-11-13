import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { CalendarClock, MoreVertical, ShieldAlert } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { BotConfig, ScheduledTask } from '../../types';
import {
  BOT_STATUS_CLASS,
  BOT_STATUS_LABEL,
  botStatusHint,
  botStatusOf,
  formatScheduleTooltip,
  formatUnreadCount,
} from './sidebarHelpers';

interface SidebarBotRowProps {
  bot: BotConfig;
  isActive: boolean;
  running: boolean;
  unread: number;
  pendingApprovalsCount: number;
  botSchedules: ScheduledTask[];
  onSelect: () => void;
  onOpenSchedules?: () => void;
  menuContent: React.ReactNode;
}

/** 渲染单个 Bot 行：头像、名称、状态/未读/运行/审批/定时徽标及操作菜单。 */
export const SidebarBotRow: React.FC<SidebarBotRowProps> = ({
  bot,
  isActive,
  running,
  unread,
  pendingApprovalsCount,
  botSchedules,
  onSelect,
  onOpenSchedules,
  menuContent,
}) => {
  const status = botStatusOf(unread, running);
  const unreadLabel = `${formatUnreadCount(unread)} 条未读`;
  const runningSchedulesCount = botSchedules.filter((s) => Boolean(s.runningRunId)).length;
  const enabledSchedulesCount = botSchedules.filter((s) => s.enabled).length;
  const scheduleTooltip = formatScheduleTooltip(botSchedules);

  return (
    <div
      onClick={onSelect}
      className={`group relative w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-left transition-all cursor-pointer ${
        isActive
          ? 'bg-zinc-200/90 text-zinc-900 shadow-2xs font-medium'
          : 'text-zinc-700 hover:bg-zinc-200/50'
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" />
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">{bot.name}</span>
            {/* 状态徽标（R-08）：空闲 / 在跑 / 需要你处理。文案在 `BOT_STATUS_LABEL`，判据在 `botStatusOf()`。 */}
            <span
              data-bot-status={status}
              title={botStatusHint(status, unread)}
              className={`shrink-0 whitespace-nowrap px-1.5 py-0.2 rounded-full text-[10px] font-medium border ${BOT_STATUS_CLASS[status]}`}
            >
              {BOT_STATUS_LABEL[status]}
            </span>
            {unread > 0 && (
              // 只靠颜色不行：`aria-label` 把条数说出来，读到红色也读得到数字。
              <span
                role="status"
                aria-label={unreadLabel}
                title={unreadLabel}
                className="min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-4 text-center tabular-nums shrink-0"
              >
                {formatUnreadCount(unread)}
              </span>
            )}
            {running && (
              <span className="relative flex h-2 w-2 flex-shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
              </span>
            )}
            {pendingApprovalsCount > 0 && (
              <span className="flex shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 text-[10px] font-semibold border border-amber-200/80 animate-pulse">
                <ShieldAlert className="w-2.5 h-2.5 text-amber-600 shrink-0" />
                <span>待审批</span>
              </span>
            )}
            {(runningSchedulesCount > 0 || enabledSchedulesCount > 0) && (
              <Hint label={scheduleTooltip}>
                <button
                  type="button"
                  aria-label={`${bot.name} 的定时任务`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSchedules?.();
                  }}
                  className={`flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.2 rounded-full text-[10px] font-medium border tabular-nums cursor-pointer transition-colors ${
                    runningSchedulesCount > 0
                      ? 'bg-blue-100 text-blue-800 border-blue-200'
                      : 'bg-white/80 text-zinc-600 border-zinc-200/90 hover:border-zinc-300'
                  }`}
                >
                  <CalendarClock className="w-2.5 h-2.5 flex-shrink-0" />
                  <span>{runningSchedulesCount > 0 ? `${runningSchedulesCount}运行` : enabledSchedulesCount}</span>
                </button>
              </Hint>
            )}
          </div>
          {running && (
            <div className="text-[11px] truncate mt-0.5 text-emerald-600 font-medium">
              正在思考与回复…
            </div>
          )}
        </div>
      </div>

      {/* 操作菜单 ··· */}
      <div className="ml-1 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
        <DropdownMenu.Root>
          {/* 解耦双重 asChild：DropdownMenu.Trigger asChild 直接包裹真实 <button> 节点，消除 ref 竞争与合成事件覆盖 */}
          <DropdownMenu.Trigger asChild>
            <button
              aria-label="更多操作"
              title="更多操作"
              type="button"
              className="w-6 h-6 rounded-md flex items-center justify-center opacity-70 md:opacity-30 md:group-hover:opacity-100 hover:bg-zinc-300/60 text-zinc-500 hover:text-zinc-800 transition-all cursor-pointer"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
          </DropdownMenu.Trigger>

          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              className="w-48 bg-white rounded-2xl shadow-xl border border-zinc-200 p-1.5 z-50 text-xs animate-in fade-in-50 zoom-in-95 outline-none select-none"
            >
              {menuContent}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );
};
