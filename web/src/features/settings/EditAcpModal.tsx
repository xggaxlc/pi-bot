import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Bot, ChevronRight, Loader2, X } from 'lucide-react';
import { upsertAcpAgent } from '../../lib/api';
import { resolveLocalizedText, useI18n, type LocalizedText } from '../../lib/i18n';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import type { AcpAgentStatus, AcpPermissionMode } from '../../types';
import { ACP_ID_REGEX, resolveInitialAcpFormState, splitAcpArgsText } from './acp/acpFormHelpers';
import { AcpPresetPicker } from './acp/AcpPresetPicker';
import { AcpTuningFields } from './acp/AcpTuningFields';
import type { EnvDraftRow } from './acp/EnvRowsEditor';
import { getAcpPresets, type AcpPreset } from './acp/presets';

export interface EditAcpModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent?: AcpAgentStatus | null;
  initialPreset?: AcpPreset | null;
  configuredIds?: ReadonlySet<string>;
  onSaved: (agentId?: string) => void | Promise<void>;
}

const INPUT_CLS =
  'w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]';
const MONO_INPUT_CLS = `${INPUT_CLS} font-mono`;
const TEXTAREA_CLS =
  'w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]';

export const EditAcpModal: React.FC<EditAcpModalProps> = ({
  open,
  onOpenChange,
  agent,
  initialPreset,
  configuredIds,
  onSaved,
}) => {
  const { t } = useI18n();
  const isCreate = !agent;

  const [initial] = useState(() => resolveInitialAcpFormState(agent, initialPreset, configuredIds));
  const [mode, setMode] = useState<'preset' | 'custom'>(initial.mode);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [id, setId] = useState(initial.id);
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [command, setCommand] = useState(initial.command);
  const [argsText, setArgsText] = useState(initial.argsText);
  const [cwd, setCwd] = useState(initial.cwd);
  const [permissionMode, setPermissionMode] = useState<AcpPermissionMode>(initial.permissionMode);
  const [defaultModel, setDefaultModel] = useState(initial.defaultModel);
  const [defaultThinkingLevel, setDefaultThinkingLevel] = useState(initial.defaultThinkingLevel);
  const [timeoutSec, setTimeoutSec] = useState(initial.timeoutSec);
  const [existingEnvKeys, setExistingEnvKeys] = useState<string[]>(initial.existingEnvKeys);
  const [removedEnvKeys, setRemovedEnvKeys] = useState<string[]>([]);
  const [envRows, setEnvRows] = useState<EnvDraftRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);

  const applyPreset = (preset: AcpPreset) => {
    setMode('preset');
    if (isCreate) setId(preset.id);
    setName(preset.name);
    setDescription(preset.description);
    setCommand(preset.command);
    setArgsText(preset.args.join(' '));
    setPermissionMode(preset.permissionMode);
    setAdvancedOpen(false);
    setError(null);
  };

  const switchToCustom = () => {
    if (mode === 'preset') {
      setId('');
      setName('');
      setDescription('');
      setCommand('');
      setArgsText('');
      setPermissionMode('follow_policy');
    }
    setMode('custom');
    setAdvancedOpen(false);
    setError(null);
  };

  useEffect(() => {
    if (!open) return;
    const next = resolveInitialAcpFormState(agent, initialPreset, configuredIds);
    setError(null);
    setAdvancedOpen(false);
    setMode(next.mode);
    setId(next.id);
    setName(next.name);
    setDescription(next.description);
    setCommand(next.command);
    setArgsText(next.argsText);
    setCwd(next.cwd);
    setPermissionMode(next.permissionMode);
    setDefaultModel(next.defaultModel);
    setDefaultThinkingLevel(next.defaultThinkingLevel);
    setTimeoutSec(next.timeoutSec);
    setExistingEnvKeys(next.existingEnvKeys);
    setRemovedEnvKeys([]);
    setEnvRows([]);
  }, [open, agent, initialPreset, configuredIds]);

  const handleToggleRemoveEnvKey = (key: string) => {
    setRemovedEnvKeys((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]));
  };
  const handleAddEnvRow = () => setEnvRows((prev) => [...prev, { key: '', value: '' }]);
  const handleUpdateEnvRow = (index: number, patch: Partial<EnvDraftRow>) => {
    setEnvRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const handleRemoveEnvRow = (index: number) => setEnvRows((prev) => prev.filter((_, i) => i !== index));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = id.trim();
    if (!targetId) {
      if (isCreate && mode === 'preset') setAdvancedOpen(true);
      setError({ key: 'acp.edit.errIdReq' });
      return;
    }
    if (!ACP_ID_REGEX.test(targetId)) {
      if (isCreate && mode === 'preset') setAdvancedOpen(true);
      setError({ key: 'acp.edit.errIdFmt' });
      return;
    }
    const trimmedCmd = command.trim();
    if (!trimmedCmd) {
      if (!isCreate || mode === 'preset') setAdvancedOpen(true);
      setError({ key: 'acp.edit.errCmdReq' });
      return;
    }
    const parsedTimeout = Number(timeoutSec);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout < 10 || parsedTimeout > 3600) {
      setAdvancedOpen(true);
      setError({ key: 'acp.edit.errTimeoutRange' });
      return;
    }
    const envPatch: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      if (!k) continue;
      envPatch[k] = row.value;
    }

    setSubmitting(true);
    setError(null);
    try {
      await upsertAcpAgent(targetId, {
        name: name.trim() || undefined,
        description: description.trim() || undefined,
        command: trimmedCmd,
        args: splitAcpArgsText(argsText),
        cwd: cwd.trim(),
        defaultModel: defaultModel.trim(),
        defaultThinkingLevel: defaultThinkingLevel.trim(),
        permissionMode,
        timeoutSec: Math.floor(parsedTimeout),
        ...(Object.keys(envPatch).length > 0 ? { env: envPatch } : {}),
        ...(removedEnvKeys.length > 0 ? { unsetEnvKeys: removedEnvKeys } : {}),
      });
      await onSaved(targetId);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'acp.edit.saveFail' });
    } finally {
      setSubmitting(false);
    }
  };

  const presets = getAcpPresets();
  const selectedPreset = isCreate && mode === 'preset' ? (presets.find((preset) => preset.id === id) ?? null) : null;
  const hasCustomAdvanced = Boolean(
    cwd.trim() ||
      defaultModel.trim() ||
      defaultThinkingLevel.trim() ||
      timeoutSec !== '600' ||
      permissionMode !== 'follow_policy' ||
      existingEnvKeys.length > 0 ||
      envRows.length > 0,
  );
  const cmdPreview = [command.trim(), argsText.trim()].filter(Boolean).join(' ');

  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  if (!present) return null;

  const renderCommandPair = (argsLabelKey: 'acp.edit.argsOptional' | 'acp.edit.argsSpaced') => (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div>
        <label htmlFor="acp-cmd" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
          {t('acp.edit.cmdLabel')}
        </label>
        <input id="acp-cmd" type="text" value={command} disabled={submitting} onChange={(e) => setCommand(e.target.value)} placeholder="agy" className={MONO_INPUT_CLS} />
      </div>
      <div>
        <label htmlFor="acp-args" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
          {t(argsLabelKey)}
        </label>
        <input id="acp-args" type="text" value={argsText} disabled={submitting} onChange={(e) => setArgsText(e.target.value)} placeholder="acp" className={MONO_INPUT_CLS} />
      </div>
    </div>
  );

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-2rem)] sm:w-full max-w-lg bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col max-h-[85vh] sm:max-h-[90vh] overflow-hidden outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          <div className="p-4 sm:p-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0 shadow-[var(--shadow-xs)]">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight truncate leading-tight">
                  {isCreate ? t('acp.edit.titleCreate') : t('acp.edit.titleEdit', { name: agent.name })}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate leading-none">
                  {t('acp.edit.subtitle')}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={t('settings.closeAria')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-3.5 text-xs">
            {isCreate && (
              <AcpPresetPicker
                presets={presets}
                configuredIds={configuredIds}
                mode={mode}
                selectedId={id}
                submitting={submitting}
                onSelectPreset={applyPreset}
                onSwitchToCustom={switchToCustom}
              />
            )}

            {error && (
              <div
                role="alert"
                className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-md)] flex items-start gap-2 text-red-700 dark:text-red-300"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
                <span className="text-[11px] leading-relaxed break-all">{resolveLocalizedText(error, t)}</span>
              </div>
            )}

            {isCreate && mode === 'preset' && selectedPreset && (
              <>
                <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-semibold text-xs text-[var(--text-primary)]">{selectedPreset.name}</span>
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]">
                      {cmdPreview || `${selectedPreset.command} ${selectedPreset.args.join(' ')}`}
                    </span>
                  </div>
                  {selectedPreset.hint && (
                    <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">{selectedPreset.hint}</p>
                  )}
                </div>
                <div>
                  <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    {t('acp.edit.nameLabel')}
                  </label>
                  <input id="acp-name" type="text" value={name} disabled={submitting} onChange={(e) => setName(e.target.value)} placeholder={selectedPreset.name} className={INPUT_CLS} />
                </div>
              </>
            )}

            {isCreate && mode === 'custom' && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="acp-id" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.idLabel')}</label>
                    <input id="acp-id" type="text" value={id} disabled={submitting} onChange={(e) => setId(e.target.value)} placeholder="my-agent" className={MONO_INPUT_CLS} />
                  </div>
                  <div>
                    <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.nameLabel')}</label>
                    <input id="acp-name" type="text" value={name} disabled={submitting} onChange={(e) => setName(e.target.value)} placeholder={t('acp.edit.customNamePh')} className={INPUT_CLS} />
                  </div>
                </div>
                {renderCommandPair('acp.edit.argsOptional')}
                <div>
                  <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.descOpt')}</label>
                  <textarea id="acp-desc" rows={2} value={description} disabled={submitting} onChange={(e) => setDescription(e.target.value)} placeholder={t('acp.edit.descPh')} className={TEXTAREA_CLS} />
                </div>
              </>
            )}

            {!isCreate && (
              <>
                <div className="flex items-center justify-between gap-2 flex-wrap px-2.5 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px]">
                  <span className="font-mono text-[var(--text-secondary)]">ID: {agent.id}</span>
                  <span className="font-mono text-[var(--text-muted)] truncate">{cmdPreview}</span>
                </div>
                <div>
                  <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.nameLabel')}</label>
                  <input id="acp-name" type="text" value={name} disabled={submitting} onChange={(e) => setName(e.target.value)} placeholder={agent.name || agent.id} className={INPUT_CLS} />
                </div>
                <div>
                  <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.descPrompt')}</label>
                  <textarea id="acp-desc" rows={2} value={description} disabled={submitting} onChange={(e) => setDescription(e.target.value)} placeholder={t('acp.edit.descPh')} className={TEXTAREA_CLS} />
                </div>
              </>
            )}

            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <ChevronRight className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${advancedOpen ? 'rotate-90' : ''}`} />
                  <span className="text-[11px] font-medium text-[var(--text-primary)]">{t('acp.edit.advTitle')}</span>
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {isCreate && mode === 'preset' ? t('acp.edit.advHintPreset') : t('acp.edit.advHintCustom')}
                  </span>
                </div>
                {hasCustomAdvanced && (
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] text-[var(--text-secondary)] shrink-0">
                    {t('acp.edit.configured')}
                  </span>
                )}
              </button>

              <div className={advancedOpen ? 'pt-3 space-y-3 border-t border-[var(--border-subtle)] mt-2.5' : 'hidden'}>
                {isCreate && mode === 'preset' && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="acp-id" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.idLabel')}</label>
                        <input id="acp-id" type="text" value={id} disabled={submitting} onChange={(e) => setId(e.target.value)} placeholder="antigravity" className={MONO_INPUT_CLS} />
                      </div>
                      <div className="hidden sm:block" />
                    </div>
                    <div>
                      <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">{t('acp.edit.descPrompt')}</label>
                      <textarea id="acp-desc" rows={2} value={description} disabled={submitting} onChange={(e) => setDescription(e.target.value)} placeholder={t('acp.edit.descPh')} className={TEXTAREA_CLS} />
                    </div>
                  </>
                )}
                {(mode === 'preset' || !isCreate) && renderCommandPair('acp.edit.argsSpaced')}
                <AcpTuningFields
                  agent={agent}
                  cwd={cwd}
                  permissionMode={permissionMode}
                  defaultModel={defaultModel}
                  defaultThinkingLevel={defaultThinkingLevel}
                  timeoutSec={timeoutSec}
                  envRows={envRows}
                  existingEnvKeys={existingEnvKeys}
                  removedEnvKeys={removedEnvKeys}
                  submitting={submitting}
                  onCwdChange={setCwd}
                  onPermissionModeChange={setPermissionMode}
                  onDefaultModelChange={setDefaultModel}
                  onDefaultThinkingLevelChange={setDefaultThinkingLevel}
                  onTimeoutSecChange={setTimeoutSec}
                  onAddEnvRow={handleAddEnvRow}
                  onUpdateEnvRow={handleUpdateEnvRow}
                  onRemoveEnvRow={handleRemoveEnvRow}
                  onToggleRemoveEnvKey={handleToggleRemoveEnvKey}
                />
              </div>
            </div>

            <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                disabled={submitting}
                className="px-3.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{submitting ? t('acp.edit.saving') : isCreate ? t('acp.edit.saveConnect') : t('acp.edit.save')}</span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
