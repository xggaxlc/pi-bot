import React from 'react';
import { Activity, Inbox, LayoutGrid, ShieldAlert } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import type { BotConfig } from '../../types';
import { botStatusOf, formatUnreadCount, isBotCurrentlyActive, unreadOfBot } from './sidebarHelpers';
import { rawUnreadOf, type SidebarViewMode } from './sidebarActivity';
import { useI18n } from '../../lib/i18n';

const EMPTY_PENDING_APPROVALS: ReadonlyMap<string, number> = new Map();

interface SidebarCollapsedRailProps {
  bots: BotConfig[];
  activeBotId: string | null;
  isLiveRunning: boolean;
  runningBotIds: Set<string>;
  botStatuses: Record<string, string>;
  unreadByBot: Record<string, number>;
  pendingApprovalsByBotId?: ReadonlyMap<string, number>;
  onSelectBot: (botId: string) => void;
  viewMode?: SidebarViewMode;
  onChangeViewMode?: (mode: SidebarViewMode) => void;
  attentionCount?: number;
  runningCount?: number;
}

export const SidebarCollapsedRail: React.FC<SidebarCollapsedRailProps> = ({
  bots,
  activeBotId,
  isLiveRunning,
  runningBotIds,
  botStatuses,
  unreadByBot,
  pendingApprovalsByBotId = EMPTY_PENDING_APPROVALS,
  onSelectBot,
  viewMode = 'all',
  onChangeViewMode,
  attentionCount = 0,
  runningCount = 0,
}) => {
  const { t } = useI18n();
  const toggleHint =
    viewMode === 'activity'
      ? t('sidebar.view.switchToAll')
      : attentionCount > 0
        ? t('sidebar.view.activityTitleAttention', { count: attentionCount })
        : runningCount > 0
          ? t('sidebar.view.activityTitleRunning', { count: runningCount })
          : t('sidebar.view.switchToActivity');
  return (
  <div className="hidden md:flex flex-1 flex-col items-center gap-2 overflow-y-auto py-3 px-2">
    {onChangeViewMode && (
      <Hint label={toggleHint} side="right">
        <button
          type="button"
          data-collapsed-view-toggle={viewMode}
          aria-pressed={viewMode === 'activity'}
          onClick={() => onChangeViewMode(viewMode === 'activity' ? 'all' : 'activity')}
          aria-label={toggleHint}
          className={cn(
            'relative mb-1 flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] border outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] transition-colors cursor-pointer shrink-0',
            viewMode === 'activity'
              ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] text-[var(--text-primary)] shadow-xs'
              : 'border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          {viewMode === 'activity' ? <Activity className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />}
          {viewMode === 'all' && attentionCount > 0 && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-[var(--bg-sidebar,var(--bg-surface))]"
            />
          )}
          {viewMode === 'all' && attentionCount === 0 && runningCount > 0 && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-500 motion-safe:animate-pulse ring-2 ring-[var(--bg-sidebar,var(--bg-surface))]"
            />
          )}
        </button>
      </Hint>
    )}
    {viewMode === 'activity' && bots.length === 0 && onChangeViewMode && (
      <Hint label={t('sidebar.activity.backToAll')} side="right">
        <button
          type="button"
          onClick={() => onChangeViewMode('all')}
          aria-label={t('sidebar.activity.backToAll')}
          className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] transition-colors cursor-pointer"
        >
          <Inbox className="h-4 w-4" />
        </button>
      </Hint>
    )}
    {bots.map((bot) => {
      const isActive = bot.id === activeBotId;
      const running = isBotCurrentlyActive(
        bot.id,
        activeBotId,
        isLiveRunning,
        runningBotIds,
        botStatuses,
      );
      const unread =
        viewMode === 'activity'
          ? rawUnreadOf(bot.id, unreadByBot)
          : unreadOfBot(bot.id, unreadByBot, activeBotId);
      const pendingApprovals = Math.max(0, Math.floor(pendingApprovalsByBotId.get(bot.id) ?? 0));
      const status = botStatusOf(unread, running, botStatuses[bot.id] === 'waiting');
      // 角落徽标只留一个：待审批优先于未读；完整含义放进 Hint 与按钮 aria-label
      const unreadLabel = t('sidebar.row.unread', { count: formatUnreadCount(unread) });
      const approvalLabel = t('sidebar.row.pendingApproval');
      const badgeLabel =
        pendingApprovals > 0
          ? unread > 0 ? `${approvalLabel} · ${unreadLabel}` : approvalLabel
          : unread > 0 ? unreadLabel : '';
      const hintLabel = badgeLabel
        ? `${bot.name} · ${badgeLabel}`
        : status === 'waiting'
          ? t('sidebar.collapsed.waiting', { name: bot.name })
          : bot.name;
      return (
        <Hint key={bot.id} label={hintLabel} side="right">
          <button
            type="button"
            onClick={() => onSelectBot(bot.id)}
            aria-label={hintLabel}
            className={cn(
              'relative flex items-center justify-center p-1.5 rounded-[var(--radius-md)] transition-all cursor-pointer border',
              isActive
                ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] shadow-xs'
                : 'border-transparent hover:bg-[var(--bg-hover)]',
            )}
          >
            <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" status={status} />
            {pendingApprovals > 0 ? (
              <span
                aria-hidden="true"
                data-collapsed-badge="approval"
                className={cn(
                  'absolute -top-1.5 -right-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full p-0 ring-2',
                  'bg-[var(--bg-elevated,var(--bg-surface))] text-amber-700 dark:text-amber-300 border border-amber-500/40 shadow-xs',
                  isActive ? 'ring-[var(--bg-elevated)]' : 'ring-[var(--bg-sidebar,var(--bg-surface))]',
                )}
              >
                <ShieldAlert className="h-3 w-3 shrink-0" />
              </span>
            ) : unread > 0 ? (
              <span
                aria-hidden="true"
                data-collapsed-badge="unread"
                className={cn(
                  'absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-semibold leading-none text-white tabular-nums ring-2',
                  isActive ? 'ring-[var(--bg-elevated)]' : 'ring-[var(--bg-sidebar,var(--bg-surface))]',
                )}
              >
                {formatUnreadCount(unread)}
              </span>
            ) : null}
            {status !== 'idle' && (
              <span
                aria-hidden="true"
                className={cn(
                  'absolute bottom-1 right-1 h-2.5 w-2.5 rounded-full ring-2',
                  isActive ? 'ring-[var(--bg-elevated)]' : 'ring-[var(--bg-sidebar,var(--bg-surface))]',
                  status === 'running' ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500',
                )}
              />
            )}
          </button>
        </Hint>
      );
    })}
  </div>
  );
};
