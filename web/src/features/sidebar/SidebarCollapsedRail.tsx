import React from 'react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { Hint } from '../../components/Tooltip';
import { cn } from '../../lib/utils';
import type { BotConfig } from '../../types';
import { botStatusOf, isBotCurrentlyActive, unreadOfBot } from './sidebarHelpers';
import { useI18n } from '../../lib/i18n';

interface SidebarCollapsedRailProps {
  bots: BotConfig[];
  activeBotId: string | null;
  isLiveRunning: boolean;
  runningBotIds: Set<string>;
  botStatuses: Record<string, string>;
  unreadByBot: Record<string, number>;
  onSelectBot: (botId: string) => void;
}

export const SidebarCollapsedRail: React.FC<SidebarCollapsedRailProps> = ({
  bots,
  activeBotId,
  isLiveRunning,
  runningBotIds,
  botStatuses,
  unreadByBot,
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
      const status = botStatusOf(unread, running, botStatuses[bot.id] === 'waiting');
      return (
        <Hint key={bot.id} label={status === 'waiting' ? t('sidebar.collapsed.waiting', { name: bot.name }) : bot.name} side="right">
          <button
            type="button"
            onClick={() => onSelectBot(bot.id)}
            aria-label={bot.name}
            className={cn(
              'relative p-1.5 rounded-[var(--radius-md)] transition-all cursor-pointer border',
              isActive
                ? 'bg-[var(--bg-elevated)] border-[var(--border-strong)] shadow-xs'
                : 'border-transparent hover:bg-[var(--bg-hover)]',
            )}
          >
            <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="md" />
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
