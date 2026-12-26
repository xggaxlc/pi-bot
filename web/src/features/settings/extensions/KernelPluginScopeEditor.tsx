import React from 'react';
import type { BotConfig, ExtensionScope } from '../../../types';
import { useI18n } from '../../../lib/i18n';

interface KernelPluginScopeEditorProps {
  scopeDraft: ExtensionScope;
  bots: BotConfig[];
  busy: boolean;
  onChangeDraft: (next: ExtensionScope) => void;
  onSave: (next: ExtensionScope) => void;
}

export const KernelPluginScopeEditor: React.FC<KernelPluginScopeEditorProps> = ({
  scopeDraft,
  bots,
  busy,
  onChangeDraft,
  onSave,
}) => {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
      <div className="flex items-center gap-1.5">
        {(['global', 'selected', 'off'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            onClick={() =>
              onChangeDraft(
                mode === 'selected'
                  ? { scope: mode, bots: scopeDraft.bots ?? [] }
                  : mode === 'off'
                    ? { scope: mode }
                    : { ...scopeDraft, scope: mode },
              )
            }
            className={`px-2 py-0.5 rounded-[var(--radius-sm)] border text-[11px] cursor-pointer ${
              scopeDraft.scope === mode
                ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)] font-medium'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
            }`}
          >
            {t(`kplug.scope.${mode}` as 'kplug.scope.global')}
          </button>
        ))}
        <button
          type="button"
          disabled={busy}
          onClick={() => onSave(scopeDraft)}
          className="ml-auto px-2.5 py-0.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium disabled:opacity-50 cursor-pointer"
        >
          {t('kplug.scope.save')}
        </button>
      </div>
      {scopeDraft.scope === 'selected' && bots.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {bots.map((bot) => {
            const checked = Boolean(scopeDraft.bots?.includes(bot.id));
            return (
              <label
                key={bot.id}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => {
                    const next = new Set(scopeDraft.bots ?? []);
                    if (checked) next.delete(bot.id);
                    else next.add(bot.id);
                    onChangeDraft({ ...scopeDraft, bots: [...next] });
                  }}
                />
                <span>{bot.name}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
};
