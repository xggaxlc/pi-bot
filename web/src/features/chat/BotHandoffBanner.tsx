import React from 'react';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { BotConfig } from '../../types';
import { MessageSquareText } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { useI18n } from '../../lib/i18n';

interface BotHandoffBannerProps {
  targetBot?: BotConfig;
  onClick?: () => void;
}

export const BotHandoffBanner: React.FC<BotHandoffBannerProps> = ({
  targetBot,
  onClick,
}) => {
  const { t } = useI18n();
  // Only ever show a name we can actually resolve. Inventing one ("协作智能体"/"未知智能体") made
  // the user think a fourth bot existed, so an unresolved target degrades to a neutral label.
  const displayName = targetBot?.name;

  return (
    <div className="flex items-center justify-center my-3 select-none animate-in fade-in">
      <Hint label={t('chat.handoff.bannerHint')}>
        <button
          type="button"
          onClick={onClick}
          className="group inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-[var(--bg-surface-2)] hover:bg-[var(--bg-active)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] shadow-xs transition-colors cursor-pointer"
        >
          <span className="font-normal text-[11.5px] text-[var(--text-muted)]">
            {displayName ? t('chat.row.msgSentLead') : t('chat.handoff.bannerAnon')}
          </span>

          {displayName && (
            <div className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
              <BotAvatarIcon
                name={displayName}
                avatar={targetBot?.avatar}
                size="xs"
              />
              <span className="group-hover:text-[var(--accent-brand)] transition-colors">
                {displayName}
              </span>
            </div>
          )}

          <MessageSquareText className="w-3 h-3 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors ml-0.5 opacity-70 group-hover:opacity-100" />
        </button>
      </Hint>
    </div>
  );
};
