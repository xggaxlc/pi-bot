import React from 'react';
import { BotAvatarIcon } from './BotAvatarIcon';
import { BotConfig, TeamTask } from '../types';
import { MessageSquareText } from 'lucide-react';

interface BotHandoffBannerProps {
  targetBot?: BotConfig;
  targetBotName: string;
  task?: TeamTask;
  onClick?: () => void;
}

export const BotHandoffBanner: React.FC<BotHandoffBannerProps> = ({
  targetBot,
  targetBotName,
  task,
  onClick,
}) => {
  return (
    <div className="flex items-center justify-center my-3 select-none animate-in fade-in">
      <button
        type="button"
        onClick={onClick}
        className="group inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-[#f0f0f2]/90 hover:bg-[#e8e8eb] border border-zinc-200/70 text-xs text-zinc-500 shadow-2xs transition-all cursor-pointer"
        title="点击查看传话与协作记录"
      >
        <span className="font-normal text-[11.5px] text-zinc-400">已发消息给</span>

        <div className="inline-flex items-center gap-1 font-semibold text-zinc-800">
          <BotAvatarIcon
            name={targetBot?.name || targetBotName}
            avatar={targetBot?.avatar}
            size="xs"
          />
          <span className="group-hover:text-emerald-700 transition-colors">
            {targetBot?.name || targetBotName}
          </span>
        </div>

        <MessageSquareText className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors ml-0.5 opacity-60 group-hover:opacity-100" />
      </button>
    </div>
  );
};
