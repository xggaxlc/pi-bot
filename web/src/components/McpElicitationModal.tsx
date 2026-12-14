import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, ShieldAlert } from 'lucide-react';
import type { McpElicitationAction, McpElicitationPropertySchema, McpElicitationRequest } from '../../../src/contracts/mcp';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { removeMcpElicitation, useMcpElicitations } from '../app/mcpElicitationStore';
import { InlineMarkdown } from './InlineMarkdown';

function buildInitialValues(request: McpElicitationRequest | undefined): Record<string, string | boolean | number> {
  if (!request?.requestedSchema?.properties) return {};
  const initial: Record<string, string | boolean | number> = {};
  for (const [key, prop] of Object.entries(request.requestedSchema.properties)) {
    if (prop.default !== undefined) {
      initial[key] = prop.default;
    } else if (prop.type !== 'boolean') {
      initial[key] = '';
    }
  }
  return initial;
}

export const McpElicitationModal: React.FC = () => {
  const elicitations = useMcpElicitations();
  const current = elicitations[0];
  const [values, setValues] = useState<Record<string, string | boolean | number>>(() => buildInitialValues(current));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setValues(buildInitialValues(current));
    setTouched(new Set());
    setError(null);
    setSubmitting(false);
    if (current?.id) {
      dialogRef.current?.focus();
    }
  }, [current?.id]);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        void submitDecision('cancel');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current?.id, submitting]);

  const properties = useMemo(() => {
    if (!current?.requestedSchema?.properties) return [];
    return Object.entries(current.requestedSchema.properties);
  }, [current]);

  const requiredSet = useMemo(
    () => new Set(current?.requestedSchema?.required ?? []),
    [current],
  );

  if (!current) return null;

  const submitDecision = async (action: McpElicitationAction) => {
    if (submitting) return;
    setError(null);

    let payloadContent: Record<string, unknown> | undefined;
    if (action === 'accept' && properties.length > 0) {
      const nextContent: Record<string, unknown> = {};
      for (const [key, prop] of properties) {
        const rawVal = values[key];
        const isRequired = requiredSet.has(key);

        if (prop.type === 'boolean') {
          if (prop.default === undefined && !touched.has(key)) {
            if (isRequired) {
              setError(t('mcp.elicitation.validationError'));
              return;
            }
            continue;
          }
          nextContent[key] = Boolean(rawVal);
          continue;
        }

        if (prop.type === 'number' || prop.type === 'integer') {
          if (rawVal === '' || rawVal === undefined) {
            if (isRequired) {
              setError(t('mcp.elicitation.validationError'));
              return;
            }
            continue;
          }
          const numVal = Number(rawVal);
          if (!Number.isFinite(numVal) || (prop.type === 'integer' && !Number.isInteger(numVal))) {
            setError(t('mcp.elicitation.validationError'));
            return;
          }
          nextContent[key] = numVal;
          continue;
        }

        const strVal = rawVal === undefined ? '' : String(rawVal);
        if (strVal === '') {
          if (isRequired) {
            setError(t('mcp.elicitation.validationError'));
            return;
          }
          continue;
        }
        nextContent[key] = strVal;
      }
      payloadContent = nextContent;
    }

    if (action === 'accept' && payloadContent && current.requestedSchema?.properties) {
      for (const [key, prop] of Object.entries(current.requestedSchema.properties)) {
        const val = payloadContent[key];
        if (val === undefined) continue;
        const label = prop.title || key;
        if (prop.enum && !prop.enum.some((x) => String(x) === String(val))) {
          setError(`${label}: invalid option`);
          return;
        }
        if (typeof val === 'string') {
          if (prop.minLength !== undefined && val.length < prop.minLength) {
            setError(`${label}: minLength ${prop.minLength}`);
            return;
          }
          if (prop.maxLength !== undefined && val.length > prop.maxLength) {
            setError(`${label}: maxLength ${prop.maxLength}`);
            return;
          }
        }
        if (typeof val === 'number') {
          if (prop.minimum !== undefined && val < prop.minimum) {
            setError(`${label}: minimum ${prop.minimum}`);
            return;
          }
          if (prop.maximum !== undefined && val > prop.maximum) {
            setError(`${label}: maximum ${prop.maximum}`);
            return;
          }
        }
      }
    }

    setSubmitting(true);
    try {
      const res = await api<{ ok?: boolean; action?: McpElicitationAction }>(
        `/api/mcp/elicitations/${encodeURIComponent(current.id)}/decide`,
        {
          method: 'POST',
          body: JSON.stringify({
            action,
            ...(payloadContent ? { content: payloadContent } : {}),
          }),
        },
      );
      if (action === 'accept' && res?.action === 'decline') {
        setError('输入不合法，已拒绝');
        setSubmitting(false);
        return;
      }
      removeMcpElicitation(current.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const updateFieldValue = (key: string, nextValue: string | boolean | number) => {
    setValues((prev) => ({ ...prev, [key]: nextValue }));
    setTouched((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const renderField = (key: string, prop: McpElicitationPropertySchema) => {
    const label = prop.title || key;
    const isRequired = requiredSet.has(key);
    const val = values[key];

    if (prop.type === 'boolean') {
      return (
        <label key={key} className="flex items-start gap-2.5 cursor-pointer select-none py-1">
          <input
            type="checkbox"
            checked={Boolean(val)}
            disabled={submitting}
            onChange={(e) => updateFieldValue(key, e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-border accent-accent"
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-ink">
              {label}
              {isRequired && <span className="ml-1 text-xs text-danger">*</span>}
            </div>
            {prop.description && <p className="text-xs text-muted mt-0.5">{prop.description}</p>}
          </div>
        </label>
      );
    }

    if (prop.enum && prop.enum.length > 0) {
      return (
        <div key={key} className="space-y-1">
          <label className="block text-sm font-medium text-ink">
            {label}
            {isRequired && <span className="ml-1 text-xs text-danger">*</span>}
          </label>
          {prop.description && <p className="text-xs text-muted">{prop.description}</p>}
          <select
            value={val === undefined ? '' : String(val)}
            disabled={submitting}
            onChange={(e) => {
              const selected = prop.enum?.find((item) => String(item) === e.target.value);
              updateFieldValue(key, selected !== undefined ? selected : e.target.value);
            }}
            className="w-full rounded-[var(--radius-md)] border border-border bg-surface px-3 py-1.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent"
          >
            <option value="">{t('mcp.elicitation.selectPlaceholder')}</option>
            {prop.enum.map((optVal, idx) => (
              <option key={String(optVal)} value={String(optVal)}>
                {prop.enumNames?.[idx] ?? String(optVal)}
              </option>
            ))}
          </select>
        </div>
      );
    }

    const inputType = prop.type === 'number' || prop.type === 'integer' ? 'number' : 'text';
    return (
      <div key={key} className="space-y-1">
        <label className="block text-sm font-medium text-ink">
          {label}
          {isRequired && <span className="ml-1 text-xs text-danger">*</span>}
        </label>
        {prop.description && <p className="text-xs text-muted">{prop.description}</p>}
        <input
          type={inputType}
          step={prop.type === 'integer' ? 1 : undefined}
          value={val === undefined ? '' : String(val)}
          disabled={submitting}
          onChange={(e) => updateFieldValue(key, e.target.value)}
          className="w-full rounded-[var(--radius-md)] border border-border bg-surface px-3 py-1.5 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent"
        />
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => void submitDecision('cancel')}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-elicitation-title"
        className="w-full max-w-md rounded-[var(--radius-lg)] border border-border bg-panel shadow-xl overflow-hidden focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="h-4 w-4 text-accent shrink-0" />
            <h3 id="mcp-elicitation-title" className="text-sm font-semibold text-ink truncate">{t('mcp.elicitation.title')}</h3>
            {elicitations.length > 1 && (
              <span className="rounded-full bg-surface px-2 py-0.5 text-xs text-muted">
                {t('mcp.elicitation.queue', { current: 1, total: elicitations.length })}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => void submitDecision('cancel')}
            disabled={submitting}
            className="rounded-[var(--radius-md)] p-1 text-muted hover:bg-surface hover:text-ink transition-colors"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 max-h-[70vh] overflow-y-auto">
          <div className="text-xs font-medium text-muted">
            {t('mcp.elicitation.server', { name: current.serverName })}
          </div>
          {current.message && (
            <div className="text-sm text-ink break-words"><InlineMarkdown text={current.message} /></div>
          )}
          {properties.length > 0 && (
            <div className="space-y-3 pt-1">
              {properties.map(([key, prop]) => renderField(key, prop))}
            </div>
          )}
          {error && <p className="text-xs text-danger">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3 bg-surface/40">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submitDecision('decline')}
            className="rounded-[var(--radius-md)] border border-border bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-panel transition-colors disabled:opacity-50"
          >
            {t('mcp.elicitation.decline')}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submitDecision('accept')}
            className="rounded-[var(--radius-md)] bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {submitting ? t('mcp.elicitation.submitting') : t('mcp.elicitation.allow')}
          </button>
        </div>
      </div>
    </div>
  );
};
