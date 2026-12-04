import React from 'react';
import type { ApprovalRequest, BotConfig } from '../../../types';
import { BotAvatarIcon } from '../../../components/BotAvatarIcon';
import { ContextRing } from '../../../components/ContextRing';
import { Hint } from '../../../components/Tooltip';
import { Kbd } from '../../../ui/Kbd';
import { ChatHeaderMoreMenu } from './ChatHeaderMoreMenu';
import { TranscriptSyncHeaderHint } from './TranscriptStates';
import {
  CalendarClock,
  Menu,
  MessageSquarePlus,
  Monitor,
  PanelRight,
  Search,
  ShieldAlert,
  Square,
  Zap,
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
  desktopOpen?: boolean;
  rightPanelOpen: boolean;
  hasRunningTasks: boolean;
  transcriptSyncing?: boolean;
  transcriptSyncStartedAt?: number | null;
  transcriptSyncError?: string | null;
  /** 窄屏「更多」菜单的受控开合（静态渲染测试与截图证据用）；不传则菜单自己管。 */
  moreMenuOpen?: boolean;
  onMoreMenuOpenChange?: (open: boolean) => void;
  onOpenMobileMenu?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenSchedulesInspector: () => void;
  onOpenStopAll: () => void;
  onOpenConfirmReset: () => void;
  onToggleDesktop?: () => void;
  onToggleRightPanel: () => void;
}

/**
 * 聊天区顶部轻量栏（Bot 标题、全局未读、轮次/上下文指示、命令面板、定时/全部停止/新话题/工作台开关）。
 *
 * 窄屏（< sm，手机竖屏 390–430px）放不下这么多颗按钮：只留「未读」和「新话题」两颗最高频的，
 * 其余指示与开关收进右侧「更多」（`ChatHeaderMoreMenu`）。收纳纯靠 CSS（`hidden sm:flex`），
 * **≥ sm 的 DOM、顺序与间距一个字节都没动** —— 桌面端视觉与交互保持原样，也不用 JS 读视口宽度
 * （那样 SSR 与首帧会抖）。
 */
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
  desktopOpen = false,
  rightPanelOpen,
  hasRunningTasks,
  transcriptSyncing = false,
  transcriptSyncStartedAt = null,
  transcriptSyncError = null,
  moreMenuOpen,
  onMoreMenuOpenChange,
  onOpenMobileMenu,
  onOpenCommandPalette,
  onOpenSchedulesInspector,
  onOpenStopAll,
  onOpenConfirmReset,
  onToggleDesktop,
  onToggleRightPanel,
}) => (
  <header className="h-12 px-3 sm:px-5 pt-safe border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_85%,transparent)] backdrop-blur-md flex items-center justify-between gap-2 select-none z-30 shrink-0">
    <div className="flex items-center gap-2 min-w-0 overflow-hidden">
      <Hint label="打开智能体列表">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          className="md:hidden p-1.5 -ml-1 rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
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

      <span className="font-semibold text-[13px] tracking-tight text-[var(--text-primary)] truncate max-w-[140px] sm:max-w-none">
        {activeBot?.name || '选择一个智能体'}
      </span>

      <TranscriptSyncHeaderHint
        syncing={transcriptSyncing}
        startedAt={transcriptSyncStartedAt}
        error={transcriptSyncError}
      />
    </div>

    <div className="flex items-center gap-1 sm:gap-1.5 flex-shrink-0">
      {/* 标题栏未读数（R-08）：只在 > 0 时出现 —— 0 条不该在标题栏留一个空壳。窄屏保留。 */}
      {unreadTotal > 0 && (
        <Hint label={`其他智能体还有 ${unreadTotal} 条未读 · 在侧栏切过去看`}>
          <span
            role="status"
            aria-label={`其他智能体 ${unreadTotal} 条未读`}
            data-unread-total={unreadTotal}
            className="shrink-0 whitespace-nowrap px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] font-medium tabular-nums text-rose-700 dark:text-rose-300 border border-rose-500/25 bg-rose-500/10"
          >
            {unreadTotal} 条未读
          </span>
        </Hint>
      )}

      {/* 次要指示与动作：窄屏（< sm）收进「更多」，≥ sm 原样摆在这 —— 外层只是 display，不改顺序与间距。 */}
      <div className="hidden sm:flex items-center gap-1.5">
        {turns !== null && (
          <Hint label={`本次回复已用 ${turns} 个工具轮次${maxTurns !== null ? ` / 上限 ${maxTurns}` : ''}`}>
            <span
              className={`inline-flex items-center gap-1 text-[11.5px] font-mono tabular-nums px-1.5 py-0.5 rounded-[var(--radius-sm)] truncate ${
                turnBudgetTight
                  ? 'text-amber-700 dark:text-amber-300 bg-amber-500/10'
                  : 'text-[var(--text-muted)]'
              }`}
            >
              <Zap className={`w-3 h-3 shrink-0 ${turnBudgetTight ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--text-muted)]'}`} aria-hidden="true" />
              <span>{turns}{maxTurns !== null ? `/${maxTurns}` : ''}</span>
            </span>
          </Hint>
        )}

        {contextTokens !== null && contextWindow !== null && (
          <ContextRing tokens={contextTokens} window={contextWindow} />
        )}

        {onOpenCommandPalette && (
          <Hint label="打开快速命令面板 (⌘K)">
            <button
              type="button"
              onClick={onOpenCommandPalette}
              aria-label="打开命令面板"
              className="hidden sm:inline-flex items-center gap-1 h-7 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <Kbd className="border-0 bg-transparent px-0 py-0 shadow-none text-[var(--text-muted)]">⌘K</Kbd>
            </button>
          </Hint>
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
              className={`flex items-center gap-1 h-7 px-2 sm:px-2.5 text-xs rounded-[var(--radius-sm)] transition-colors cursor-pointer tabular-nums ${
                runningBotSchedulesCount > 0
                  ? 'bg-sky-500/10 text-sky-700 dark:text-sky-300'
                  : enabledBotSchedulesCount > 0
                    ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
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
                <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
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
              className="flex items-center gap-1 h-7 px-2 sm:px-2.5 text-xs text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/25 hover:bg-rose-500/20 rounded-[var(--radius-sm)] transition-colors cursor-pointer tabular-nums"
            >
              <Square className="w-3 h-3 fill-current" />
              <span className="hidden sm:inline">全部停止</span>
              <span className="font-semibold">{stoppableCount}</span>
            </button>
          </Hint>
        )}
      </div>

      {/* 新话题：窄屏保留（与「未读」并列的两颗高频项之一）。 */}
      {activeBot && (
        <Hint label="清空当前上下文并开启新话题（需确认）">
          <button
            type="button"
            aria-label="清空当前上下文并开启新话题（需确认）"
            onClick={onOpenConfirmReset}
            className="flex items-center gap-1 h-7 px-2 sm:px-2.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-[var(--radius-sm)] transition-colors cursor-pointer"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">新话题</span>
          </button>
        </Hint>
      )}

      <div className="hidden sm:flex items-center gap-1.5">
        {/* 电脑桌面面板开关 */}
        {onToggleDesktop && (
          <Hint label={desktopOpen ? '收起电脑桌面' : '打开电脑桌面'}>
            <button
              aria-label={desktopOpen ? '收起电脑桌面' : '打开电脑桌面'}
              type="button"
              onClick={onToggleDesktop}
              className={`w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center transition-colors cursor-pointer relative ${
                desktopOpen
                  ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <Monitor className="w-4 h-4" />
            </button>
          </Hint>
        )}

        {/* 右侧面板折叠开关 */}
        <Hint label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}>
          <button
            aria-label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}
            type="button"
            onClick={onToggleRightPanel}
            className={`w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center transition-colors cursor-pointer relative ${
              rightPanelOpen
                ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            <PanelRight className="w-4 h-4" />
            {(hasRunningTasks || runningBotSchedulesCount > 0) && (
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 absolute top-1 right-1" />
            )}
          </button>
        </Hint>
      </div>

      {/* 窄屏「更多」：收纳上面两组（轮次 / 上下文 / 命令面板 / 定时 / 全部停止 / 桌面 / 工作台）。 */}
      <ChatHeaderMoreMenu
        hasActiveBot={activeBot !== null}
        turns={turns}
        maxTurns={maxTurns}
        turnBudgetTight={turnBudgetTight}
        contextTokens={contextTokens}
        contextWindow={contextWindow}
        enabledBotSchedulesCount={enabledBotSchedulesCount}
        runningBotSchedulesCount={runningBotSchedulesCount}
        stoppableCount={stoppableCount}
        desktopOpen={desktopOpen}
        rightPanelOpen={rightPanelOpen}
        hasRunningTasks={hasRunningTasks}
        onOpenSchedulesInspector={onOpenSchedulesInspector}
        onOpenStopAll={onOpenStopAll}
        onToggleDesktop={onToggleDesktop}
        onToggleRightPanel={onToggleRightPanel}
        open={moreMenuOpen}
        onOpenChange={onMoreMenuOpenChange}
      />
    </div>
  </header>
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
    <div className="bg-amber-500/10 border-b border-amber-500/20 px-3 sm:px-5 py-2 flex items-center justify-between text-xs text-amber-900 dark:text-amber-200 z-10 animate-in fade-in select-none gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
        <span className="truncate">
          智能体 <strong className="font-semibold">{botName}</strong> 等待审批
        </span>
      </div>
      <button
        type="button"
        onClick={() => onSelectBot(firstBotId)}
        className="text-amber-800 dark:text-amber-300 font-semibold hover:opacity-80 flex items-center gap-1 cursor-pointer text-xs shrink-0 whitespace-nowrap"
      >
        处理 →
      </button>
    </div>
  );
};
