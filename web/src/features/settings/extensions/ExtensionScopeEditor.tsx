import React from 'react';
import { useI18n } from '../../../lib/i18n';
import type { BotConfig, ExtensionScope, ExtensionView } from '../../../types';

interface ExtensionScopeEditorProps {
  ext: ExtensionView;
  bots: BotConfig[];
  busy: boolean;
  scopeDraft: ExtensionScope;
  setScopeDraft: React.Dispatch<React.SetStateAction<ExtensionScope>>;
  onSaveScope: (scope: ExtensionScope) => void;
}

export const ExtensionScopeEditor: React.FC<ExtensionScopeEditorProps> = ({
  ext,
  bots,
  busy,
  scopeDraft,
  setScopeDraft,
  onSaveScope,
}) => {
  const { t } = useI18n();
  const toggleBotInList = (field: 'bots' | 'deny', botId: string) => {
    setScopeDraft((prev) => {
      const current = new Set(prev[field] ?? []);
      if (current.has(botId)) current.delete(botId);
      else current.add(botId);
      return { ...prev, [field]: Array.from(current) };
    });
  };

  return (
    <>
          {/* Scope editor */}
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ext.scope.title')}</div>
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { value: 'global', label: t('ext.scope.optGlobal') },
                  { value: 'selected', label: t('ext.scope.optSelected') },
                  { value: 'off', label: t('ext.scope.optOff') },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.value}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)] cursor-pointer"
                >
                  <input
                    type="radio"
                    name={`ext-scope-${ext.id}`}
                    checked={scopeDraft.scope === opt.value}
                    onChange={() => setScopeDraft((prev) => ({ ...prev, scope: opt.value }))}
                    className="accent-[var(--accent-brand)]"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>

            {scopeDraft.scope === 'selected' && bots.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {bots.map((bot) => {
                  const checked = (scopeDraft.bots ?? []).includes(bot.id);
                  return (
                    <label
                      key={bot.id}
                      className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleBotInList('bots', bot.id)}
                        className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                      />
                      <span>{bot.name}</span>
                    </label>
                  );
                })}
              </div>
            )}

            {scopeDraft.scope === 'global' && bots.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] text-[var(--text-muted)]">{t('ext.scope.excludeHint')}</div>
                <div className="flex flex-wrap gap-1.5">
                  {bots.map((bot) => {
                    const excluded = (scopeDraft.deny ?? []).includes(bot.id);
                    return (
                      <label
                        key={bot.id}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={excluded}
                          onChange={() => toggleBotInList('deny', bot.id)}
                          className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                        />
                        <span>{t('ext.scope.excludeBot', { name: bot.name })}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveScope(scopeDraft)}
                className="px-2.5 py-1 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {t('ext.scope.save')}
              </button>
            </div>
          </div>
    </>
  );
};
