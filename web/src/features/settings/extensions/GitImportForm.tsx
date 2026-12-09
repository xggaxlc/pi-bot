import React, { useState } from 'react';
import { GitBranch, Loader2, X } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';

interface GitImportFormProps {
  importing: boolean;
  error?: string | null;
  onDismissError?: () => void;
  onSubmit: (input: { url: string; ref?: string; subpath?: string }) => void;
  onCancel: () => void;
}

export const GitImportForm: React.FC<GitImportFormProps> = ({
  importing,
  error,
  onDismissError,
  onSubmit,
  onCancel,
}) => {
  const { t } = useI18n();
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [subpath, setSubpath] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = url.trim();
    if (!trimmedUrl || importing) return;
    const trimmedRef = ref.trim();
    const trimmedSubpath = subpath.trim();
    onSubmit({
      url: trimmedUrl,
      ...(trimmedRef ? { ref: trimmedRef } : {}),
      ...(trimmedSubpath ? { subpath: trimmedSubpath } : {}),
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      data-git-import-form
      className="p-3 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-2.5 shadow-[var(--shadow-xs)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
          <span>{t('ext.git.title')}</span>
        </div>
        <span className="text-[11px] text-[var(--text-muted)]">{t('ext.git.hint')}</span>
      </div>

      {error && (
        <div
          role="alert"
          data-git-import-error
          className="px-2.5 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-[11px] flex items-center justify-between gap-2"
        >
          <span className="min-w-0 break-words">{error}</span>
          {onDismissError && (
            <button
              type="button"
              onClick={onDismissError}
              aria-label={t('ext.git.closeErrAria')}
              className="shrink-0 rounded p-0.5 hover:bg-rose-500/15 cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      )}

      <div className="space-y-2">
        <div className="space-y-1">
          <label htmlFor="ext-git-url" className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t('ext.git.urlLabel')}
          </label>
          <input
            id="ext-git-url"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/owner/repo.git"
            disabled={importing}
            required
            className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="space-y-1">
            <label htmlFor="ext-git-ref" className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {t('ext.git.refLabel')}
            </label>
            <input
              id="ext-git-ref"
              type="text"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              placeholder="main"
              disabled={importing}
              className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="ext-git-subpath" className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {t('ext.git.subLabel')}
            </label>
            <input
              id="ext-git-subpath"
              type="text"
              value={subpath}
              onChange={(e) => setSubpath(e.target.value)}
              placeholder="extensions/my-ext"
              disabled={importing}
              className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] disabled:opacity-50"
            />
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 pt-0.5">
        <button
          type="button"
          onClick={onCancel}
          disabled={importing}
          className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
        >
          {t('common.cancel')}
        </button>
        <button
          type="submit"
          disabled={importing || !url.trim()}
          className="px-3 py-1 rounded-md bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{importing ? t('ext.tab.importing') : t('ext.git.start')}</span>
        </button>
      </div>
    </form>
  );
};
