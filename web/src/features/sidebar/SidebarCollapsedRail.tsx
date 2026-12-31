import React from 'react';
import { ShieldAlert } from 'lucide-react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import type { BotConfig } from '../../types';
import { botStatusOf, formatUnreadCount, isBotCurrentlyActive, unreadOfBot } from './sidebarHelpers';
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
}) => {
  const { t } = useI18n();
  return (
  <div className="hidden md:flex flex-1 flex-col items-center gap-2 overflow-y-auto py-3 px-2">
    {bots.map((bot) => {
      const isActive = bot.id === activeBotId;
      const running = isBotCurrentlyActive(
        bot.id,
        activeBotId,
        isLiveRunning,
        runningBotIds,
        botStatuses,
      );
      const unread = unreadOfBot(bot.id, unreadByBot, activeBotId);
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
              'relative p-1.5 rounded-[var(--radius-md)] transition-all cursor-pointer border',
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
