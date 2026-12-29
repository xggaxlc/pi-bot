import React from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { FallbackModelField } from '../../components/FallbackModelField';
import type { BotConfig, ModelInfo } from '../../types';
import { Surface } from '../../ui/Surface';
import { BOT_CONCURRENCY_MAX, BOT_CONCURRENCY_MIN, type BotCodemodeChoice } from './useEditBotForm';

interface RuntimeModelTabProps {
  active: boolean;
  bot: BotConfig | null;
  models?: readonly ModelInfo[];
  globalModel: string;
  fallbackDraft: string;
  fallbackError: string;
  onFallbackChange: (next: string) => void;
  concurrencyDraft: string;
  onConcurrencyChange: (next: string) => void;
  /** `GET /api/bots/:id/settings` 读取失败（#1002）：展示提示，未改动项保存时不提交。 */
  settingsLoadFailed: boolean;
  globalConcurrency: number;
  globalShowThinking: boolean;
  showThinkingDraft: 'inherit' | 'show' | 'hide';
  onShowThinkingChange: (next: 'inherit' | 'show' | 'hide') => void;
  globalShowTools: boolean;
  showToolsDraft: 'inherit' | 'show' | 'hide';
  onShowToolsChange: (next: 'inherit' | 'show' | 'hide') => void;
  globalCodemodeEnabled: boolean;
  codemodeDraft: BotCodemodeChoice;
  onCodemodeChange: (next: BotCodemodeChoice) => void;
}

export const RuntimeModelTab: React.FC<RuntimeModelTabProps> = ({
  active,
  bot,
  models,
  globalModel,
  fallbackDraft,
  fallbackError,
  onFallbackChange,
  concurrencyDraft,
  onConcurrencyChange,
  settingsLoadFailed,
  globalConcurrency,
  globalShowThinking,
  showThinkingDraft,
  onShowThinkingChange,
  globalShowTools,
  showToolsDraft,
  onShowToolsChange,
  globalCodemodeEnabled,
  codemodeDraft,
  onCodemodeChange,
}) => {
  const { t } = useI18n();
  return (
  <div
    role="tabpanel"
    id="edit-bot-panel-runtime"
    aria-labelledby="edit-bot-tab-runtime"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    {bot?.acpAgentId ? (
      <Surface variant="inset" className="px-3 py-2.5 text-[11px] text-[var(--text-secondary)] leading-relaxed space-y-1">
        <p className="font-medium text-[var(--text-primary)]">
          {t('dialogs.botEditor.acpDirectTitle', { id: bot.acpAgentId })}
        </p>
        <p className="text-[10.5px] text-[var(--text-muted)]">
          {t('dialogs.botEditor.acpDirectDesc')}
        </p>
      </Surface>
    ) : (
      <>
        <Surface variant="inset" className="px-3 py-2 text-[11px] text-[var(--text-secondary)] leading-relaxed">
          <p>
            {t('dialogs.botEditor.modelFollowGlobal', { model: globalModel || t('common.auto') })}{t('dialogs.botEditor.modelSwitchHint')}
            {bot?.model ? (
              <span className="block text-[10.5px] text-[var(--text-muted)]">
                {t('dialogs.botEditor.currentSessionModel', { provider: bot.model.provider, modelId: bot.model.modelId })}
              </span>
            ) : (
              <span className="block text-[10.5px] text-[var(--text-muted)]">{t('dialogs.botEditor.noSessionModel')}</span>
            )}
          </p>
        </Surface>

        <FallbackModelField
          value={fallbackDraft}
          models={models}
          error={fallbackError}
          onChange={onFallbackChange}
        />
      </>
    )}

    <div className="border-t border-[var(--border-subtle)] pt-3.5 space-y-3.5">
      {settingsLoadFailed && (
        <p role="status" className="text-[11px] text-amber-600 dark:text-amber-400 leading-snug">
          {t('dialogs.botEditor.settingsLoadFailed')}
        </p>
      )}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <label htmlFor="edit-bot-concurrency" className="font-medium text-[var(--text-primary)]">
            {t('dialogs.botEditor.concurrencyLabel')}
          </label>
          {concurrencyDraft !== '' && (
            <button
              type="button"
              onClick={() => onConcurrencyChange('')}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
            >
              {t('dialogs.botEditor.concurrencyReset', { val: globalConcurrency })}
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-[11rem_1fr] sm:items-center gap-1.5 sm:gap-3">
          <input
            id="edit-bot-concurrency"
            name="concurrency"
            type="number"
            min={BOT_CONCURRENCY_MIN}
            max={BOT_CONCURRENCY_MAX}
            step={1}
            value={concurrencyDraft}
            onChange={(e) => onConcurrencyChange(e.target.value)}
            placeholder={t('dialogs.botEditor.concurrencyPlaceholder', { val: globalConcurrency })}
            className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:text-[var(--text-muted)] transition-colors"
          />
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('dialogs.botEditor.concurrencyHint', { val: globalConcurrency })}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
            <label htmlFor="edit-bot-show-thinking" className="font-medium text-[var(--text-primary)]">
              {t('dialogs.botEditor.showThinking')}
            </label>
            {showThinkingDraft !== 'inherit' && (
              <button
                type="button"
                onClick={() => onShowThinkingChange('inherit')}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
              >
                {t('dialogs.botEditor.resetDefault', { val: globalShowThinking ? t('common.show') : t('common.hide') })}
              </button>
            )}
          </div>
          <div className="relative">
            <select
              id="edit-bot-show-thinking"
              value={showThinkingDraft}
              onChange={(e) => onShowThinkingChange(e.target.value as 'inherit' | 'show' | 'hide')}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">{t('dialogs.botEditor.followGlobalDefault', { val: globalShowThinking ? t('common.show') : t('common.hide') })}</option>
              <option value="show">{t('dialogs.botEditor.forceShowThinking')}</option>
              <option value="hide">{t('dialogs.botEditor.forceHideThinking')}</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('dialogs.botEditor.showThinkingHint')}
          </p>
        </div>

        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
            <label htmlFor="edit-bot-show-tools" className="font-medium text-[var(--text-primary)]">
              {t('dialogs.botEditor.showTools')}
            </label>
            {showToolsDraft !== 'inherit' && (
              <button
                type="button"
                onClick={() => onShowToolsChange('inherit')}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
              >
                {t('dialogs.botEditor.resetDefault', { val: globalShowTools ? t('common.show') : t('common.hide') })}
              </button>
            )}
          </div>
          <div className="relative">
            <select
              id="edit-bot-show-tools"
              value={showToolsDraft}
              onChange={(e) => onShowToolsChange(e.target.value as 'inherit' | 'show' | 'hide')}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">{t('dialogs.botEditor.followGlobalDefault', { val: globalShowTools ? t('common.show') : t('common.hide') })}</option>
              <option value="show">{t('dialogs.botEditor.forceShowTools')}</option>
              <option value="hide">{t('dialogs.botEditor.forceHideTools')}</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('dialogs.botEditor.showToolsHint')}
          </p>
        </div>
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
          <label htmlFor="edit-bot-codemode" className="font-medium text-[var(--text-primary)]">
            {t('dialogs.botEditor.codemodeLabel')}
          </label>
          {codemodeDraft !== 'inherit' && (
            <button
              type="button"
              onClick={() => onCodemodeChange('inherit')}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
            >
              {t('dialogs.botEditor.resetDefault', { val: globalCodemodeEnabled ? t('common.on') : t('common.off') })}
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-[15rem_1fr] sm:items-center gap-1.5 sm:gap-3">
          <div className="relative">
            <select
              id="edit-bot-codemode"
              value={codemodeDraft}
              onChange={(e) => onCodemodeChange(e.target.value as BotCodemodeChoice)}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">{t('dialogs.botEditor.followGlobalDefault', { val: globalCodemodeEnabled ? t('common.on') : t('common.off') })}</option>
              <option value="enable">{t('dialogs.botEditor.forceEnable')}</option>
              <option value="disable">{t('dialogs.botEditor.forceDisable')}</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('dialogs.botEditor.codemodeHint')}
          </p>
        </div>
      </div>
    </div>
  </div>
  );
};
