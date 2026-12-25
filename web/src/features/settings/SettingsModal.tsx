import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useKeyedSlotEntries } from '../../plugins';
import type { BotConfig, BotTemplateSummary, CompactionPolicy } from '../../types';
import { useI18n } from '../../lib/i18n';
import { usePresence } from '../../lib/usePresence';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { TABS, TAB_GROUPS, type TabId } from './modal/tabs';
import { useSettingsForm } from './modal/useSettingsForm';
import { SettingsTabContent } from './modal/SettingsTabContent';
import { SettingsFooter } from './modal/SettingsFooter';

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: TabId;
  /** 用来给「模型窗口」提示挑一个模型；缺省则只显示阈值本身。 */
  activeBot?: BotConfig | null;
  /** 过渡期保留：只在 `/api/bots` 取不到时兜底。 */
  allBots?: BotConfig[];
  availableModels?: Array<{ id: string; name: string; provider: string }>;
  compaction?: CompactionPolicy;
  onSaveCompaction?: (policy: CompactionPolicy) => Promise<void>;
  onUpdateBot?: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  /** 模板列表（`bootstrap.templates`）：由 App 传下来，删/改名后由 `onTemplatesChanged` 重拉。 */
  templates?: BotTemplateSummary[];
  onTemplatesChanged?: () => void | Promise<void>;
  /** 厂商凭证/模型变动后触发全局刷新模型列表。 */
  onProvidersChanged?: () => void | Promise<void>;
  /** 「用此模板建 Bot」：关掉设置、打开建 Bot 弹窗并预选模板（上一级负责）。 */
  onUseTemplate?: (template: BotTemplateSummary) => void;
  /** 页签变了（W-f PR3）：App 用它把当前页签写进 store → hash。 */
  onTabChange?: (tab: TabId) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onOpenChange,
  initialTab,
  activeBot,
  allBots,
  templates = [],
  onTemplatesChanged,
  onProvidersChanged,
  onUseTemplate,
  onTabChange,
}) => {
  const { t } = useI18n();
  const { present, visible } = usePresence(open, 150);
  const form = useSettingsForm({ open, initialTab, activeBot, allBots, onTabChange });
  const { tab, setTab } = form;
  const pluginTabs = useKeyedSlotEntries('app.settings.tab');
  const [activePluginTabId, setActivePluginTabId] = React.useState<string | null>(null);
  const activePluginTab = activePluginTabId
    ? pluginTabs.find((item) => item.key === activePluginTabId) ?? null
    : null;
  React.useEffect(() => {
    if (!open) setActivePluginTabId(null);
  }, [open]);
  const selectBuiltinTab = (nextTab: TabId) => {
    setActivePluginTabId(null);
    setTab(nextTab);
  };
  const activeTabMeta = TABS.find((t) => t.id === tab);
  const activeTabLabel = activePluginTab
    ? activePluginTab.meta?.label || activePluginTab.key || t('settings.title')
    : activeTabMeta
      ? t(activeTabMeta.labelKey)
      : t('settings.title');
  const tabById = new Map(TABS.map((item) => [item.id, item]));
  const activeGroup =
    TAB_GROUPS.find((group) => group.tabIds.includes(tab)) ?? TAB_GROUPS[0];
  const showFooter =
    form.dirty || form.saving || form.saved || Boolean(form.error) || Boolean(form.retentionConfirm);
  const currentTabDirty = !activePluginTab && form.dirtyTabs.has(tab);
  const otherDirtyTabLabels = [...form.dirtyTabs]
    .filter((id) => activePluginTab !== null || id !== tab)
    .map((id) => {
      const meta = tabById.get(id);
      return meta ? t(meta.labelKey) : id;
    });
  const activeGroupBtnRef = React.useRef<HTMLButtonElement>(null);
  const activeChipBtnRef = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    activeGroupBtnRef.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    activeChipBtnRef.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [tab, present, visible]);

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          onCloseAutoFocus={(event) => {
            if (form.handoffRef.current) {
              form.handoffRef.current = false;
              event.preventDefault();
            }
          }}
          className="fixed inset-0 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 w-full h-[100dvh] sm:w-[min(96vw,1080px)] sm:h-[min(92dvh,840px)] bg-[var(--bg-surface)] text-[var(--text-primary)] sm:rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 flex flex-col sm:flex-row overflow-hidden sm:border sm:border-[var(--border-subtle)] outline-none overscroll-contain data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          {/* Left rail (mobile: compact top bar; desktop: full-height tinted sidebar aligned at h-12) */}
          <div className="flex-shrink-0 sm:w-[224px] sm:flex sm:flex-col sm:border-r sm:border-[var(--border-subtle)] sm:bg-[var(--bg-sidebar,var(--bg-surface))]">
            <div className="flex items-center justify-between h-auto sm:h-12 px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] sm:pt-0 pb-3 sm:pb-0 border-b border-[var(--border-subtle)] max-sm:bg-[var(--bg-surface)] flex-shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <Dialog.Title className="text-[13.5px] font-semibold text-[var(--text-primary)] tracking-tight leading-none flex items-center gap-2 min-w-0">
                  <span className="shrink-0">{t('settings.title')}</span>
                  <span className="sm:hidden text-[var(--text-muted)] font-normal truncate">/ {activeTabLabel}</span>
                </Dialog.Title>
                <Dialog.Description className="sr-only">
                  {t('settings.desc')}
                </Dialog.Description>
              </div>

              <Dialog.Close asChild>
                <button
                  type="button"
                  className="sm:hidden rounded-[var(--radius-sm)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  aria-label={t('settings.closeAria')}
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>

            {/* Mobile: group segments + in-group chips (P1-3) */}
            <div className="sm:hidden flex-shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] select-none">
              <nav aria-label={t('settings.tabs.groupAria')} className="relative">
                <div
                  className="flex items-stretch gap-1 px-3 pt-1.5 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {TAB_GROUPS.map((group) => {
                    const current = group === activeGroup;
                    return (
                      <button
                        key={t(group.titleKey)}
                        ref={current ? activeGroupBtnRef : undefined}
                        type="button"
                        aria-current={current ? 'true' : undefined}
                        onClick={() => {
                          if (!activePluginTab && group.tabIds.includes(tab)) return;
                          const first = group.tabIds[0];
                          if (first) selectBuiltinTab(first);
                        }}
                        className={`relative min-h-8 px-2.5 text-[11.5px] font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] ${
                          current
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                        }`}
                      >
                        {t(group.titleKey)}
                        <span
                          aria-hidden="true"
                          className={`absolute left-2.5 right-2.5 bottom-0 h-0.5 rounded-full transition-colors ${
                            current ? 'bg-[var(--accent-brand)]' : 'bg-transparent'
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 w-4 bg-gradient-to-r from-[var(--bg-surface)] to-transparent"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-l from-[var(--bg-surface)] to-transparent"
                />
              </nav>

              <div className="relative">
                <nav
                  aria-label={t('settings.tabs.navAria')}
                  className="flex items-center gap-1.5 px-3 py-2 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {activeGroup.tabIds.map((id) => {
                    const item = tabById.get(id);
                    if (!item) return null;
                    const Icon = item.icon;
                    const active = !activePluginTab && tab === item.id;
                    const tabDirty = form.dirtyTabs.has(item.id);
                    return (
                      <button
                        key={item.id}
                        ref={active ? activeChipBtnRef : undefined}
                        type="button"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => selectBuiltinTab(item.id)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] ${
                          active
                            ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] shadow-[var(--shadow-xs)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5 shrink-0" />
                        <span>{t(item.labelKey)}</span>
                        {tabDirty && (
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${active ? 'bg-amber-300' : 'bg-amber-500'}`}
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                  {pluginTabs.map((item) => {
                    const tabId = item.key ?? item.meta?.id ?? item.id;
                    const label = item.meta?.label || tabId;
                    const active = activePluginTab?.key === tabId;
                    return (
                      <button
                        key={`plugin-${tabId}`}
                        type="button"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setActivePluginTabId(tabId)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] ${
                          active
                            ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] shadow-[var(--shadow-xs)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </nav>
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-0 w-4 bg-gradient-to-r from-[var(--bg-surface)] to-transparent"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-l from-[var(--bg-surface)] to-transparent"
                />
              </div>
            </div>

            {/* Desktop categorized sidebar */}
            <nav
              aria-label={t('settings.tabs.desktopNavAria')}
              className="hidden sm:flex flex-1 min-h-0 flex-col py-3 px-2.5 overflow-y-auto space-y-4 select-none"
            >
              {TAB_GROUPS.map((group) => (
                <div key={t(group.titleKey)} className="space-y-1">
                  <div className="px-2.5 pb-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                    {t(group.titleKey)}
                  </div>
                  {group.tabIds.map((id) => {
                    const item = tabById.get(id);
                    if (!item) return null;
                    const Icon = item.icon;
                    const active = !activePluginTab && tab === item.id;
                    const tabDirty = form.dirtyTabs.has(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => selectBuiltinTab(item.id)}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-md)] text-[12px] font-medium text-left transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon
                          className={`w-3.5 h-3.5 shrink-0 ${
                            active ? 'text-[var(--accent-brand)]' : 'text-[var(--text-muted)]'
                          }`}
                        />
                        <span className="truncate flex-1">{t(item.labelKey)}</span>
                        {tabDirty && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
              {pluginTabs.length > 0 && (
                <div className="space-y-1">
                  <div className="px-2.5 pb-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                    {t('settings.tab.extensions')}
                  </div>
                  {pluginTabs.map((item) => {
                    const tabId = item.key ?? item.meta?.id ?? item.id;
                    const label = item.meta?.label || tabId;
                    const active = activePluginTab?.key === tabId;
                    return (
                      <button
                        key={`plugin-${tabId}`}
                        type="button"
                        onClick={() => setActivePluginTabId(tabId)}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-md)] text-[12px] font-medium text-left transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="truncate flex-1">{label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </nav>
          </div>

          {/* Right main content pane + matching h-12 header + floating unsaved capsule */}
          <div className="relative flex-1 min-w-0 min-h-0 flex flex-col bg-[var(--bg-surface)]">
            <div className="hidden sm:flex items-center justify-between h-12 px-7 border-b border-[var(--border-subtle)] flex-shrink-0">
              <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                {activeTabLabel}
              </span>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-[var(--radius-sm)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  aria-label={t('settings.closeAria')}
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
            <div
              role="region"
              aria-label={activeTabLabel}
              className={`flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-7 py-5 text-[13px] ${
                showFooter ? 'pb-24' : ''
              }`}
            >
              <div className="max-w-3xl mx-auto">
                <ErrorBoundary key={activePluginTab ? `plugin:${activePluginTab.key}` : tab} title={t('settings.tabErrorTitle', { tab: activeTabLabel })}>
                  <div key={activePluginTab ? `plugin:${activePluginTab.key}` : tab} className="animate-in fade-in">
                    <SettingsTabContent
                      form={form}
                      activeBot={activeBot}
                      activePluginTabId={activePluginTab?.key ?? null}
                      templates={templates}
                      onTemplatesChanged={onTemplatesChanged}
                      onProvidersChanged={onProvidersChanged}
                      onUseTemplate={onUseTemplate}
                    />
                  </div>
                </ErrorBoundary>
              </div>
            </div>

            {showFooter && (
              <SettingsFooter
                retentionConfirm={form.retentionConfirm}
                error={form.error}
                saved={form.saved}
                saving={form.saving}
                disabled={form.saving || form.loading || Boolean(form.loadError)}
                dirty={form.dirty}
                dirtyCount={form.dirtyCount}
                currentTabDirty={currentTabDirty}
                otherDirtyTabLabels={otherDirtyTabLabels}
                onSave={(confirm) => void form.handleSave(confirm)}
                onReset={form.resetDrafts}
              />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
