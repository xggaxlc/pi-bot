import React from 'react';
import { Bot, Puzzle, Sparkles } from 'lucide-react';
import type { SkillEntry } from '../../../types';
import { usePresenceValue } from '../../../lib/usePresence';
import {
  skillSourceLabel,
  type SlashActionSpec,
  type SlashMenuItem,
} from '../../../lib/slashCommands';
import { useI18n } from '../../../lib/i18n';

export interface SlashActionContext {
  consume: () => void;
}

export interface SlashActionItem extends SlashActionSpec {
  icon: React.ReactNode;
  deferClear?: boolean;
  run: (ctx: SlashActionContext) => void;
}

export interface SlashCommandMenuProps {
  slashOpen: boolean;
  slashSkillEmpty: boolean;
  slashListboxId: string;
  hasSkillOptions: boolean;
  slashSkillsLoading: boolean;
  slashSkills: readonly SkillEntry[];
  filteredSlashItems: readonly SlashMenuItem<SlashActionItem>[];
  activeSlashIndex: number;
  slashOptionRefs: React.MutableRefObject<Array<HTMLButtonElement | null>>;
  onHoverIndex: (idx: number) => void;
  onPickItem: (item: SlashMenuItem<SlashActionItem>, trigger: 'enter' | 'tab' | 'click') => void;
}

export const SlashCommandMenu: React.FC<SlashCommandMenuProps> = ({
  slashOpen,
  slashSkillEmpty,
  slashListboxId,
  hasSkillOptions,
  slashSkillsLoading,
  slashSkills,
  filteredSlashItems,
  activeSlashIndex,
  slashOptionRefs,
  onHoverIndex,
  onPickItem,
}) => {
  const open = slashOpen || slashSkillEmpty;
  const snapshot = open
    ? {
        slashOpen,
        slashSkillEmpty,
        hasSkillOptions,
        slashSkillsLoading,
        slashSkillsLength: slashSkills.length,
        filteredSlashItems,
        activeSlashIndex,
      }
    : null;
  const { t } = useI18n();
  const { present, visible, value } = usePresenceValue(snapshot, 120);

  if (!present || !value) return null;

  return (
    <div
      id={visible && value.slashOpen ? slashListboxId : undefined}
      role={value.slashOpen ? 'listbox' : undefined}
      aria-label={t('chat.slash.title')}
      aria-hidden={!visible || undefined}
      data-side="top"
      data-testid="slash-command-menu"
      className={`absolute left-0 right-0 bottom-full mb-2 z-30 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-lg p-1.5 max-h-72 overflow-y-auto ${
        visible ? 'animate-popover-in' : 'animate-popover-out pointer-events-none'
      }`}
    >
      <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
        {value.hasSkillOptions
          ? t('chat.slash.skillsFooter')
          : t('chat.slash.commandsFooter')}
      </div>
      {value.slashSkillEmpty ? (
        <div data-testid="slash-command-empty" className="px-2.5 py-2 text-xs text-[var(--text-muted)]">
          {value.slashSkillsLoading
            ? t('chat.slash.loadingSkills')
            : value.slashSkillsLength === 0
              ? t('chat.slash.noSkills')
              : t('chat.slash.noMatchingSkills')}
        </div>
      ) : (
        value.filteredSlashItems.map((item, idx) => {
          const active = idx === value.activeSlashIndex;
          const icon =
            item.kind === 'action' ? (
              item.action.icon
            ) : item.kind === 'acp-agent' ? (
              <Bot className="w-3.5 h-3.5 text-[var(--accent-brand)]" />
            ) : item.kind === 'ext-command' ? (
              <Puzzle className="w-3.5 h-3.5 text-[var(--accent-brand)]" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            );
          return (
            <button
              key={item.key}
              id={`${slashListboxId}-opt-${idx}`}
              ref={
                visible
                  ? (el) => {
                      slashOptionRefs.current[idx] = el;
                    }
                  : undefined
              }
              type="button"
              role="option"
              aria-selected={active}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => onPickItem(item, 'click')}
              className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-md)] text-left transition-colors duration-75 cursor-pointer ${
                active
                  ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <span className="w-6 h-6 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center shrink-0">
                {icon}
              </span>
              <span className="font-mono text-xs font-medium text-[var(--text-primary)] shrink-0">
                {item.command}
              </span>
              {item.kind === 'skill' ? (
                <>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      item.skill.source === 'bot'
                        ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)]'
                        : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {skillSourceLabel(item.skill.source)}
                  </span>
                  {item.skill.hidden && (
                    <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                      {t('chat.slash.manualOnly')}
                    </span>
                  )}
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {item.skill.description || t('chat.slash.noDescription')}
                  </span>
                </>
              ) : item.kind === 'acp-agent' ? (
                <>
                  <span className="text-xs font-medium text-[var(--text-primary)] shrink-0">
                    {item.label}
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      item.needsAuth
                        ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                        : 'bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]'
                    }`}
                  >
                    {item.needsAuth ? t('chat.slash.needsAuth') : t('chat.slash.externalAcp')}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {item.description}
                  </span>
                </>
              ) : item.kind === 'ext-command' ? (
                <>
                  <span className="text-xs font-medium text-[var(--text-primary)] shrink-0">
                    {item.label}
                  </span>
                  <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]">
                    {item.extName}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {item.description}
                  </span>
                </>
              ) : (
                <>
                  <span className="text-xs font-medium text-[var(--text-primary)] shrink-0">
                    {item.label}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {item.description}
                  </span>
                </>
              )}
            </button>
          );
        })
      )}
    </div>
  );
};
