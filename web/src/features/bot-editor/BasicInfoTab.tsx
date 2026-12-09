import React from 'react';
import { Palette } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { AvatarColorPicker } from '../../components/AvatarColorPicker';
import { CopyPath } from '../settings/SkillRow';

interface BasicInfoTabProps {
  active: boolean;
  botId: string;
  name: string;
  onNameChange: (name: string) => void;
  icon: string;
  onChangeIcon: (icon: string) => void;
  color: string;
  onChangeColor: (color: string) => void;
  /** 后端 `resolveCwd` 的返回值：永远是 Bot 自己的私有工作区 `bots/<id>/home`。 */
  effectiveCwd: string;
}

export const BasicInfoTab: React.FC<BasicInfoTabProps> = ({
  active,
  botId,
  name,
  onNameChange,
  icon,
  onChangeIcon,
  color,
  onChangeColor,
  effectiveCwd,
}) => {
  const { t } = useI18n();
  return (
  <div
    role="tabpanel"
    id="edit-bot-panel-basic"
    aria-labelledby="edit-bot-tab-basic"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    <div className="grid grid-cols-1 sm:grid-cols-[1fr_11.5rem] gap-3">
      <div>
        <label htmlFor="edit-bot-name" className="block font-medium text-[var(--text-primary)] mb-1">
          {t('dialogs.botEditor.nameLabel')}
        </label>
        <input
          id="edit-bot-name"
          name="name"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          maxLength={80}
          aria-required="true"
          autoFocus
          autoComplete="off"
          className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors"
        />
      </div>

      <div>
        <label htmlFor="edit-bot-id" className="block font-medium text-[var(--text-primary)] mb-1">
          ID
        </label>
        <input
          id="edit-bot-id"
          name="id"
          value={botId}
          readOnly
          spellCheck={false}
          autoCapitalize="off"
          className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-xs font-mono text-[var(--text-muted)]"
        />
      </div>
    </div>

    {/* 头像与主题色 */}
    <div>
      <label className="block font-medium text-[var(--text-primary)] mb-1 flex items-center gap-1.5">
        <Palette className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>{t('dialogs.botEditor.avatarColor')}</span>
      </label>
      <AvatarColorPicker
        icon={icon}
        color={color}
        botName={name}
        onChangeIcon={onChangeIcon}
        onChangeColor={onChangeColor}
      />
    </div>

    <div>
      <label className="block font-medium text-[var(--text-primary)] mb-1">{t('dialogs.botEditor.workspace')}</label>
      {effectiveCwd && (
        <div
          data-ui="bot-workspace-readonly"
          className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] min-w-0"
        >
          <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
            {t('dialogs.botEditor.activeCwd')} <code className="font-mono text-[var(--text-primary)]">{effectiveCwd}</code>
          </span>
          <CopyPath value={effectiveCwd} className="max-w-[45%] shrink-0" />
        </div>
      )}
      <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
        {t('dialogs.botEditor.workspaceHint')}
      </p>
    </div>
  </div>
  );
};
