import React, { useState } from 'react';
import { AlertCircle, ShieldCheck, Trash2 } from 'lucide-react';
import { SecretInput } from '../../../components/SecretInput';
import { useI18n } from '../../../lib/i18n';
import type { SecretMeta } from '../../../types';

export const McpSecretsSection: React.FC<{
  secrets: SecretMeta[];
  loading: boolean;
  onSaveSecret?: (input: { name: string; value: string; label?: string }) => Promise<void>;
  onDeleteSecret?: (name: string) => Promise<void>;
}> = ({ secrets, loading, onSaveSecret, onDeleteSecret }) => {
  const { t } = useI18n();
  const [varName, setVarName] = useState('');
  const [varValue, setVarValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [varLabel, setVarLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSecret) return;
    const trimmedName = varName.trim().toUpperCase();
    if (!trimmedName || !varValue) return;
    setSaving(true);
    setSecretError(null);
    try {
      await onSaveSecret({
        name: trimmedName,
        value: varValue,
        ...(varLabel.trim() ? { label: varLabel.trim() } : {}),
      });
      setVarName('');
      setVarValue('');
      setShowValue(false);
      setVarLabel('');
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : t('mcp.sec.saveFail'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (!onDeleteSecret) return;
    setDeletingName(name);
    setSecretError(null);
    try {
      await onDeleteSecret(name);
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : t('mcp.sec.delFail'));
    } finally {
      setDeletingName(null);
    }
  };

  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-xs)] space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>{t('mcp.sec.title')}</span>
          </h3>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
            {t('mcp.sec.desc1')}<code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">{t('mcp.edit.varRefHintVar')}</code>{t('mcp.sec.desc2')}
          </p>
        </div>
      </div>

      {secretError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-[11px] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-all">{secretError}</span>
        </div>
      )}

      {onSaveSecret && (
        <form onSubmit={handleSave} autoComplete="off" className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
          <input
            name="mcp-secret-name"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-label={t('mcp.sec.nameAria')}
            value={varName}
            onChange={(e) => setVarName(e.target.value)}
            placeholder={t('mcp.sec.namePh')}
            className="sm:col-span-4 h-7 px-2 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <SecretInput
            name="mcp-secret-value"
            value={varValue}
            onChange={setVarValue}
            placeholder={t('mcp.sec.valPh')}
            ariaLabel={t('mcp.sec.valAria')}
            toggleLabel={t('mcp.sec.valAria')}
            revealed={showValue}
            onRevealedChange={setShowValue}
            wrapperClassName="relative flex items-center sm:col-span-4"
            toggleClassName="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            className="w-full h-7 pl-2 pr-7 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <input
            name="mcp-secret-label"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-label={t('mcp.sec.noteAria')}
            value={varLabel}
            onChange={(e) => setVarLabel(e.target.value)}
            placeholder={t('mcp.sec.notePh')}
            className="sm:col-span-2 h-7 px-2 text-[11px] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <button
            type="submit"
            disabled={saving || !varName.trim() || !varValue}
            className="sm:col-span-2 h-7 px-2.5 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            {saving ? t('common.saving') : t('mcp.sec.saveVar')}
          </button>
        </form>
      )}

      {loading ? (
        <div className="text-[11px] text-[var(--text-muted)]">{t('mcp.sec.loading')}</div>
      ) : secrets.length === 0 ? (
        <div className="text-[11px] text-[var(--text-muted)]">{t('mcp.sec.empty')}</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {secrets.map((sec) => (
            <div
              key={sec.name}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px]"
              title={sec.label || sec.name}
            >
              <code className="font-mono font-medium text-[var(--text-primary)]">{`\${${sec.name}}`}</code>
              {sec.label && <span className="text-[var(--text-muted)] truncate max-w-[140px]">· {sec.label}</span>}
              {onDeleteSecret && (
                <button
                  type="button"
                  onClick={() => void handleDelete(sec.name)}
                  disabled={deletingName === sec.name}
                  className="text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer disabled:opacity-50"
                  aria-label={t('mcp.sec.delAria', { name: sec.name })}
                  title={t('mcp.sec.delTitle')}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
