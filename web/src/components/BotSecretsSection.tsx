import React, { useEffect, useState } from 'react';
import { KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { t, useI18n } from '../lib/i18n';
import { BlankSecretNotice } from './BlankSecretNotice';
import { SecretInput } from './SecretInput';
import { deleteBotSecret, listBotSecrets, putBotSecret } from '../lib/api';
import type { SecretMeta } from '../types';

export interface BotSecretsSectionProps {
  botId: string;
  active: boolean;
}

function formatMetaTime(ms?: number): string {
  if (!ms || ms <= 0) return t('dialogs.secrets.unused');
  const d = new Date(ms);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const BotSecretsSection: React.FC<BotSecretsSectionProps> = ({ botId, active }) => {
  const { t } = useI18n();
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);

  const [nameDraft, setNameDraft] = useState('');
  const [labelDraft, setLabelDraft] = useState('');
  const [valueDraft, setValueDraft] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState('');

  useEffect(() => {
    setNameDraft('');
    setLabelDraft('');
    setValueDraft('');
    setShowValue(false);
    setError('');
    setNotice('');
  }, [botId, active]);

  useEffect(() => {
    if (!active || !botId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    listBotSecrets(botId)
      .then((res) => {
        if (!cancelled) setSecrets(res.secrets ?? []);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : t('dialogs.secrets.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, botId, reloadSeq]);

  const handleSave = async () => {
    const key = nameDraft.trim().toUpperCase();
    if (!key || !valueDraft || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await putBotSecret(botId, key, {
        value: valueDraft,
        ...(labelDraft.trim() ? { label: labelDraft.trim() } : {}),
      });
      setValueDraft('');
      setShowValue(false);
      setNameDraft('');
      setLabelDraft('');
      setNotice(t('dialogs.secrets.savedNotice', { key }));
      setReloadSeq((n) => n + 1);
    } catch (err) {
      setValueDraft('');
      setShowValue(false);
      setError(err instanceof Error ? err.message : t('dialogs.secrets.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (deletingName) return;
    setDeletingName(name);
    setError('');
    setNotice('');
    try {
      await deleteBotSecret(botId, name);
      setNotice(t('dialogs.secrets.revokedNotice', { name }));
      setReloadSeq((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dialogs.secrets.deleteFailed'));
    } finally {
      setDeletingName('');
    }
  };

  return (
    <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3.5" aria-labelledby="edit-bot-secrets">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <h3 id="edit-bot-secrets" className="font-medium text-[var(--text-primary)]">
            {t('dialogs.secrets.title')}
          </h3>
          <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            {t('dialogs.secrets.count', { count: secrets.length })}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setReloadSeq((n) => n + 1)}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          {t('common.refresh')}
        </button>
      </div>

      <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        {t('dialogs.secrets.desc')}
      </p>

      {error ? (
        <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400 break-words">{notice}</p>
      ) : null}

      {loading && secrets.length === 0 ? (
        <div className="space-y-1.5">
          {[0, 1].map((row) => (
            <div key={row} className="h-9 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] animate-pulse" />
          ))}
        </div>
      ) : secrets.length === 0 ? (
        <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] px-3 py-3 text-center text-[10.5px] text-[var(--text-muted)]">
          {t('dialogs.secrets.empty')}
        </p>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {secrets.map((secret) => (
            <div key={secret.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="font-mono font-medium text-[var(--text-primary)]">{secret.name}</code>
                  {secret.label ? (
                    <span className="text-[11px] text-[var(--text-secondary)] truncate">{secret.label}</span>
                  ) : null}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  {t('dialogs.secrets.meta', { updated: formatMetaTime(secret.updatedAt), used: formatMetaTime(secret.lastUsedAt) })}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(secret.name);
                    setLabelDraft(secret.label ?? '');
                    setValueDraft('');
                    setNotice('');
                    setError('');
                  }}
                  className="px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {t('dialogs.secrets.rotate')}
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(secret.name)}
                  disabled={deletingName === secret.name}
                  aria-label={t('dialogs.secrets.revokeAria', { name: secret.name })}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  {t('dialogs.secrets.revoke')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value.toUpperCase())}
            placeholder={t('dialogs.secrets.namePlaceholder')}
            aria-label={t('dialogs.secrets.nameAria')}
            spellCheck={false}
            className="px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
          />
          <input
            type="text"
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder={t('dialogs.secrets.labelPlaceholder')}
            aria-label={t('dialogs.secrets.labelAria')}
            className="px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
          />
        </div>
        <div className="flex items-center gap-2">
          <SecretInput
            value={valueDraft}
            onChange={setValueDraft}
            placeholder={t('dialogs.secrets.valuePlaceholder')}
            ariaLabel={t('dialogs.secrets.valueAria')}
            toggleLabel={t('dialogs.secrets.valueAria')}
            revealed={showValue}
            onRevealedChange={setShowValue}
            wrapperClassName="relative flex-1 flex items-center"
            toggleClassName="absolute right-1.5 p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            className="w-full px-2.5 py-1.5 pr-8 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
          />
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !nameDraft.trim() || !valueDraft}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {saving ? t('common.saving') : t('dialogs.secrets.saveBtn')}
          </button>
        </div>
        <BlankSecretNotice value={valueDraft} />
      </div>
    </section>
  );
};
