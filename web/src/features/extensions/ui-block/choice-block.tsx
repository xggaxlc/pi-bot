import React, { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { ExtensionActionPayload, UiBlock } from '../../../types';
import { asArray } from './as-array';
import { useI18n } from '../../../lib/i18n';

export const ChoiceBlockView: React.FC<{
  block: Extract<UiBlock, { type: 'choice' }>;
  disabled?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}> = ({ block, disabled = false, onAction }) => {
  const { t } = useI18n();
  const options = asArray(block.options);
  const effectiveDisabled = disabled || !onAction;
  const [selected, setSelected] = useState<string[]>([]);
  const [customText, setCustomText] = useState('');

  useEffect(() => {
    const validIds = new Set(options.map((opt) => opt.id));
    setSelected((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [options]);

  const toggleOption = (optId: string) => {
    if (effectiveDisabled) return;
    if (!block.multiSelect) {
      if (block.allowCustom) {
        setSelected((prev) => (prev[0] === optId ? [] : [optId]));
        return;
      }
      setSelected([optId]);
      void onAction({ actionId: block.id, selectedIds: [optId] });
      return;
    }
    setSelected((prev) => (prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId]));
  };

  const canSubmit = selected.length > 0 || (Boolean(block.allowCustom) && customText.trim().length > 0);
  const showSubmit = Boolean(block.multiSelect || block.allowCustom);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveDisabled || !canSubmit) return;
    void onAction({
      actionId: block.id,
      selectedIds: selected,
      ...(customText.trim() ? { customText: customText.trim() } : {}),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2" data-ui-block="choice" data-choice-id={block.id}>
      {block.prompt ? (
        <div className="text-xs font-medium text-[var(--text-primary)] leading-snug">{block.prompt}</div>
      ) : null}
      <div className="space-y-1.5">
        {options.map((opt) => {
          const isSelected = selected.includes(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              disabled={effectiveDisabled}
              aria-pressed={isSelected}
              onClick={() => toggleOption(opt.id)}
              className={`w-full text-left px-3 py-2 rounded-[var(--radius-md)] border text-xs transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
                isSelected
                  ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{opt.label}</span>
                {isSelected ? <Check className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" /> : null}
              </div>
              {opt.description ? (
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">{opt.description}</div>
              ) : null}
            </button>
          );
        })}
      </div>

      {block.allowCustom ? (
        <input
          type="text"
          value={customText}
          disabled={effectiveDisabled}
          onChange={(e) => setCustomText(e.target.value)}
          placeholder={block.customPlaceholder || t('ws.ext.otherPlaceholder')}
          className="w-full px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
        />
      ) : null}

      {showSubmit ? (
        <div className="flex justify-end pt-0.5">
          <button
            type="submit"
            disabled={effectiveDisabled || !canSubmit}
            className="px-3 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity cursor-pointer"
          >
            {t('ws.ext.confirmChoice')}
          </button>
        </div>
      ) : null}
    </form>
  );
};
