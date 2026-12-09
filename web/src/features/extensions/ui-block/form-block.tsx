import React, { useEffect, useId, useState } from 'react';
import { Lock } from 'lucide-react';
import type { ExtensionActionPayload, UiBlock, UiFormField } from '../../../types';
import { SecretInput } from '../../../components/SecretInput';
import { useI18n } from '../../../lib/i18n';

function defaultFieldValue(field: UiFormField): string | number | boolean {
  if (field.type === 'secret') return '';
  if (field.defaultValue !== undefined) return field.defaultValue;
  if (field.type === 'toggle') return false;
  if (field.type === 'select') return field.options?.[0]?.value ?? '';
  return '';
}

function initialFormValues(fields: readonly UiFormField[]): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    out[field.name] = defaultFieldValue(field);
  }
  return out;
}

export const FormBlockView: React.FC<{
  block: Extract<UiBlock, { type: 'form' }>;
  disabled?: boolean;
  allowSecretFields?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}> = ({ block, disabled = false, allowSecretFields = true, onAction }) => {
  const fields = Array.isArray(block.fields) ? block.fields : [];
  const effectiveDisabled = disabled || !onAction;
  const idPrefix = useId();
  const { t } = useI18n();
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() =>
    initialFormValues(fields),
  );
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setValues((prev) => {
      const next: Record<string, string | number | boolean> = {};
      for (const field of fields) {
        if (field.name in prev) {
          next[field.name] = prev[field.name]!;
        } else {
          next[field.name] = defaultFieldValue(field);
        }
      }
      return next;
    });
    setRevealedSecrets((prev) => {
      const validSecrets = new Set(fields.filter((f) => f.type === 'secret').map((f) => f.name));
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (validSecrets.has(key) && val) next[key] = true;
      }
      return next;
    });
  }, [fields]);

  const wipeSecretFields = () => {
    const hasSecret = fields.some((f) => f.type === 'secret');
    if (!hasSecret) return;
    setValues((prev) => {
      const next = { ...prev };
      for (const field of fields) {
        if (field.type === 'secret') next[field.name] = '';
      }
      return next;
    });
    setRevealedSecrets({});
  };

  const hasBlockedSecret = !allowSecretFields && fields.some((f) => f.type === 'secret');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveDisabled) return;
    if (hasBlockedSecret) {
      setValidationError(t('ws.ext.secretBlockedArea'));
      return;
    }
    for (const field of fields) {
      const raw = values[field.name];
      if (field.type === 'toggle') {
        if (field.required && !raw) {
          setValidationError(t('ws.ext.checkRequired', { label: field.label }));
          return;
        }
        continue;
      }
      if (field.required && (raw === undefined || raw === null || String(raw).trim() === '')) {
        setValidationError(t('ws.ext.fillRequired', { label: field.label }));
        return;
      }
      if (field.type === 'number' && raw !== '' && raw !== undefined && raw !== null) {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setValidationError(t('ws.ext.validNumber', { label: field.label }));
          return;
        }
      }
    }
    setValidationError('');
    const payloadValues: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = values[field.name];
      if (field.type === 'number') {
        const num = Number(raw);
        payloadValues[field.name] = raw === '' || !Number.isFinite(num) ? undefined : num;
      } else {
        payloadValues[field.name] = raw;
      }
    }
    try {
      await onAction({ actionId: block.id, values: payloadValues });
    } finally {
      wipeSecretFields();
    }
  };

  const handleCancel = () => {
    if (effectiveDisabled) return;
    wipeSecretFields();
    void onAction({ actionId: `${block.id}:cancel` });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5" data-ui-block="form" data-form-id={block.id}>
      {fields.map((field) => {
        const fieldId = `${idPrefix}-${field.name}`;
        const raw = values[field.name];
        const isSecret = field.type === 'secret';
        const visible = Boolean(revealedSecrets[field.name]);
        return (
          <div key={field.name} className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={fieldId} className="text-xs font-medium text-[var(--text-primary)] flex items-center gap-1">
                {isSecret ? <Lock className="w-3 h-3 text-indigo-500 shrink-0" /> : null}
                <span>{field.label}</span>
                {field.required ? <span className="text-rose-500">*</span> : null}
              </label>
              {isSecret && field.secretKeyHint ? (
                <span className="font-mono text-[10.5px] text-[var(--text-muted)] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
                  {field.secretKeyHint}
                </span>
              ) : null}
            </div>

            {field.description ? (
              <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{field.description}</p>
            ) : null}

            {field.type === 'textarea' ? (
              <textarea
                id={fieldId}
                rows={3}
                disabled={effectiveDisabled}
                value={String(raw ?? '')}
                placeholder={field.placeholder}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] resize-y disabled:opacity-55 disabled:cursor-not-allowed"
              />
            ) : field.type === 'select' ? (
              <select
                id={fieldId}
                disabled={effectiveDisabled}
                value={String(raw ?? '')}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
              >
                {(Array.isArray(field.options) ? field.options : []).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : field.type === 'toggle' ? (
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
                <input
                  id={fieldId}
                  type="checkbox"
                  disabled={effectiveDisabled}
                  checked={Boolean(raw)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.checked }))}
                  className="rounded border-[var(--border-strong)] accent-[var(--accent-brand)]"
                />
                <span>{field.placeholder || (raw ? t('ws.ext.switchOn') : t('ws.ext.switchOff'))}</span>
              </label>
            ) : isSecret && !allowSecretFields ? (
              <div
                className="px-2.5 py-1.5 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200"
                data-secret-field-blocked=""
              >
                {t('ws.ext.secretBanner')}
              </div>
            ) : isSecret ? (
              <SecretInput
                id={fieldId}
                value={String(raw ?? '')}
                onChange={(next) => setValues((prev) => ({ ...prev, [field.name]: next }))}
                disabled={effectiveDisabled}
                placeholder={field.placeholder || t('ws.ext.secretPlaceholder')}
                toggleLabel={t('ws.ext.secretToggleInput')}
                revealed={visible}
                onRevealedChange={(next) =>
                  setRevealedSecrets((prev) => ({ ...prev, [field.name]: next }))
                }
                className="w-full px-3 py-1.5 pr-9 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
              />
            ) : (
              <input
                id={fieldId}
                type={field.type === 'number' ? 'number' : 'text'}
                disabled={effectiveDisabled}
                value={String(raw ?? '')}
                placeholder={field.placeholder}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
              />
            )}
          </div>
        );
      })}

      {validationError ? (
        <p className="text-[11px] text-rose-600 dark:text-rose-400" role="alert">
          {validationError}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-0.5">
        {block.cancelLabel ? (
          <button
            type="button"
            disabled={effectiveDisabled}
            onClick={handleCancel}
            className="px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {block.cancelLabel}
          </button>
        ) : null}
        <button
          type="submit"
          disabled={effectiveDisabled || hasBlockedSecret}
          className="px-3 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
        >
          {block.submitLabel || t('ws.ext.submit')}
        </button>
      </div>
    </form>
  );
};
