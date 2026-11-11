import React from 'react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { BotConfig } from '../../types';
import { MessageSquareText } from 'lucide-react';
import { Hint } from '../../components/Tooltip';

interface BotHandoffBannerProps {
  targetBot?: BotConfig;
  onClick?: () => void;
}

export const BotHandoffBanner: React.FC<BotHandoffBannerProps> = ({
  targetBot,
  onClick,
}) => {
  // Only ever show a name we can actually resolve. Inventing one ("协作智能体"/"未知智能体") made
  // the user think a fourth bot existed, so an unresolved target degrades to a neutral label.
  const displayName = targetBot?.name;

  return (
    <div className="flex items-center justify-center my-3 select-none animate-in fade-in">
      <Hint label="点击查看传话与协作记录">
        <button
          type="button"
          onClick={onClick}
          className="group inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-[#f0f0f2]/90 hover:bg-[#e8e8eb] border border-zinc-200/70 text-xs text-zinc-500 shadow-2xs transition-all cursor-pointer"
        >
          <span className="font-normal text-[11.5px] text-zinc-400">
            {displayName ? '已发消息给' : '协作任务'}
          </span>

          {displayName && (
            <div className="inline-flex items-center gap-1 font-semibold text-zinc-800">
              <BotAvatarIcon
                name={displayName}
                avatar={targetBot?.avatar}
                size="xs"
              />
              <span className="group-hover:text-emerald-700 transition-colors">
                {displayName}
              </span>
            </div>
          )}

          <MessageSquareText className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors ml-0.5 opacity-60 group-hover:opacity-100" />
        </button>
      </Hint>
    </div>
  );
};
