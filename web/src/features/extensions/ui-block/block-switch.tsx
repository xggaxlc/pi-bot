import React from 'react';
import type { ExtensionActionPayload, UiBlock, UiTone } from '../../../types';
import { SandboxedIframeBlock } from '../SandboxedIframeBlock';
import { ChoiceBlockView } from './choice-block';
import { FormBlockView } from './form-block';
import { SafeMarkdownBlock, renderCalloutIcon, renderChecklistIcon } from './inline-tokens';
import { KvBlockView } from './kv-block';
import { CALLOUT_CLASS, TONE_BADGE_CLASS, TONE_BAR_CLASS } from './tone-styles';
import { t as translate } from '../../../lib/i18n';

export function renderUiBlock(
  block: UiBlock,
  index: number,
  disabled: boolean,
  allowSecretFields: boolean,
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void,
): React.ReactNode {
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
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-left transition-colors cursor-pointer"
                    >
                      {content}
                    </button>
                  ) : (
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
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
                      className="w-full flex items-center gap-2 px-2 py-1 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] text-left transition-colors cursor-pointer"
                    >
                      {rowInner}
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 px-2 py-1 rounded-[var(--radius-sm)]">{rowInner}</div>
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
              <tr className="border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)]">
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
              {block.label || translate('ws.ext.progressFallback')}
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
          className={`flex items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-xs ${CALLOUT_CLASS[tone]}`}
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
                className={`px-2.5 py-1 rounded-[var(--radius-sm)] border text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${btnClass}`}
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
}
