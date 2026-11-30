import React from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronRight, Copy, FolderInput, Pencil, Pin, PinOff } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { BotConfig, BotGroup } from '../../types';

interface SidebarBotMenuProps {
  bot: BotConfig;
  groups: BotGroup[];
  onToggleBotPin: (botId: string, pinned: boolean) => Promise<void> | void;
  onEditBot: (bot: BotConfig) => void;
  onMoveBot: (botId: string, targetGroupId: string | null) => Promise<void>;
  onCloneBot: (bot: BotConfig) => void;
  dataActions: React.ReactNode;
}

export const SidebarBotMenu: React.FC<SidebarBotMenuProps> = ({
  bot,
  groups,
  onToggleBotPin,
  onEditBot,
  onMoveBot,
  onCloneBot,
  dataActions,
}) => (
  <>
    <DropdownMenu.Item
      onClick={() => void onToggleBotPin(bot.id, !bot.pinned)}
      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
    >
      {bot.pinned ? (
        <>
          <PinOff className="w-3.5 h-3.5 text-amber-500" />
          <span>取消置顶</span>
        </>
      ) : (
        <>
          <Pin className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>置顶</span>
        </>
      )}
    </DropdownMenu.Item>

    <DropdownMenu.Item
      onClick={() => onEditBot(bot)}
      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
    >
      <Pencil className="w-3.5 h-3.5 text-[var(--text-muted)]" />
      <span>编辑</span>
    </DropdownMenu.Item>

    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none">
        <div className="flex items-center gap-2">
          <FolderInput className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <span>移动到文件夹</span>
        </div>
        <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
      </DropdownMenu.SubTrigger>

      <DropdownMenu.Portal>
        <DropdownMenu.SubContent
          sideOffset={6}
          className="w-44 bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-lg)] shadow-lg border border-[var(--border-subtle)] p-1.5 z-50 text-xs data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out data-[state=closed]:pointer-events-none outline-none select-none"
        >
          <DropdownMenu.Item
            onClick={() => onMoveBot(bot.id, null)}
            className={cn(
              'flex items-center px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] outline-none',
              !bot.group
                ? 'font-semibold text-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            未分组
          </DropdownMenu.Item>

          {groups.map((g) => (
            <DropdownMenu.Item
              key={g.id}
              onClick={() => onMoveBot(bot.id, g.id)}
              className={cn(
                'flex items-center px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] outline-none truncate',
                bot.group === g.id
                  ? 'font-semibold text-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              {g.name}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>

    <DropdownMenu.Item
      onClick={() => onCloneBot(bot)}
      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] cursor-pointer hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none"
    >
      <Copy className="w-3.5 h-3.5 text-[var(--text-muted)]" />
      <span>克隆智能体</span>
    </DropdownMenu.Item>

    {dataActions}
  </>
);
