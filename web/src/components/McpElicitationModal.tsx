import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { McpElicitationAction, McpElicitationPropertySchema, McpElicitationRequest } from '../../../src/contracts/mcp';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { removeMcpElicitation, useMcpElicitations } from '../app/mcpElicitationStore';
import { Button } from '../ui/Button';
import { DialogShell } from '../ui/DialogShell';
import { Select } from '../ui/Select';
import { ErrorBoundary } from './ErrorBoundary';
import { InlineMarkdown } from './InlineMarkdown';

const FIELD_INPUT_CLASS =
  'w-full h-9 px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] hover:border-[var(--border-strong)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed';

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
  const { t } = useI18n();
  const elicitations = useMcpElicitations();
  const current = elicitations[0];
  const [values, setValues] = useState<Record<string, string | boolean | number>>(() => buildInitialValues(current));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setValues(buildInitialValues(current));
    setTouched(new Set());
    setError(null);
    setSubmitting(false);
  }, [current?.id]);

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
        const label = prop.title || key;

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

        if (prop.enum && prop.enum.length > 0 && (rawVal === '' || rawVal === undefined)) {
          if (isRequired) {
            setError(t('mcp.elicitation.selectRequired', { label }));
            return;
          }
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
    setError(null);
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
    const fieldId = `mcp-elicitation-field-${key}`;

    if (prop.type === 'boolean') {
      return (
        <label
          key={key}
          className="flex min-h-9 items-start gap-2.5 cursor-pointer select-none rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 hover:border-[var(--border-strong)] transition-colors"
        >
          <input
            type="checkbox"
            checked={Boolean(val)}
            disabled={submitting}
            onChange={(e) => updateFieldValue(key, e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 rounded-[var(--radius-xs)] border-[var(--border-strong)] accent-[var(--accent-brand)] cursor-pointer disabled:cursor-not-allowed"
          />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              {label}
              {isRequired && <span className="ml-1 text-[var(--danger-fill,#e11d48)]">*</span>}
            </div>
            {prop.description && (
              <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">{prop.description}</p>
            )}
          </div>
        </label>
      );
    }

    if (prop.enum && prop.enum.length > 0) {
      return (
        <div key={key} className="space-y-1.5">
          <label htmlFor={fieldId} className="block text-xs font-medium text-[var(--text-secondary)]">
            {label}
            {isRequired && <span className="ml-1 text-[var(--danger-fill,#e11d48)]">*</span>}
          </label>
          <Select
            id={fieldId}
            value={val === undefined ? '' : String(val)}
            disabled={submitting}
            onChange={(e) => {
              const selected = prop.enum?.find((item) => String(item) === e.target.value);
              updateFieldValue(key, selected !== undefined ? selected : e.target.value);
            }}
          >
            <option value="">{t('mcp.elicitation.selectPlaceholder')}</option>
            {prop.enum.map((optVal, idx) => (
              <option key={String(optVal)} value={String(optVal)}>
                {prop.enumNames?.[idx] ?? String(optVal)}
              </option>
            ))}
          </Select>
          {prop.description && (
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{prop.description}</p>
          )}
        </div>
      );
    }

    const inputType = prop.type === 'number' || prop.type === 'integer' ? 'number' : 'text';
    return (
      <div key={key} className="space-y-1.5">
        <label htmlFor={fieldId} className="block text-xs font-medium text-[var(--text-secondary)]">
          {label}
          {isRequired && <span className="ml-1 text-[var(--danger-fill,#e11d48)]">*</span>}
        </label>
        <input
          id={fieldId}
          type={inputType}
          step={prop.type === 'integer' ? 1 : undefined}
          value={val === undefined ? '' : String(val)}
          disabled={submitting}
          onChange={(e) => updateFieldValue(key, e.target.value)}
          className={FIELD_INPUT_CLASS}
        />
        {prop.description && (
          <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{prop.description}</p>
        )}
      </div>
    );
  };

  return (
    <DialogShell
      open={Boolean(current)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          void submitDecision('cancel');
        }
      }}
      maxWidthClassName="max-w-md"
      title={
        <span className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="h-4 w-4 text-[var(--accent-brand)] shrink-0" />
            <span className="truncate">{t('mcp.elicitation.title')}</span>
          </span>
          {elicitations.length > 1 && (
            <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
              {t('mcp.elicitation.queue', { current: 1, total: elicitations.length })}
            </span>
          )}
        </span>
      }
      description={t('mcp.elicitation.server', { name: current.serverName })}
      footer={
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void submitDecision('cancel')}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void submitDecision('decline')}
          >
            {t('mcp.elicitation.decline')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={submitting}
            disabled={submitting}
            onClick={() => void submitDecision('accept')}
          >
            {submitting ? t('mcp.elicitation.submitting') : t('mcp.elicitation.allow')}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {current.message && (
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[13px] leading-relaxed text-[var(--text-primary)] break-words">
            <ErrorBoundary fallback={<p className="m-0 whitespace-pre-wrap">{current.message}</p>}>
              <Suspense fallback={<p className="m-0 whitespace-pre-wrap">{current.message}</p>}>
                <InlineMarkdown text={current.message} />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
        {properties.length > 0 && (
          <div className="space-y-3">
            {properties.map(([key, prop]) => renderField(key, prop))}
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="rounded-[var(--radius-md)] border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
          >
            {error}
          </p>
        )}
      </div>
    </DialogShell>
  );
};
