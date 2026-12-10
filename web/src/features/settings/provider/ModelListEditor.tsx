import React, { useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useI18n, resolveLocalizedText, type LocalizedText } from '../../../lib/i18n';
import {
  CONTEXT_PILLS,
  formatContextPillLabel,
  type ModelDraftRow,
} from './providerFormHelpers';

interface ModelListEditorProps {
  models: ModelDraftRow[];
  fetchingModels: boolean;
  fetchSuccess: LocalizedText | null;
  fetchError: LocalizedText | null;
  onFetchModels: () => void;
  onAddModel: () => void;
  onRemoveModel: (index: number) => void;
  onModelChange: <K extends keyof ModelDraftRow>(
    index: number,
    field: K,
    value: ModelDraftRow[K],
  ) => void;
}

function formatCompactTokens(raw: string, emptyLabel: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return emptyLabel;
  if (n >= 1000000) return `${Math.round((n / 1000000) * 10) / 10}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export const ModelListEditor: React.FC<ModelListEditorProps> = ({
  models,
  fetchingModels,
  fetchSuccess,
  fetchError,
  onFetchModels,
  onAddModel,
  onRemoveModel,
  onModelChange,
}) => {
  const { t: tr } = useI18n();
  const [advancedOpenMap, setAdvancedOpenMap] = useState<Record<string, boolean>>({});

  const toggleAdvanced = (key: string) => {
    setAdvancedOpenMap((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
  <div className="pt-1">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
      <div>
        <h4 className="text-xs font-semibold text-[var(--text-primary)]">{tr('prov.models.title')}</h4>
        <p className="text-[11px] text-[var(--text-muted)]">
          {tr('prov.models.desc')}
        </p>
      </div>
      <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
        <button
          type="button"
          disabled={fetchingModels}
          onClick={onFetchModels}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--accent-brand-fill,var(--accent-brand))] bg-[var(--accent-brand-soft)] hover:bg-[var(--accent-brand-fill,var(--accent-brand))] hover:text-[var(--accent-brand-fg)] border border-[color-mix(in_srgb,var(--accent-brand)_28%,transparent)] rounded-[var(--radius-sm)] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          title={tr('prov.models.fetchTitle')}
        >
          <Sparkles className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''} shrink-0`} />
          <span>{fetchingModels ? tr('prov.models.fetching') : tr('prov.models.fetchBtn')}</span>
        </button>
        <button
          type="button"
          onClick={onAddModel}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-[var(--text-secondary)] bg-[var(--bg-surface-2)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)] rounded-[var(--radius-sm)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-3 h-3 shrink-0" />
          <span>{tr('prov.models.addBtn')}</span>
        </button>
      </div>
    </div>

    {fetchSuccess && (
      <div className="mb-2 p-2 rounded-[var(--radius-md)] bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300 text-xs flex items-center gap-1.5 animate-in fade-in">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
        <span>{resolveLocalizedText(fetchSuccess, tr)}</span>
      </div>
    )}

    {fetchError && (
      <div className="mb-2 p-2 rounded-[var(--radius-md)] bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300 text-xs flex items-center gap-1.5 animate-in fade-in">
        <AlertCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
        <span className="break-all">{resolveLocalizedText(fetchError, tr)}</span>
      </div>
    )}

    <div className="space-y-1.5">
      {models.map((model, idx) => {
        const advOpen = Boolean(advancedOpenMap[model.key]);
        return (
          <div
            key={model.key}
            className="p-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-[11px] font-semibold text-[var(--text-muted)] shrink-0">#{idx + 1}</span>
                <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]">
                  {formatCompactTokens(model.contextWindow, tr('prov.models.defaultCtxPill'))}
                </span>
                {Number(model.maxTokens) > 0 && (
                  <span
                    className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]"
                    title={tr('prov.models.maxOutTip', { tokens: model.maxTokens ?? '' })}
                  >
                    {tr('prov.models.maxOutBadge', { val: formatCompactTokens(model.maxTokens ?? '', '') })}
                  </span>
                )}
                {model.unknownMetadata && (
                  <button
                    type="button"
                    onClick={() => onModelChange(idx, 'unknownMetadata', false)}
                    className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-[10px] font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 cursor-pointer"
                    title={tr('prov.models.verifyTip')}
                  >
                    {tr('prov.models.verifyBadge')}
                  </button>
                )}
                {model.vision && (
                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    {tr('prov.models.visionBadge')}
                  </span>
                )}
                {model.reasoning && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                    {tr('prov.models.thinkingBadge')}{model.thinkingLevels && model.thinkingLevels.length > 0 ? ` · ${model.thinkingLevels.join('/')}` : ''}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => toggleAdvanced(model.key)}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                >
                  <span>{tr('prov.models.advBtn')}</span>
                  {advOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                </button>
                {models.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onRemoveModel(idx)}
                    className="text-[var(--text-muted)] hover:text-red-600 dark:hover:text-red-400 p-0.5 rounded transition-colors cursor-pointer"
                    title={tr('prov.models.delTip')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div>
              <input
                type="text"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={model.id}
                onChange={(e) => onModelChange(idx, 'id', e.target.value)}
                placeholder={tr('prov.models.idPh')}
                className="w-full h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] placeholder:font-sans focus:outline-none focus:border-[var(--border-strong)] font-mono"
              />
            </div>

            {advOpen && (
              <div className="pt-1.5 mt-1 border-t border-[var(--border-subtle)] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-medium text-[var(--text-muted)] whitespace-nowrap shrink-0">
                      {tr('prov.models.ctxLabel')}
                    </span>
                    <input
                      type="number"
                      value={model.contextWindow}
                      onChange={(e) => onModelChange(idx, 'contextWindow', e.target.value)}
                      placeholder="131072"
                      className="w-20 h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--border-strong)]"
                    />
                    <div className="flex items-center gap-1">
                      {CONTEXT_PILLS.map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={() => onModelChange(idx, 'contextWindow', String(t))}
                          className="px-1.5 py-0.5 text-[10px] font-mono bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] rounded transition-colors cursor-pointer"
                          title={`${t} tokens`}
                        >
                          {formatContextPillLabel(t)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                      <input
                        type="checkbox"
                        checked={model.vision}
                        onChange={(e) => onModelChange(idx, 'vision', e.target.checked)}
                        className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)] h-3.5 w-3.5 cursor-pointer"
                      />
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">{tr('prov.models.visionLabel')}</span>
                    </label>

                    <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                      <input
                        type="checkbox"
                        checked={model.reasoning}
                        onChange={(e) => onModelChange(idx, 'reasoning', e.target.checked)}
                        className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)] h-3.5 w-3.5 cursor-pointer"
                      />
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">{tr('prov.models.reasoningLabel')}</span>
                    </label>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <label
                    htmlFor={`model-max-tokens-${model.key}`}
                    className="text-[11px] font-medium text-[var(--text-muted)] whitespace-nowrap shrink-0"
                  >
                    {tr('prov.models.maxTokensLabel')}
                  </label>
                  <input
                    id={`model-max-tokens-${model.key}`}
                    type="number"
                    min={1}
                    value={model.maxTokens ?? ''}
                    onChange={(e) => onModelChange(idx, 'maxTokens', e.target.value)}
                    placeholder={tr('prov.models.maxTokensPh')}
                    className="w-28 h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] font-mono focus:outline-none focus:border-[var(--border-strong)]"
                  />
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {tr('prov.models.maxTokensHint')}
                  </span>
                </div>

                {model.thinkingLevels && model.thinkingLevels.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface)] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                      {tr('prov.models.levelsBadge', { levels: model.thinkingLevels.join(', ') })}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  </div>
  );
};
