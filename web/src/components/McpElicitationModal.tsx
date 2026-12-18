import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { McpElicitationAction, McpElicitationPropertySchema, McpElicitationRequest } from '../../../src/contracts/mcp';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { cn } from '../lib/utils';
import { removeMcpElicitation, useMcpElicitations } from '../app/mcpElicitationStore';
import { Button, type ButtonVariant } from '../ui/Button';
import { DialogShell } from '../ui/DialogShell';
import { ErrorBoundary } from './ErrorBoundary';
import { InlineMarkdown } from './InlineMarkdown';

const FIELD_INPUT_CLASS =
  'w-full h-9 px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--border-strong)] hover:border-[var(--border-strong)] transition-colors disabled:opacity-60 disabled:cursor-not-allowed';

type ElicitationScalarValue = string | number | boolean;
type ElicitationFieldValue = ElicitationScalarValue | ElicitationScalarValue[];

interface EnumOptionItem {
  value: ElicitationScalarValue;
  label: string;
}

function getEnumOptions(prop: McpElicitationPropertySchema | undefined): EnumOptionItem[] {
  if (!prop) return [];
  if (prop.enum && prop.enum.length > 0) {
    return prop.enum.map((value, idx) => ({
      value,
      label: prop.enumNames?.[idx] ?? String(value),
    }));
  }
  if (prop.oneOf && prop.oneOf.length > 0) {
    return prop.oneOf.map((option) => ({
      value: option.const,
      label: option.title ?? String(option.const),
    }));
  }
  if (prop.anyOf && prop.anyOf.length > 0) {
    return prop.anyOf.map((option) => ({
      value: option.const,
      label: option.title ?? String(option.const),
    }));
  }
  return [];
}

function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

function isQuickConfirmationElicitation(
  request: McpElicitationRequest | undefined,
  properties: Array<[string, McpElicitationPropertySchema]>,
): boolean {
  if (!request || properties.length !== 1) return false;
  const [, singleProp] = properties[0];
  const options = getEnumOptions(singleProp);
  if (options.length === 0) return false;
  const isExplicitConfirmation =
    typeof request._meta === 'object' &&
    request._meta !== null &&
    !Array.isArray(request._meta) &&
    request._meta.isConfirmation === true;
  return options.length <= 4 || isExplicitConfirmation;
}

function getQuickActionVariant(index: number): ButtonVariant {
  if (index === 0) return 'primary';
  if (index === 1) return 'secondary';
  return 'outline';
}

function buildInitialValues(request: McpElicitationRequest | undefined): Record<string, ElicitationFieldValue> {
  if (!request?.requestedSchema?.properties) return {};
  const initial: Record<string, ElicitationFieldValue> = {};
  for (const [key, prop] of Object.entries(request.requestedSchema.properties)) {
    if (prop.default !== undefined) {
      initial[key] = Array.isArray(prop.default) ? [...prop.default] : prop.default;
    } else if (prop.type === 'array') {
      initial[key] = [];
    } else if (getEnumOptions(prop).length > 0 || prop.type !== 'boolean') {
      initial[key] = '';
    }
  }
  return initial;
}

export const McpElicitationModal: React.FC = () => {
  const { t } = useI18n();
  const elicitations = useMcpElicitations();
  const current = elicitations[0];
  const [values, setValues] = useState<Record<string, ElicitationFieldValue>>(() => buildInitialValues(current));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [submittingOptionIndex, setSubmittingOptionIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const radioRefs = useRef<Record<string, Array<HTMLButtonElement | null>>>({});

  useEffect(() => {
    setValues(buildInitialValues(current));
    setTouched(new Set());
    setError(null);
    setSubmitting(false);
    setSubmittingOptionIndex(null);
    radioRefs.current = {};
  }, [current?.id]);

  const properties = useMemo(() => {
    if (!current?.requestedSchema?.properties) return [];
    return Object.entries(current.requestedSchema.properties);
  }, [current]);

  const requiredSet = useMemo(
    () => new Set(current?.requestedSchema?.required ?? []),
    [current],
  );

  const isQuickMode = isQuickConfirmationElicitation(current, properties);

  if (!current) return null;

  const submitDecision = async (
    action: McpElicitationAction,
    directContent?: Record<string, unknown>,
    optionIndex?: number,
  ) => {
    if (submitting) return;
    setError(null);

    let payloadContent: Record<string, unknown> | undefined;
    if (action === 'accept' && directContent !== undefined) {
      payloadContent = directContent;
    } else if (action === 'accept' && properties.length > 0) {
      const nextContent: Record<string, unknown> = {};
      for (const [key, prop] of properties) {
        const rawVal = values[key];
        const isRequired = requiredSet.has(key);
        const label = prop.title || key;

        if (prop.type === 'array') {
          const selectedValues = Array.isArray(rawVal) ? rawVal : [];
          if (selectedValues.length === 0) {
            if (prop.minItems !== undefined && prop.minItems > 0) {
              setError(t('mcp.elicitation.minItems', { label, min: prop.minItems }));
              return;
            }
            if (isRequired) {
              setError(t('mcp.elicitation.selectRequired', { label }));
              return;
            }
            continue;
          }
          if (prop.minItems !== undefined && selectedValues.length < prop.minItems) {
            setError(t('mcp.elicitation.minItems', { label, min: prop.minItems }));
            return;
          }
          if (prop.maxItems !== undefined && selectedValues.length > prop.maxItems) {
            setError(t('mcp.elicitation.maxItems', { label, max: prop.maxItems }));
            return;
          }
          const itemOptions = getEnumOptions(prop.items);
          if (itemOptions.length > 0) {
            const mappedValues: ElicitationScalarValue[] = [];
            for (const selected of selectedValues) {
              const matched = itemOptions.find((item) => String(item.value) === String(selected));
              if (matched === undefined) {
                setError(t('mcp.elicitation.invalidOption', { label }));
                return;
              }
              mappedValues.push(matched.value);
            }
            nextContent[key] = mappedValues;
          } else {
            nextContent[key] = selectedValues;
          }
          continue;
        }

        const enumOptions = getEnumOptions(prop);
        if (enumOptions.length > 0) {
          if (rawVal === '' || rawVal === undefined) {
            if (isRequired) {
              setError(t('mcp.elicitation.selectRequired', { label }));
              return;
            }
            continue;
          }
          const matched = enumOptions.find((item) => String(item.value) === String(rawVal));
          nextContent[key] = matched !== undefined ? matched.value : rawVal;
          continue;
        }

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
        if (Array.isArray(val)) {
          if (prop.minItems !== undefined && val.length < prop.minItems) {
            setError(t('mcp.elicitation.minItems', { label, min: prop.minItems }));
            return;
          }
          if (prop.maxItems !== undefined && val.length > prop.maxItems) {
            setError(t('mcp.elicitation.maxItems', { label, max: prop.maxItems }));
            return;
          }
          const itemOptions = getEnumOptions(prop.items);
          if (itemOptions.length > 0 && !val.every((item) => itemOptions.some((x) => String(x.value) === String(item)))) {
            setError(t('mcp.elicitation.invalidOption', { label }));
            return;
          }
          continue;
        }
        const enumOptions = getEnumOptions(prop);
        if (enumOptions.length > 0 && !enumOptions.some((x) => String(x.value) === String(val))) {
          setError(t('mcp.elicitation.invalidOption', { label }));
          return;
        }
        if (typeof val === 'string') {
          const length = countUnicodeCodePoints(val);
          if (prop.minLength !== undefined && length < prop.minLength) {
            setError(t('mcp.elicitation.minLength', { label, min: prop.minLength }));
            return;
          }
          if (prop.maxLength !== undefined && length > prop.maxLength) {
            setError(t('mcp.elicitation.maxLength', { label, max: prop.maxLength }));
            return;
          }
        }
        if (typeof val === 'number') {
          if (prop.minimum !== undefined && val < prop.minimum) {
            setError(t('mcp.elicitation.minimum', { label, min: prop.minimum }));
            return;
          }
          if (prop.maximum !== undefined && val > prop.maximum) {
            setError(t('mcp.elicitation.maximum', { label, max: prop.maximum }));
            return;
          }
        }
      }
    }

    setSubmittingOptionIndex(optionIndex ?? null);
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
        setError(t('mcp.elicitation.declinedInvalid'));
        setSubmitting(false);
        setSubmittingOptionIndex(null);
        return;
      }
      removeMcpElicitation(current.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
      setSubmittingOptionIndex(null);
    }
  };

  const updateFieldValue = (key: string, nextValue: ElicitationFieldValue) => {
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

    if (prop.type === 'array') {
      const itemOptions = getEnumOptions(prop.items);
      const selectedValues = Array.isArray(val) ? val : [];
      const labelId = `${fieldId}-label`;
      const descId = `${fieldId}-desc`;
      const toggleOption = (optionValue: ElicitationScalarValue) => {
        const idx = selectedValues.findIndex((selected) => String(selected) === String(optionValue));
        const nextValues = idx >= 0
          ? selectedValues.filter((_, i) => i !== idx)
          : [...selectedValues, optionValue];
        updateFieldValue(key, nextValues);
      };
      return (
        <div key={key} className="space-y-1.5">
          <div id={labelId} className="block text-xs font-medium text-[var(--text-secondary)]">
            {label}
            {isRequired && <span className="ml-1 text-[var(--danger-fill,#e11d48)]">*</span>}
          </div>
          <div
            id={fieldId}
            role="group"
            aria-labelledby={labelId}
            aria-describedby={prop.description ? descId : undefined}
            aria-required={isRequired || undefined}
            className="flex flex-wrap gap-2"
          >
            {itemOptions.map((opt, idx) => {
              const selected = selectedValues.some((value) => String(value) === String(opt.value));
              return (
                <button
                  key={`${idx}-${String(opt.value)}`}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  disabled={submitting}
                  onClick={() => toggleOption(opt.value)}
                  className={cn(
                    'inline-flex min-h-9 max-w-full items-center justify-center rounded-[var(--radius-md)] border px-3 py-1.5 text-left text-xs font-medium whitespace-normal break-words leading-snug transition-colors select-none cursor-pointer',
                    'active:scale-[0.98] disabled:active:scale-100 disabled:opacity-50 disabled:cursor-not-allowed',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-elevated)]',
                    selected
                      ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] shadow-xs'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {prop.description && (
            <p id={descId} className="text-[11px] leading-relaxed text-[var(--text-muted)]">{prop.description}</p>
          )}
        </div>
      );
    }

    const enumOptions = getEnumOptions(prop);
    if (enumOptions.length > 0) {
      const hasSelection = val !== undefined && val !== '';
      const selectedIndex = hasSelection
        ? enumOptions.findIndex((item) => String(item.value) === String(val))
        : -1;
      const labelId = `${fieldId}-label`;
      const descId = `${fieldId}-desc`;

      const selectEnumOption = (optionValue: string | number | boolean) => {
        const matched = enumOptions.find((item) => String(item.value) === String(optionValue));
        updateFieldValue(key, matched !== undefined ? matched.value : optionValue);
      };

      const handleRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
        if (submitting || enumOptions.length === 0) return;
        let nextIdx = -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          nextIdx = (currentIdx + 1) % enumOptions.length;
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          nextIdx = (currentIdx - 1 + enumOptions.length) % enumOptions.length;
        } else if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = enumOptions.length - 1;
        }
        if (nextIdx >= 0) {
          e.preventDefault?.();
          selectEnumOption(enumOptions[nextIdx]!.value);
          radioRefs.current[key]?.[nextIdx]?.focus?.();
        }
      };

      return (
        <div key={key} className="space-y-1.5">
          <div id={labelId} className="block text-xs font-medium text-[var(--text-secondary)]">
            {label}
            {isRequired && <span className="ml-1 text-[var(--danger-fill,#e11d48)]">*</span>}
          </div>
          <div
            id={fieldId}
            role="radiogroup"
            aria-labelledby={labelId}
            aria-describedby={prop.description ? descId : undefined}
            aria-required={isRequired || undefined}
            className="flex flex-wrap gap-2"
          >
            {enumOptions.map((opt, idx) => {
              const selected = selectedIndex === idx;
              const optionLabel = opt.label;
              const isTabStop = selectedIndex >= 0 ? selected : idx === 0;
              return (
                <button
                  key={`${idx}-${String(opt.value)}`}
                  ref={(el) => {
                    if (!radioRefs.current[key]) radioRefs.current[key] = [];
                    radioRefs.current[key][idx] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={isTabStop ? 0 : -1}
                  disabled={submitting}
                  onClick={() => selectEnumOption(opt.value)}
                  onKeyDown={(e) => handleRadioKeyDown(e, idx)}
                  className={cn(
                    'inline-flex min-h-9 max-w-full items-center justify-center rounded-[var(--radius-md)] border px-3 py-1.5 text-left text-xs font-medium whitespace-normal break-words leading-snug transition-colors select-none cursor-pointer',
                    'active:scale-[0.98] disabled:active:scale-100 disabled:opacity-50 disabled:cursor-not-allowed',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-elevated)]',
                    selected
                      ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] shadow-xs'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {optionLabel}
                </button>
              );
            })}
          </div>
          {prop.description && (
            <p id={descId} className="text-[11px] leading-relaxed text-[var(--text-muted)]">{prop.description}</p>
          )}
        </div>
      );
    }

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
      contentClassName="max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      footerClassName="max-sm:rounded-b-none max-sm:pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]"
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
        isQuickMode ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void submitDecision('cancel')}
          >
            {t('common.cancel')}
          </Button>
        ) : (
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
              variant="primary"
              size="sm"
              loading={submitting}
              disabled={submitting}
              onClick={() => void submitDecision('accept')}
            >
              {submitting ? t('mcp.elicitation.submitting') : t('mcp.elicitation.confirm')}
            </Button>
          </>
        )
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
        {isQuickMode ? (
          (() => {
            const [singleKey, singleProp] = properties[0]!;
            const quickOptions = getEnumOptions(singleProp);
            return (
              <div className="space-y-2">
                {singleProp.title && (
                  <div className="text-xs font-medium text-[var(--text-secondary)]">
                    {singleProp.title}
                  </div>
                )}
                {singleProp.description && (
                  <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {singleProp.description}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {quickOptions.map((opt, idx) => (
                    <Button
                      key={`${idx}-${String(opt.value)}`}
                      type="button"
                      variant={getQuickActionVariant(idx)}
                      size="sm"
                      wrap
                      loading={submitting && submittingOptionIndex === idx}
                      disabled={submitting}
                      onClick={() => void submitDecision('accept', { [singleKey]: opt.value }, idx)}
                      className="min-h-9 h-auto max-w-full py-1.5 break-words text-center"
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })()
        ) : (
          properties.length > 0 && (
            <div className="space-y-3">
              {properties.map(([key, prop]) => renderField(key, prop))}
            </div>
          )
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
