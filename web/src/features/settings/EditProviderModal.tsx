import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Pencil, Plus, X } from 'lucide-react';
import type { ProviderSummary } from '../../types';
import { useI18n, resolveLocalizedText } from '../../lib/i18n';
import { DIALOG_EXIT_MS, usePresence, usePresenceValue } from '../../lib/usePresence';
import { isPresetProvider } from './presetProviders';
import { CustomEndpointSection } from './provider/CustomEndpointSection';
import { ModelListEditor } from './provider/ModelListEditor';
import { PresetCredentialsSection } from './provider/PresetCredentialsSection';
import { PresetProviderSelector, ProviderModeTabs } from './provider/PresetProviderSelector';
import { ProbeStatusBanner, ProviderModalFooter } from './provider/ProviderProbeBanner';
import { useProviderForm } from './provider/useProviderForm';

export interface EditProviderModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider?: ProviderSummary | null;
  configuredIds?: ReadonlySet<string>;
  onSaved: (savedProvider: ProviderSummary) => void | Promise<void>;
}

export const EditProviderModal: React.FC<EditProviderModalProps> = ({
  open,
  onOpenChange,
  provider,
  configuredIds,
  onSaved,
}) => {
  const { t } = useI18n();
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const retainedProvider = usePresenceValue(open ? (provider ?? null) : null, DIALOG_EXIT_MS);
  const activeProvider = open ? provider : retainedProvider.value;
  const form = useProviderForm({ open, onOpenChange, provider: activeProvider, onSaved });
  const { isCreate } = form;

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
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] sm:w-[90vw] max-w-[620px] max-h-[90vh] max-h-[90dvh] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 flex flex-col overflow-hidden border border-[var(--border-subtle)] outline-none overscroll-contain text-xs data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
          aria-describedby="edit-provider-description"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-[var(--border-subtle)] flex-shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] flex items-center justify-center text-[var(--text-secondary)]">
                {isCreate ? <Plus className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight leading-none">
                  {isCreate ? t('prov.modal.titleCreate') : t('prov.modal.titleEdit', { name: activeProvider?.name || activeProvider?.id || '' })}
                </Dialog.Title>
                <p id="edit-provider-description" className="text-[11px] text-[var(--text-muted)] mt-1">
                  {isCreate
                    ? t('prov.modal.descCreate')
                    : t('prov.modal.descEdit')}
                </p>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="w-7 h-7 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={t('settings.closeAria')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Body + Form */}
          <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-3.5 space-y-3.5">
            {form.error && (
              <div className="flex items-start gap-2 p-2.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200/80 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs leading-relaxed animate-in fade-in">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                <div className="flex-1 break-all">{resolveLocalizedText(form.error, t)}</div>
              </div>
            )}

            {isCreate && (
              <>
                <ProviderModeTabs
                  mode={form.mode}
                  onSelectPresetMode={form.handleSwitchToPreset}
                  onSelectCustomMode={() => form.handleSwitchToCustom()}
                />
                <p className="text-[11px] text-[var(--text-muted)] px-0.5">
                  {t('prov.modal.subHint')}
                </p>
              </>
            )}

            {isCreate && form.mode === 'preset' && (
              <PresetProviderSelector
                searchQuery={form.searchQuery}
                onSearchChange={form.setSearchQuery}
                filteredPresets={form.filteredPresets}
                selectedPreset={form.selectedPreset}
                configuredIds={configuredIds}
                onSelectPreset={form.handleSelectPreset}
                onSwitchToCustom={form.handleSwitchToCustom}
              />
            )}

            <form onSubmit={form.handleSubmit} autoComplete="off" className="space-y-3.5">

            {(form.mode === 'preset' || (!isCreate && isPresetProvider(form.id))) && (
              <>
                <PresetCredentialsSection
                  id={form.id}
                  provider={activeProvider}
                  selectedPreset={form.selectedPreset}
                  apiKey={form.apiKey}
                  onApiKeyChange={form.setApiKey}
                  showApiKey={form.showApiKey}
                  onToggleShowApiKey={() => form.setShowApiKey(!form.showApiKey)}
                  baseUrl={form.baseUrl}
                  onBaseUrlChange={form.setBaseUrl}
                  showAdvancedUrl={form.showAdvancedUrl}
                  onShowAdvancedUrlChange={form.setShowAdvancedUrl}
                />
                {!isCreate && form.models.length > 0 && (
                  <details
                    open={form.models.some((m) => m.unknownMetadata)}
                    className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_50%,transparent)] p-2.5"
                  >
                    <summary className="cursor-pointer text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] select-none">
                      {t('prov.modal.savedModelsSummary', { count: form.models.length })}
                      {form.models.some((m) => m.unknownMetadata) && (
                        <span className="ml-2 text-amber-600 dark:text-amber-400">{t('prov.modal.hasUnknownBadge')}</span>
                      )}
                    </summary>
                    <div className="mt-2">
                      <ModelListEditor
                        models={form.models}
                        fetchingModels={form.fetchingModels}
                        fetchSuccess={form.fetchSuccess}
                        fetchError={form.fetchError}
                        onFetchModels={form.handleFetchModelsFromApi}
                        onAddModel={form.handleAddModel}
                        onRemoveModel={form.handleRemoveModel}
                        onModelChange={form.handleModelChange}
                      />
                    </div>
                  </details>
                )}
              </>
            )}

            {form.mode === 'custom' && (!activeProvider || !isPresetProvider(activeProvider.id)) && (
              <div className="space-y-3 pt-1">
                <CustomEndpointSection
                  isCreate={isCreate}
                  id={form.id}
                  onIdChange={form.setId}
                  name={form.name}
                  onNameChange={form.setName}
                  apiProtocol={form.apiProtocol}
                  onApiProtocolChange={form.setApiProtocol}
                  baseUrl={form.baseUrl}
                  onBaseUrlChange={form.setBaseUrl}
                  apiKey={form.apiKey}
                  onApiKeyChange={form.setApiKey}
                  showApiKey={form.showApiKey}
                  onToggleShowApiKey={() => form.setShowApiKey(!form.showApiKey)}
                  provider={activeProvider}
                  onQuickTemplate={form.handleQuickTemplate}
                />
                <ModelListEditor
                  models={form.models}
                  fetchingModels={form.fetchingModels}
                  fetchSuccess={form.fetchSuccess}
                  fetchError={form.fetchError}
                  onFetchModels={form.handleFetchModelsFromApi}
                  onAddModel={form.handleAddModel}
                  onRemoveModel={form.handleRemoveModel}
                  onModelChange={form.handleModelChange}
                />
              </div>
            )}

            {form.probeResult && (
              <ProbeStatusBanner
                probeResult={form.probeResult}
                mode={form.mode}
                providerId={form.id}
                fetchingModels={form.fetchingModels}
                onFetchModels={form.handleFetchModelsFromApi}
              />
            )}

            <ProviderModalFooter
              isCreate={isCreate}
              canProbe={Boolean(form.id.trim())}
              probing={form.probing}
              saving={form.saving}
              onProbe={form.handleProbe}
              onCancel={() => onOpenChange(false)}
            />
            </form>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
