import React from 'react';
import { Pencil } from 'lucide-react';
import { useSlice } from '../store/useStore';
import type { BotConfig } from '../types';
import { useI18n, type UiLocale } from '../lib/i18n';
import { KeyedSlot, useKeyedSlotEntries, type PluginTabLabel } from '../plugins';
import { DialogShell } from '../ui/DialogShell';
import { Button } from '../ui/Button';
import { BasicInfoTab } from '../features/bot-editor/BasicInfoTab';
import { PersonaMemoryTab } from '../features/bot-editor/PersonaMemoryTab';
import { RuntimeModelTab } from '../features/bot-editor/RuntimeModelTab';
import { SecuritySkillsTab } from '../features/bot-editor/SecuritySkillsTab';
import {
  EDIT_BOT_TABS,
  type BotCodemodeChoice,
  buildBotCodemodePluginsPatch,
  readBotCodemodeChoice,
  useEditBotForm,
} from '../features/bot-editor/useEditBotForm';

export { type BotCodemodeChoice, readBotCodemodeChoice, buildBotCodemodePluginsPatch };

/** Plugin tab labels may depend on the active UI locale (e.g. Feishu: 飞书 / 飛書 / Feishu). */
function resolvePluginTabLabel(
  value: PluginTabLabel | undefined,
  locale: UiLocale,
  fallback: string,
): string {
  const resolved = typeof value === 'function' ? value(locale) : value;
  return resolved || fallback;
}

interface EditBotModalProps {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
  onOpenMemory?: (bot: BotConfig) => Promise<void> | void;
  memoryRefreshSeq?: number;
}

export const EditBotModal: React.FC<EditBotModalProps> = ({
  bot,
  open,
  onOpenChange,
  onSaved,
  onOpenMemory,
  memoryRefreshSeq = 0,
}) => {
  const { t, locale } = useI18n();
  const form = useEditBotForm({ bot, open, onOpenChange, onSaved, memoryRefreshSeq });
  const pluginTabs = useKeyedSlotEntries('bot.settings.tab', undefined, bot?.id);
  const pluginTabRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});
  const [activePluginTabId, setActivePluginTabId] = React.useState<string | null>(null);
  const activePluginTab = activePluginTabId
    ? pluginTabs.find((item) => (item.key ?? item.meta?.id ?? item.id) === activePluginTabId) ?? null
    : null;
  const activePluginTabKey = activePluginTab
    ? activePluginTab.key ?? activePluginTab.meta?.id ?? activePluginTab.id
    : null;
  React.useEffect(() => {
    if (!open) setActivePluginTabId(null);
  }, [open, bot?.id]);
  const totalTabCount = EDIT_BOT_TABS.length + pluginTabs.length;
  const handleTabBarKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (totalTabCount === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % totalTabCount;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + totalTabCount) % totalTabCount;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = totalTabCount - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    if (nextIndex < EDIT_BOT_TABS.length) {
      const nextTab = EDIT_BOT_TABS[nextIndex]!.id;
      setActivePluginTabId(null);
      form.setActiveTab(nextTab);
      form.tabRefs.current[nextTab]?.focus();
      return;
    }
    const pluginItem = pluginTabs[nextIndex - EDIT_BOT_TABS.length];
    if (!pluginItem) return;
    const nextPluginTabId = pluginItem.key ?? pluginItem.meta?.id ?? pluginItem.id;
    setActivePluginTabId(nextPluginTabId);
    pluginTabRefs.current[nextPluginTabId]?.focus();
  };
  const models = useSlice((state) => state.session.models);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const boundAcp = bot?.acpAgentId ? acpAgents.find((agent) => agent.id === bot.acpAgentId) : undefined;

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-[44rem]"
      contentClassName="sm:w-[min(92vw,44rem)] sm:h-[min(86dvh,600px)] flex flex-col overflow-hidden overscroll-contain max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:h-[88dvh] max-sm:max-h-[92dvh] max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      headerClassName="max-sm:px-4 max-sm:py-3"
      bodyClassName="max-sm:px-4 max-sm:py-3.5"
      footerClassName="max-sm:px-4 max-sm:py-3 max-sm:rounded-b-none max-sm:pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]"
      title={
        <span className="flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-primary)]">
            <Pencil className="w-3.5 h-3.5" />
          </span>
          <span>{t('dialogs.editBot.title')}</span>
        </span>
      }
      description={<span id="edit-bot-description">{t('dialogs.editBot.desc')}</span>}
      subheader={
        <div className="px-4 sm:px-5 py-2 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_70%,transparent)]">
          <div
            role="tablist"
            aria-label={t('dialogs.editBot.tabsAria')}
            className="flex items-center gap-0.5 sm:gap-1 p-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]"
          >
            {EDIT_BOT_TABS.map((item, idx) => {
              const Icon = item.icon;
              const selected = !activePluginTab && form.activeTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    form.tabRefs.current[item.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`edit-bot-tab-${item.id}`}
                  aria-selected={selected}
                  aria-controls={`edit-bot-panel-${item.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => {
                    setActivePluginTabId(null);
                    form.setActiveTab(item.id);
                  }}
                  onKeyDown={(e) => handleTabBarKeyDown(e, idx)}
                  className={`flex-auto inline-flex items-center justify-center gap-1 min-w-0 min-h-8 sm:min-h-7 px-1 sm:px-2 py-1 rounded-[calc(var(--radius-md)-2px)] text-[11px] sm:text-xs font-medium whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] ${
                    selected
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                  }`}
                >
                  <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />
                  <span className="sm:hidden truncate">{t(item.shortLabelKey)}</span>
                  <span className="hidden sm:inline truncate">{t(item.labelKey)}</span>
                  {item.id === 'security' && form.skills && form.skills.counts.private > 0 && (
                    <span className="hidden sm:inline-flex items-center justify-center rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0 text-[10px] font-mono text-[var(--text-secondary)]">
                      {form.skills.counts.private}
                    </span>
                  )}
                </button>
              );
            })}
            {pluginTabs.map((item, pluginIdx) => {
              const tabId = item.key ?? item.meta?.id ?? item.id;
              const label = resolvePluginTabLabel(item.meta?.label, locale, tabId);
              const shortLabel = resolvePluginTabLabel(item.meta?.shortLabel, locale, label);
              const Icon = item.meta?.icon;
              const selected = activePluginTabKey === tabId;
              return (
                <button
                  key={`plugin-${tabId}`}
                  ref={(el) => {
                    pluginTabRefs.current[tabId] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`edit-bot-tab-plugin-${tabId}`}
                  aria-selected={selected}
                  aria-controls={`edit-bot-panel-plugin-${tabId}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActivePluginTabId(tabId)}
                  onKeyDown={(e) => handleTabBarKeyDown(e, EDIT_BOT_TABS.length + pluginIdx)}
                  className={`flex-auto inline-flex items-center justify-center gap-1 min-w-0 min-h-8 sm:min-h-7 px-1 sm:px-2 py-1 rounded-[calc(var(--radius-md)-2px)] text-[11px] sm:text-xs font-medium whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] ${
                    selected
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                  }`}
                >
                  {Icon && <Icon className="hidden sm:inline-block w-3.5 h-3.5 shrink-0" />}
                  <span className="sm:hidden truncate">{shortLabel}</span>
                  <span className="hidden sm:inline truncate">{label}</span>
                </button>
              );
            })}
          </div>
        </div>
      }
      footer={
        activePluginTab ? (
          <div className="w-full flex flex-wrap items-center justify-between gap-2">
            {form.isDirty ? (
              <p role="status" className="text-[11px] text-amber-700 dark:text-amber-300 leading-snug">
                {t('dialogs.editBot.unsavedOtherTabs')}
              </p>
            ) : (
              <span />
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              {t('common.close')}
            </Button>
          </div>
        ) : (
          <div className="w-full space-y-2">
            {form.error && (
              <p role="alert" className="text-[11.5px] text-rose-600 dark:text-rose-400 leading-snug">
                {form.error}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onOpenChange(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                form="edit-bot-form"
                variant="primary"
                size="sm"
                loading={form.saving}
                disabled={form.loading}
              >
                {form.saving ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </div>
        )
      }
    >
      <form id="edit-bot-form" noValidate onSubmit={form.handleSubmit} hidden={Boolean(activePluginTab)} className={activePluginTab ? 'hidden' : 'text-xs pb-2'}>
        {form.loading ? (
          <p className="py-12 text-center text-[var(--text-muted)]">{t('dialogs.editBot.loading')}</p>
        ) : (
          <>
            <BasicInfoTab
              active={form.activeTab === 'basic'}
              botId={bot?.id ?? ''}
              name={form.name}
              onNameChange={form.setName}
              icon={form.icon}
              onChangeIcon={form.setIcon}
              color={form.color}
              onChangeColor={form.setColor}
              effectiveCwd={form.effectiveCwd}
            />

            <PersonaMemoryTab
              active={form.activeTab === 'persona'}
              bot={bot}
              soul={form.soul}
              onSoulChange={form.setSoul}
              soulDisabled={!form.detailLoaded}
              detailLoadFailed={form.detailLoadFailed}
              memoryUsed={form.memoryUsed}
              memoryLimit={form.memoryLimit}
              openingMemory={form.openingMemory}
              setOpeningMemory={form.setOpeningMemory}
              onOpenMemory={onOpenMemory}
              onError={form.setError}
            />

            <RuntimeModelTab
              active={form.activeTab === 'runtime'}
              bot={bot}
              models={models}
              globalModel={form.globalModel}
              fallbackDraft={form.fallbackDraft}
              fallbackError={form.fallbackError}
              onFallbackChange={(next) => {
                form.setFallbackDraft(next);
                if (form.fallbackError) form.setFallbackError('');
              }}
              concurrencyDraft={form.concurrencyDraft}
              onConcurrencyChange={form.setConcurrencyDraft}
              settingsLoadFailed={form.settingsLoadFailed}
              globalConcurrency={form.globalConcurrency}
              globalShowThinking={form.globalShowThinking}
              showThinkingDraft={form.showThinkingDraft}
              onShowThinkingChange={form.setShowThinkingDraft}
              globalShowTools={form.globalShowTools}
              showToolsDraft={form.showToolsDraft}
              onShowToolsChange={form.setShowToolsDraft}
              globalCodemodeEnabled={form.globalCodemodeEnabled}
              codemodeDraft={form.codemodeDraft}
              onCodemodeChange={form.setCodemodeDraft}
            />

            <SecuritySkillsTab
              active={form.activeTab === 'security'}
              modalOpen={open}
              botId={bot?.id ?? null}
              securityPreset={form.securityPreset}
              onSecurityPresetChange={form.setSecurityPreset}
              securityRules={form.securityRules}
              onSecurityRulesChange={form.setSecurityRules}
              globalSecurityPreset={form.globalSecurityPreset}
              acpAgentId={bot?.acpAgentId ?? null}
              acpPermissionMode={boundAcp?.permissionMode ?? null}
              skills={form.skills}
              skillsLoading={form.skillsLoading}
              skillsError={form.skillsError}
              onRetrySkills={() => form.setSkillsReload((n) => n + 1)}
            />
          </>
        )}
      </form>
      {pluginTabs.map((item) => {
        const tabId = item.key ?? item.meta?.id ?? item.id;
        const selected = activePluginTabKey === tabId;
        return (
          <div
            key={`plugin-panel-${bot?.id ?? 'none'}-${tabId}`}
            role="tabpanel"
            id={`edit-bot-panel-plugin-${tabId}`}
            aria-labelledby={`edit-bot-tab-plugin-${tabId}`}
            hidden={!selected}
            className={selected ? 'text-xs pb-2' : 'hidden'}
          >
            <KeyedSlot
              name="bot.settings.tab"
              slotKey={item.key ?? tabId}
              botId={bot?.id}
              slotProps={{ bot, active: selected, modalOpen: open }}
            />
          </div>
        );
      })}
    </DialogShell>
  );
};
