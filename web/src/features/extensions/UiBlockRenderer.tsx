import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Info,
  Lock,
  OctagonX,
} from 'lucide-react';
import type {
  ExtensionActionPayload,
  UiBlock,
  UiChecklistStatus,
  UiFormField,
  UiTone,
} from '../../types';
import { limitUiBlocks, MAX_RENDERED_IFRAME_BLOCKS, MAX_RENDERED_UI_BLOCKS } from '../../lib/extExpr';
import { SandboxedIframeBlock } from './SandboxedIframeBlock';

export interface UiBlockRendererProps {
  blocks: readonly UiBlock[];
  disabled?: boolean;
  compact?: boolean;
  /** Whether `form` fields of `type: 'secret'` are allowed (true in chat cards, false in inspector panels). */
  allowSecretFields?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}

const TONE_BADGE_CLASS: Record<UiTone, string> = {
  neutral: 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]',
  info: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  success: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  warning: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  danger: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
};

const TONE_BAR_CLASS: Record<UiTone, string> = {
  neutral: 'bg-[var(--text-muted)]',
  info: 'bg-sky-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-rose-500',
};

const CALLOUT_CLASS: Record<Exclude<UiTone, 'neutral'>, string> = {
  info: 'border-sky-500/30 bg-sky-500/10 text-sky-900 dark:text-sky-200',
  success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200',
  warning: 'border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200',
  danger: 'border-rose-500/30 bg-rose-500/10 text-rose-900 dark:text-rose-200',
};

function renderCalloutIcon(tone: Exclude<UiTone, 'neutral'>) {
  switch (tone) {
    case 'success':
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />;
    case 'warning':
      return <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />;
    case 'danger':
      return <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />;
    default:
      return <Info className="w-3.5 h-3.5 text-sky-500 shrink-0 mt-0.5" />;
  }
}

function renderChecklistIcon(status: UiChecklistStatus) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />;
    case 'in_progress':
      return <Clock className="w-3.5 h-3.5 text-sky-500 shrink-0" />;
    case 'blocked':
      return <OctagonX className="w-3.5 h-3.5 text-rose-500 shrink-0" />;
    default:
      return <Circle className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />;
  }
}

/**
 * Safe inline text formatter supporting **bold** and `inline code` without any raw HTML injection.
 */
function renderInlineTokens(line: string, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      parts.push(
        <strong key={`${keyPrefix}-b-${tokenIdx}`} className="font-semibold text-[var(--text-primary)]">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      parts.push(
        <code
          key={`${keyPrefix}-c-${tokenIdx}`}
          className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] font-mono text-[11px] text-[var(--text-primary)]"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = match.index + raw.length;
    tokenIdx += 1;
  }
  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
}

const SafeMarkdownBlock: React.FC<{ content: string }> = ({ content }) => {
  const lines = content.split('\n');
  return (
    <div className="space-y-1 text-xs leading-relaxed text-[var(--text-secondary)] break-words" data-ui-block="markdown">
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={i} className="h-1" />;
        if (trimmed.startsWith('### ')) {
          return (
            <h5 key={i} className="text-[12.5px] font-semibold text-[var(--text-primary)] pt-0.5">
              {renderInlineTokens(trimmed.slice(4), `h3-${i}`)}
            </h5>
          );
        }
        if (trimmed.startsWith('## ')) {
          return (
            <h4 key={i} className="text-[13px] font-semibold text-[var(--text-primary)] pt-0.5">
              {renderInlineTokens(trimmed.slice(3), `h2-${i}`)}
            </h4>
          );
        }
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          return (
            <div key={i} className="flex items-start gap-1.5 pl-1">
              <span className="text-[var(--text-muted)] select-none">•</span>
              <span className="min-w-0 flex-1">{renderInlineTokens(trimmed.slice(2), `li-${i}`)}</span>
            </div>
          );
        }
        return <p key={i}>{renderInlineTokens(line, `p-${i}`)}</p>;
      })}
    </div>
  );
};

const KvBlockView: React.FC<{ items: Extract<UiBlock, { type: 'kv' }>['items'] }> = ({ items }) => {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = (value: string, idx: number) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard
        .writeText(value)
        .then(() => {
          setCopiedIdx(idx);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setCopiedIdx((cur) => (cur === idx ? null : cur));
          }, 1500);
        })
        .catch(() => {
          // Clipboard permission may be denied in insecure contexts; fail quietly.
        });
    }
  };

  return (
    <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]" data-ui-block="kv">
      {items.map((item, idx) => (
        <div key={`${item.key}-${idx}`} className="flex items-center justify-between gap-3 px-2.5 py-1.5 text-xs">
          <dt className="text-[var(--text-muted)] shrink-0">{item.key}</dt>
          <dd className="flex items-center gap-1.5 min-w-0 text-right">
            <span className={`truncate text-[var(--text-primary)] ${item.monospace ? 'font-mono text-[11px]' : ''}`}>
              {item.value}
            </span>
            {item.copyable ? (
              <button
                type="button"
                onClick={() => handleCopy(item.value, idx)}
                aria-label={`复制 ${item.key}`}
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
              >
                {copiedIdx === idx ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              </button>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
};

function asArray<T>(value: readonly T[] | undefined | null): readonly T[] {
  return Array.isArray(value) ? value : [];
}

const ChoiceBlockView: React.FC<{
  block: Extract<UiBlock, { type: 'choice' }>;
  disabled?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}> = ({ block, disabled = false, onAction }) => {
  const options = asArray(block.options);
  const effectiveDisabled = disabled || !onAction;
  const [selected, setSelected] = useState<string[]>([]);
  const [customText, setCustomText] = useState('');

  useEffect(() => {
    const validIds = new Set(options.map((opt) => opt.id));
    setSelected((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [options]);

  const toggleOption = (optId: string) => {
    if (effectiveDisabled) return;
    if (!block.multiSelect) {
      if (block.allowCustom) {
        setSelected((prev) => (prev[0] === optId ? [] : [optId]));
        return;
      }
      setSelected([optId]);
      void onAction({ actionId: block.id, selectedIds: [optId] });
      return;
    }
    setSelected((prev) => (prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId]));
  };

  const canSubmit = selected.length > 0 || (Boolean(block.allowCustom) && customText.trim().length > 0);
  const showSubmit = Boolean(block.multiSelect || block.allowCustom);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (effectiveDisabled || !canSubmit) return;
    void onAction({
      actionId: block.id,
      selectedIds: selected,
      ...(customText.trim() ? { customText: customText.trim() } : {}),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2" data-ui-block="choice" data-choice-id={block.id}>
      {block.prompt ? (
        <div className="text-xs font-medium text-[var(--text-primary)] leading-snug">{block.prompt}</div>
      ) : null}
      <div className="space-y-1.5">
        {options.map((opt) => {
          const isSelected = selected.includes(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              disabled={effectiveDisabled}
              aria-pressed={isSelected}
              onClick={() => toggleOption(opt.id)}
              className={`w-full text-left px-3 py-2 rounded-xl border text-xs transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed ${
                isSelected
                  ? 'border-[var(--accent-brand)] bg-[var(--accent-brand)]/10 text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{opt.label}</span>
                {isSelected ? <Check className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" /> : null}
              </div>
              {opt.description ? (
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">{opt.description}</div>
              ) : null}
            </button>
          );
        })}
      </div>

      {block.allowCustom ? (
        <input
          type="text"
          value={customText}
          disabled={effectiveDisabled}
          onChange={(e) => setCustomText(e.target.value)}
          placeholder={block.customPlaceholder || '或输入其他选项…'}
          className="w-full px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
        />
      ) : null}

      {showSubmit ? (
        <div className="flex justify-end pt-0.5">
          <button
            type="submit"
            disabled={effectiveDisabled || !canSubmit}
            className="px-3 py-1 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity cursor-pointer"
          >
            确认选择
          </button>
        </div>
      ) : null}
    </form>
  );
};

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

const FormBlockView: React.FC<{
  block: Extract<UiBlock, { type: 'form' }>;
  disabled?: boolean;
  allowSecretFields?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}> = ({ block, disabled = false, allowSecretFields = true, onAction }) => {
  const fields = Array.isArray(block.fields) ? block.fields : [];
  const effectiveDisabled = disabled || !onAction;
  const idPrefix = useId();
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
      setValidationError('此区域不支持提交敏感凭据，请通过对话卡片提交');
      return;
    }
    for (const field of fields) {
      const raw = values[field.name];
      if (field.type === 'toggle') {
        if (field.required && !raw) {
          setValidationError(`请勾选「${field.label}」`);
          return;
        }
        continue;
      }
      if (field.required && (raw === undefined || raw === null || String(raw).trim() === '')) {
        setValidationError(`请填写「${field.label}」`);
        return;
      }
      if (field.type === 'number' && raw !== '' && raw !== undefined && raw !== null) {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setValidationError(`「${field.label}」需填写有效数字`);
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
                className="w-full px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] resize-y disabled:opacity-55 disabled:cursor-not-allowed"
              />
            ) : field.type === 'select' ? (
              <select
                id={fieldId}
                disabled={effectiveDisabled}
                value={String(raw ?? '')}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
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
                <span>{field.placeholder || (raw ? '已开启' : '已关闭')}</span>
              </label>
            ) : isSecret && !allowSecretFields ? (
              <div
                className="px-2.5 py-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200"
                data-secret-field-blocked=""
              >
                敏感凭据字段仅支持在对话卡片内安全输入
              </div>
            ) : isSecret ? (
              <div className="relative flex items-center">
                <input
                  id={fieldId}
                  type={visible ? 'text' : 'password'}
                  disabled={effectiveDisabled}
                  value={String(raw ?? '')}
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder={field.placeholder || '输入敏感凭据（提交后自动清空，模型不可见原文）'}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                  className="w-full px-3 py-1.5 pr-9 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
                />
                <button
                  type="button"
                  disabled={effectiveDisabled}
                  aria-label={visible ? '隐藏输入' : '显示输入'}
                  onClick={() =>
                    setRevealedSecrets((prev) => ({ ...prev, [field.name]: !prev[field.name] }))
                  }
                  className="absolute right-2 p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
                >
                  {visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            ) : (
              <input
                id={fieldId}
                type={field.type === 'number' ? 'number' : 'text'}
                disabled={effectiveDisabled}
                value={String(raw ?? '')}
                placeholder={field.placeholder}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                className="w-full px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)] disabled:opacity-55 disabled:cursor-not-allowed"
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
            className="px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {block.cancelLabel}
          </button>
        ) : null}
        <button
          type="submit"
          disabled={effectiveDisabled || hasBlockedSecret}
          className="px-3 py-1 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
        >
          {block.submitLabel || '提交'}
        </button>
      </div>
    </form>
  );
};

/**
 * Native React renderer for the declarative `UiBlock` DSL.
 * Strictly data-only (no HTML injection, no dynamic code evaluation).
 */
export const UiBlockRenderer: React.FC<UiBlockRendererProps> = ({
  blocks,
  disabled = false,
  compact = false,
  allowSecretFields = true,
  onAction,
}) => {
  const safeBlocks = asArray(blocks);
  if (safeBlocks.length === 0) return null;
  const { blocks: visibleBlocks, droppedBlocks, droppedIframes } = limitUiBlocks(safeBlocks);
  const droppedTotal = droppedBlocks + droppedIframes;

  return (
    <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
      {visibleBlocks.map((block, index) => {
        if (!block || typeof block !== 'object') return null;
        switch (block.type) {
          case 'markdown':
            return typeof block.content === 'string' ? (
              <SafeMarkdownBlock key={`md-${index}`} content={block.content} />
            ) : null;

          case 'badge_row': {
            const items = Array.isArray(block.items) ? block.items : [];
            if (items.length === 0) return null;
            return (
              <div key={`badges-${index}`} className="flex flex-wrap items-center gap-1.5" data-ui-block="badge_row">
                {items.map((item, i) => (
                  <span
                    key={`${item.label}-${i}`}
                    title={item.tooltip}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] leading-tight ${
                      TONE_BADGE_CLASS[item.tone ?? 'neutral'] ?? TONE_BADGE_CLASS.neutral
                    }`}
                  >
                    <span className="font-medium">{item.label}</span>
                    {item.value !== undefined && item.value !== '' ? (
                      <span className="tabular-nums opacity-90">{item.value}</span>
                    ) : null}
                  </span>
                ))}
              </div>
            );
          }

          case 'kv':
            return Array.isArray(block.items) && block.items.length > 0 ? (
              <KvBlockView key={`kv-${index}`} items={block.items} />
            ) : null;

          case 'list': {
            const items = Array.isArray(block.items) ? block.items : [];
            return (
              <div key={`list-${index}`} className="space-y-1" data-ui-block="list">
                {block.title ? (
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">{block.title}</div>
                ) : null}
                <ul className="space-y-1">
                  {items.map((item) => {
                    const interactive = Boolean(item.actionId && onAction && !disabled);
                    const content = (
                      <>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs text-[var(--text-primary)] break-words">{item.text}</div>
                          {item.secondary ? (
                            <div className="text-[11px] text-[var(--text-muted)] break-words">{item.secondary}</div>
                          ) : null}
                        </div>
                        {item.badge ? (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[10.5px] text-[var(--text-secondary)]">
                            {item.badge}
                          </span>
                        ) : null}
                      </>
                    );
                    return (
                      <li key={item.id}>
                        {interactive ? (
                          <button
                            type="button"
                            onClick={() =>
                              void onAction?.({ actionId: item.actionId!, values: { itemId: item.id } })
                            }
                            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-left transition-colors cursor-pointer"
                          >
                            {content}
                          </button>
                        ) : (
                          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                            {content}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          }

          case 'checklist': {
            const items = Array.isArray(block.items) ? block.items : [];
            return (
              <div key={`checklist-${index}`} className="space-y-1" data-ui-block="checklist">
                {block.title ? (
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">{block.title}</div>
                ) : null}
                <ul className="space-y-1">
                  {items.map((item) => {
                    const interactive = Boolean(item.actionId && onAction && !disabled);
                    const rowInner = (
                      <>
                        {renderChecklistIcon(item.status)}
                        <span
                          className={`min-w-0 flex-1 text-xs break-words ${
                            item.status === 'completed'
                              ? 'line-through text-[var(--text-muted)]'
                              : item.status === 'blocked'
                                ? 'text-rose-700 dark:text-rose-300'
                                : 'text-[var(--text-primary)]'
                          }`}
                        >
                          {item.text}
                        </span>
                      </>
                    );
                    return (
                      <li key={item.id} data-checklist-status={item.status}>
                        {interactive ? (
                          <button
                            type="button"
                            onClick={() =>
                              void onAction?.({
                                actionId: item.actionId!,
                                values: { itemId: item.id, status: item.status },
                              })
                            }
                            className="w-full flex items-center gap-2 px-2 py-1 rounded-lg hover:bg-[var(--bg-hover)] text-left transition-colors cursor-pointer"
                          >
                            {rowInner}
                          </button>
                        ) : (
                          <div className="flex items-center gap-2 px-2 py-1 rounded-lg">{rowInner}</div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          }

          case 'table': {
            const columns = Array.isArray(block.columns) ? block.columns : [];
            const rows = Array.isArray(block.rows) ? block.rows : [];
            if (columns.length === 0) return null;
            return (
              <div
                key={`table-${index}`}
                className="overflow-x-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                data-ui-block="table"
              >
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/60">
                      {columns.map((col) => (
                        <th key={col.key} className="px-2.5 py-1.5 font-medium text-[11px] text-[var(--text-muted)]">
                          {col.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {rows.map((row, rowIdx) => (
                      <tr key={rowIdx}>
                        {columns.map((col) => (
                          <td key={col.key} className="px-2.5 py-1.5 text-[var(--text-primary)]">
                            {row && typeof row === 'object' ? String(row[col.key] ?? '') : ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          case 'progress': {
            const safeMax = Number.isFinite(block.max) && block.max > 0 ? block.max : 1;
            const safeVal = Number.isFinite(block.value) ? block.value : 0;
            const pct = Math.max(0, Math.min(100, Math.round((safeVal / safeMax) * 100)));
            return (
              <div key={`progress-${index}`} className="space-y-1" data-ui-block="progress">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-medium text-[var(--text-secondary)] truncate">
                    {block.label || '进度'}
                  </span>
                  <span className="text-[var(--text-muted)] tabular-nums shrink-0">
                    {block.detail || `${pct}%`}
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-[var(--bg-surface-2)] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${TONE_BAR_CLASS[block.tone ?? 'info'] ?? TONE_BAR_CLASS.info}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          }

          case 'callout': {
            const tone: Exclude<UiTone, 'neutral'> =
              block.tone && block.tone in CALLOUT_CLASS ? block.tone : 'info';
            return (
              <div
                key={`callout-${index}`}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${CALLOUT_CLASS[tone]}`}
                data-ui-block="callout"
              >
                {renderCalloutIcon(tone)}
                <div className="min-w-0 flex-1 space-y-0.5">
                  {block.title ? <div className="font-semibold">{block.title}</div> : null}
                  <div className="leading-relaxed whitespace-pre-wrap break-words opacity-95">
                    {typeof block.content === 'string' ? block.content : ''}
                  </div>
                </div>
              </div>
            );
          }

          case 'actions': {
            const items = Array.isArray(block.items) ? block.items : [];
            if (items.length === 0) return null;
            return (
              <div key={`actions-${index}`} className="flex flex-wrap items-center gap-1.5" data-ui-block="actions">
                {items.map((item) => {
                  const variant = item.variant ?? 'secondary';
                  const btnClass =
                    variant === 'primary'
                      ? 'bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] hover:opacity-90 border-transparent'
                      : variant === 'danger'
                        ? 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20'
                        : variant === 'ghost'
                          ? 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={disabled || item.disabled || !onAction}
                      onClick={() => void onAction?.({ actionId: item.id })}
                      className={`px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${btnClass}`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            );
          }

          case 'choice':
            return Array.isArray(block.options) ? (
              <ChoiceBlockView
                key={`choice-${block.id}-${index}`}
                block={block}
                disabled={disabled}
                onAction={onAction}
              />
            ) : null;

          case 'form':
            return Array.isArray(block.fields) ? (
              <FormBlockView
                key={`form-${block.id}-${index}`}
                block={block}
                disabled={disabled}
                allowSecretFields={allowSecretFields}
                onAction={onAction}
              />
            ) : null;

          case 'iframe':
            return typeof block.html === 'string' ? (
              <SandboxedIframeBlock
                key={`iframe-${block.id || index}-${index}`}
                id={block.id || `widget-${index}`}
                title={block.title}
                html={block.html}
                height={block.height}
                data={block.data}
                disabled={disabled}
                onAction={onAction}
              />
            ) : null;

          default:
            return null;
        }
      })}
      {droppedTotal > 0 ? (
        <div
          role="status"
          data-ui-blocks-truncated={droppedTotal}
          className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300"
        >
          已省略 {droppedTotal} 个超出上限的 UI 块（最多 {MAX_RENDERED_UI_BLOCKS} 块、{MAX_RENDERED_IFRAME_BLOCKS} 个内嵌视图）。
        </div>
      ) : null}
    </div>
  );
};
