import React from 'react';
import type { ApprovalRequest, BotConfig } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { ContextRing } from '../../../components/ContextRing';
import { Hint } from '../../../components/Tooltip';
import {
  CalendarClock,
  Menu,
  MessageSquarePlus,
  PanelRight,
  ShieldAlert,
  Square,
} from 'lucide-react';

export interface ChatHeaderBarProps {
  activeBot: BotConfig | null;
  unreadTotal: number;
  turns: number | null;
  maxTurns: number | null;
  turnBudgetTight: boolean;
  contextTokens: number | null;
  contextWindow: number | null;
  enabledBotSchedulesCount: number;
  runningBotSchedulesCount: number;
  stoppableCount: number;
  rightPanelOpen: boolean;
  hasRunningTasks: boolean;
  onOpenMobileMenu?: () => void;
  onOpenSchedulesInspector: () => void;
  onOpenStopAll: () => void;
  onOpenConfirmReset: () => void;
  onToggleRightPanel: () => void;
}

/** 聊天区顶部轻量栏（Bot 标题、全局未读、轮次/上下文指示、定时/全部停止/新话题/工作台开关）。 */
export const ChatHeaderBar: React.FC<ChatHeaderBarProps> = ({
  activeBot,
  unreadTotal,
  turns,
  maxTurns,
  turnBudgetTight,
  contextTokens,
  contextWindow,
  enabledBotSchedulesCount,
  runningBotSchedulesCount,
  stoppableCount,
  rightPanelOpen,
  hasRunningTasks,
  onOpenMobileMenu,
  onOpenSchedulesInspector,
  onOpenStopAll,
  onOpenConfirmReset,
  onToggleRightPanel,
}) => (
  <div className="h-12 px-3 sm:px-6 pt-safe border-b border-zinc-200/60 bg-white/80 backdrop-blur-md flex items-center justify-between select-none z-10">
    <div className="flex items-center gap-2 min-w-0">
      <Hint label="打开智能体列表">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          className="md:hidden p-1.5 -ml-1 rounded-lg text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
          aria-label="打开侧边栏"
        >
          <Menu className="w-5 h-5" />
        </button>
      </Hint>

      {activeBot && (
        <div className="md:hidden flex-shrink-0 cursor-pointer" onClick={onOpenMobileMenu}>
          <BotAvatarIcon avatar={activeBot.avatar} name={activeBot.name} size="xs" />
        </div>
      )}

      <span className="font-semibold text-xs text-zinc-900 truncate max-w-[140px] sm:max-w-none">
        {activeBot?.name || '选择一个智能体'}
      </span>
    </div>

    <div className="flex items-center gap-1 sm:gap-1.5 flex-shrink-0">
      {/* 标题栏未读数（R-08）：只在 > 0 时出现 —— 0 条不该在标题栏留一个空壳。 */}
      {unreadTotal > 0 && (
        <Hint label={`其他智能体还有 ${unreadTotal} 条未读 · 在侧栏切过去看`}>
          <span
            role="status"
            aria-label={`其他智能体 ${unreadTotal} 条未读`}
            data-unread-total={unreadTotal}
            className="shrink-0 whitespace-nowrap px-1.5 py-0.5 rounded-md text-[11px] font-medium tabular-nums text-rose-700 border border-rose-200/80 bg-rose-50"
          >
            {unreadTotal} 条未读
          </span>
        </Hint>
      )}
      {turns !== null && (
        <Hint label={`本次回复已用 ${turns} 个工具轮次${maxTurns !== null ? ` / 上限 ${maxTurns}` : ''}`}>
          <span
            className={`text-[11px] tabular-nums px-1.5 py-0.5 rounded-md border truncate ${
              turnBudgetTight
                ? 'text-amber-700 border-amber-200 bg-amber-50'
                : 'text-zinc-500 border-zinc-200 bg-zinc-50'
            }`}
          >
            ⚡ {turns}{maxTurns !== null ? `/${maxTurns}` : ''}
          </span>
        </Hint>
      )}

      {contextTokens !== null && contextWindow !== null && (
        <ContextRing tokens={contextTokens} window={contextWindow} />
      )}

      {activeBot && (
        <Hint
          label={
            runningBotSchedulesCount > 0
              ? `${runningBotSchedulesCount} 个定时任务正在后台执行 · 点击在工作台查看`
              : enabledBotSchedulesCount > 0
                ? `当前启用 ${enabledBotSchedulesCount} 个定时任务 · 点击在工作台查看与管理`
                : '查看或新建定时任务'
          }
        >
          <button
            type="button"
            aria-label="查看当前 Bot 的定时任务"
            onClick={onOpenSchedulesInspector}
            className={`flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs rounded-lg transition-colors cursor-pointer tabular-nums ${
              runningBotSchedulesCount > 0
                ? 'bg-blue-50 text-blue-700 border border-blue-200/80'
                : enabledBotSchedulesCount > 0
                  ? 'bg-emerald-50/80 text-emerald-700 border border-emerald-200/70 hover:bg-emerald-50'
                  : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
            }`}
          >
            <CalendarClock className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="hidden sm:inline">定时</span>
            {(enabledBotSchedulesCount > 0 || runningBotSchedulesCount > 0) && (
              <span className="font-semibold">
                {runningBotSchedulesCount > 0 ? `${runningBotSchedulesCount} 运行` : enabledBotSchedulesCount}
              </span>
            )}
            {runningBotSchedulesCount > 0 && (
              <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
            )}
          </button>
        </Hint>
      )}

      {activeBot && stoppableCount > 0 && (
        <Hint label="停掉这个 Bot 发起的全部工作（会先列出会停什么）">
          <button
            type="button"
            aria-label="全部停止"
            onClick={onOpenStopAll}
            className="flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs text-rose-700 bg-rose-50 border border-rose-200/80 hover:bg-rose-100 rounded-lg transition-colors cursor-pointer tabular-nums"
          >
            <Square className="w-3 h-3 fill-current" />
            <span className="hidden sm:inline">全部停止</span>
            <span className="font-semibold">{stoppableCount}</span>
          </button>
        </Hint>
      )}

      {activeBot && (
        <Hint label="清空当前上下文并开启新话题（需确认）">
          <button
            type="button"
            aria-label="清空当前上下文并开启新话题（需确认）"
            onClick={onOpenConfirmReset}
            className="flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 rounded-lg transition-colors cursor-pointer"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">新话题</span>
          </button>
        </Hint>
      )}

      {/* 右侧面板折叠开关 */}
      <Hint label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}>
        <button
          aria-label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}
          type="button"
          onClick={onToggleRightPanel}
          className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors cursor-pointer relative ${
            rightPanelOpen
              ? 'bg-zinc-200/90 text-zinc-900 shadow-2xs'
              : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
          }`}
        >
          <PanelRight className="w-4 h-4" />
          {(hasRunningTasks || runningBotSchedulesCount > 0) && (
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 absolute top-1 right-1" />
          )}
        </button>
      </Hint>
    </div>
  </div>
);

/** 其它 Bot 待审批提示横幅。 */
export const OtherApprovalsBanner: React.FC<{
  otherPendingApprovals: ApprovalRequest[];
  allBots: BotConfig[];
  onSelectBot: (botId: string) => void;
}> = ({ otherPendingApprovals, allBots, onSelectBot }) => {
  if (otherPendingApprovals.length === 0) return null;
  const firstBotId = otherPendingApprovals[0].botId;
  const botName = allBots.find((b) => b.id === firstBotId)?.name || firstBotId;

  return (
    <div className="bg-amber-50/90 border-b border-amber-200/80 px-3 sm:px-4 py-2 flex items-center justify-between text-xs text-amber-900 z-10 animate-in fade-in select-none gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
        <span className="truncate">
          智能体 <strong className="font-semibold">{botName}</strong> 等待审批
        </span>
      </div>
      <button
        type="button"
        onClick={() => onSelectBot(firstBotId)}
        className="text-amber-800 font-semibold hover:underline flex items-center gap-1 cursor-pointer text-xs shrink-0 whitespace-nowrap"
      >
        处理 →
      </button>
    </div>
  );
};
