import React from 'react';
import { useI18n } from '../../../lib/i18n';
import type { ExtensionView } from '../../../types';

interface ExtensionConfigEditorProps {
  ext: ExtensionView;
  busy: boolean;
  configDraft: Record<string, unknown>;
  setConfigDraft: React.Dispatch<React.SetStateAction<Record<string, unknown>>>;
  onSaveConfig: (config: Record<string, unknown>) => void;
}

export const ExtensionConfigEditor: React.FC<ExtensionConfigEditorProps> = ({
  ext,
  busy,
  configDraft,
  setConfigDraft,
  onSaveConfig,
}) => {
  const { t } = useI18n();
  return (
    <>
          {/* Dynamic configSchema editor */}
          {ext.configSchema && ext.configSchema.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ext.cfg.title')}</div>
              <div className="space-y-2">
                {ext.configSchema.map((field) => {
                  const val = configDraft[field.key];
                  return (
                    <div key={field.key} className="space-y-1">
                      <label className="block text-[11.5px] font-medium text-[var(--text-primary)]">
                        {field.label}
                      </label>
                      {field.description && (
                        <p className="text-[10.5px] text-[var(--text-muted)]">{field.description}</p>
                      )}
                      {field.type === 'boolean' ? (
                        <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            onChange={(e) =>
                              setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))
                            }
                            className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                          />
                          <span>{val ? t('ext.cfg.on') : t('ext.cfg.off')}</span>
                        </label>
                      ) : field.type === 'select' ? (
                        <select
                          value={typeof val === 'string' ? val : String(field.default ?? '')}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                          className="w-full max-w-xs px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        >
                          {(field.options ?? []).map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : field.type === 'number' ? (
                        <input
                          type="number"
                          value={typeof val === 'number' ? val : Number(field.default ?? 0)}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({
                              ...prev,
                              [field.key]: e.target.value === '' ? 0 : Number(e.target.value),
                            }))
                          }
                          className="w-full max-w-xs px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        />
                      ) : (
                        <input
                          type="text"
                          value={typeof val === 'string' ? val : String(val ?? '')}
                          onChange={(e) =>
                            setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                          className="w-full max-w-md px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11.5px] text-[var(--text-primary)]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveConfig(configDraft)}
                className="px-2.5 py-1 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {t('ext.cfg.save')}
              </button>
            </div>
          )}
    </>
  );
};
