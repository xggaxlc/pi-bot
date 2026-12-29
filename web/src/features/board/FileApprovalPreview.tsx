import React from 'react';
import { ChevronDown, ChevronUp, FileCode2, Server } from 'lucide-react';
import { useI18n } from '../../lib/i18n';

const PREVIEW_LINE_LIMIT = 24;
const PREVIEW_CHAR_LIMIT = 2_000;
const DIFF_LCS_CELL_BUDGET = 200_000;

export type FileApprovalView =
  | {
      kind: 'write';
      tool: 'write' | 'remote_write';
      machine?: string;
      path: string;
      content: string;
      extraArgs: Record<string, unknown>;
    }
  | {
      kind: 'edit';
      tool: 'edit' | 'remote_edit';
      machine?: string;
      path: string;
      edits: Array<{ oldText: string; newText: string }>;
      extraArgs: Record<string, unknown>;
    };

export interface DiffRow {
  kind: 'context' | 'remove' | 'add';
  text: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse `write` / `remote_write` / `edit` / `remote_edit` approval arguments strictly.
 * Returns `null` whenever required fields are missing or have unexpected shapes so the
 * caller falls back to full JSON rendering without hiding anything relevant to approval.
 */
export function parseFileApprovalArgs(
  tool: string,
  rawArgs: unknown,
): FileApprovalView | null {
  if (!isPlainObject(rawArgs)) return null;
  if (tool !== 'write' && tool !== 'remote_write' && tool !== 'edit' && tool !== 'remote_edit') {
    return null;
  }

  const isRemote = tool === 'remote_write' || tool === 'remote_edit';
  const rawPath = rawArgs.path;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return null;

  let machine: string | undefined;
  if (isRemote) {
    if (typeof rawArgs.machine !== 'string' || rawArgs.machine.trim() === '') return null;
    machine = rawArgs.machine.trim();
  }

  if (tool === 'write' || tool === 'remote_write') {
    if (typeof rawArgs.content !== 'string') return null;
    const consumed = new Set(isRemote ? ['machine', 'path', 'content'] : ['path', 'content']);
    const extraArgs = Object.fromEntries(
      Object.entries(rawArgs).filter(([key, val]) => !consumed.has(key) && val !== undefined),
    );
    return {
      kind: 'write',
      tool,
      ...(machine ? { machine } : {}),
      path: rawPath,
      content: rawArgs.content,
      extraArgs,
    };
  }

  const rawEdits = rawArgs.edits;
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) return null;
  const edits: Array<{ oldText: string; newText: string }> = [];
  for (const item of rawEdits) {
    if (!isPlainObject(item)) return null;
    if (typeof item.oldText !== 'string' || typeof item.newText !== 'string') return null;
    // Unknown keys inside an edit entry could affect semantics; fall back to full JSON.
    const keys = Object.keys(item);
    if (keys.some((k) => k !== 'oldText' && k !== 'newText')) return null;
    edits.push({ oldText: item.oldText, newText: item.newText });
  }

  const consumed = new Set(isRemote ? ['machine', 'path', 'edits'] : ['path', 'edits']);
  const extraArgs = Object.fromEntries(
    Object.entries(rawArgs).filter(([key, val]) => !consumed.has(key) && val !== undefined),
  );
  return {
    kind: 'edit',
    tool,
    ...(machine ? { machine } : {}),
    path: rawPath,
    edits,
    extraArgs,
  };
}

function splitLinesPreservingContent(text: string): string[] {
  if (text === '') return [];
  return text.split('\n');
}

/**
 * Compute a straightforward line diff between old and new text.
 * Falls back to a remove-all / add-all view when the LCS matrix would be too large.
 */
export function computeLineDiff(oldText: string, newText: string): DiffRow[] {
  const oldLines = splitLinesPreservingContent(oldText);
  const newLines = splitLinesPreservingContent(newText);

  if (oldLines.length === 0 && newLines.length === 0) return [];
  if (oldText === newText) {
    return oldLines.map((text) => ({ kind: 'context', text }));
  }
  if (oldLines.length === 0) {
    return newLines.map((text) => ({ kind: 'add', text }));
  }
  if (newLines.length === 0) {
    return oldLines.map((text) => ({ kind: 'remove', text }));
  }

  // Trim shared prefix and suffix first to keep the DP matrix compact and readable.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const rows: DiffRow[] = [];
  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: 'context', text: oldLines[i]! });
  }

  if (oldMid.length * newMid.length > DIFF_LCS_CELL_BUDGET) {
    for (const text of oldMid) rows.push({ kind: 'remove', text });
    for (const text of newMid) rows.push({ kind: 'add', text });
  } else {
    const m = oldMid.length;
    const n = newMid.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        rows.push({ kind: 'context', text: oldMid[i]! });
        i += 1;
        j += 1;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        rows.push({ kind: 'remove', text: oldMid[i]! });
        i += 1;
      } else {
        rows.push({ kind: 'add', text: newMid[j]! });
        j += 1;
      }
    }
    while (i < m) {
      rows.push({ kind: 'remove', text: oldMid[i]! });
      i += 1;
    }
    while (j < n) {
      rows.push({ kind: 'add', text: newMid[j]! });
      j += 1;
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    rows.push({ kind: 'context', text: oldLines[i]! });
  }
  return rows;
}

function shouldFoldLines(lines: readonly string[]): boolean {
  if (lines.length > PREVIEW_LINE_LIMIT) return true;
  let totalChars = 0;
  for (const line of lines) {
    totalChars += line.length + 1;
    if (totalChars > PREVIEW_CHAR_LIMIT) return true;
  }
  return false;
}

function previewSlice<T extends { length: number }>(
  items: readonly T[],
  textOf: (item: T) => string,
): { visible: T[]; truncatedByChars: boolean } {
  const out: T[] = [];
  let chars = 0;
  let truncatedByChars = false;
  for (const item of items) {
    if (out.length >= PREVIEW_LINE_LIMIT) break;
    const text = textOf(item);
    if (out.length > 0 && chars + text.length > PREVIEW_CHAR_LIMIT) {
      truncatedByChars = true;
      break;
    }
    if (out.length === 0 && text.length > PREVIEW_CHAR_LIMIT) {
      truncatedByChars = true;
      out.push(item);
      break;
    }
    out.push(item);
    chars += text.length + 1;
  }
  return { visible: out, truncatedByChars };
}

function clipSingleLine(text: string): string {
  return text.length > PREVIEW_CHAR_LIMIT ? `${text.slice(0, PREVIEW_CHAR_LIMIT)}…` : text;
}

const WHITESPACE_ONLY_RE = /^\s+$/;
type TranslateFn = ReturnType<typeof useI18n>['t'];

function formatWhitespaceSymbols(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch === ' ') out += '␣';
    else if (ch === '\t') out += '⇥';
    else if (ch === '\r') out += '\\r';
    else out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  }
  return out;
}

function describeWhitespaceLine(rawLine: string, t: TranslateFn): string {
  let spaces = 0;
  let tabs = 0;
  let others = 0;
  for (const ch of rawLine) {
    if (ch === ' ') spaces += 1;
    else if (ch === '\t') tabs += 1;
    else others += 1;
  }
  const parts: string[] = [];
  if (spaces === 1) parts.push(t('ws.approval.wsSpaceOne'));
  else if (spaces > 1) parts.push(t('ws.approval.wsSpaces', { count: spaces }));
  if (tabs === 1) parts.push(t('ws.approval.wsTabOne'));
  else if (tabs > 1) parts.push(t('ws.approval.wsTabs', { count: tabs }));
  if (others === 1) parts.push(t('ws.approval.wsOtherOne'));
  else if (others > 1) parts.push(t('ws.approval.wsOtherChars', { count: others }));
  return t('ws.approval.whitespaceOnlyLine', { detail: parts.join(' · ') });
}

function renderLineContent(
  rawLine: string,
  displayLine: string,
  truncated: boolean,
  t: TranslateFn,
): React.ReactNode {
  if (rawLine === '') {
    return <span className="min-w-0 flex-1" data-line-kind="empty" />;
  }
  if (WHITESPACE_ONLY_RE.test(rawLine)) {
    const clippedBody = truncated ? displayLine.slice(0, -1) : displayLine;
    const symbols = `${formatWhitespaceSymbols(clippedBody)}${truncated ? '…' : ''}`;
    const label = describeWhitespaceLine(rawLine, t);
    return (
      <span
        className="min-w-0 flex-1"
        data-line-kind="whitespace"
        title={label}
        aria-label={label}
      >
        <span aria-hidden="true" className="select-none opacity-65">
          {symbols}
        </span>
        <span
          aria-hidden="true"
          className="ml-2 select-none whitespace-nowrap font-sans text-[10px] opacity-60"
        >
          {label}
        </span>
      </span>
    );
  }
  return <span className="min-w-0 flex-1">{displayLine}</span>;
}

const ROW_STYLES: Record<DiffRow['kind'], { row: string; gutter: string; marker: string }> = {
  remove: {
    row: 'bg-rose-500/10 text-rose-900 dark:bg-rose-500/20 dark:text-rose-200',
    gutter: 'text-rose-600 dark:text-rose-400',
    marker: '-',
  },
  add: {
    row: 'bg-emerald-500/10 text-emerald-900 dark:bg-emerald-500/20 dark:text-emerald-200',
    gutter: 'text-emerald-600 dark:text-emerald-400',
    marker: '+',
  },
  context: {
    row: 'text-[var(--text-secondary)]',
    gutter: 'text-[var(--text-muted)]',
    marker: ' ',
  },
};

export const FileApprovalPreview: React.FC<{ view: FileApprovalView }> = ({ view }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = React.useState(false);

  const header = (
    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] leading-snug">
      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      <span className="text-[var(--text-muted)]">{t('ws.approval.filePathLabel')}</span>
      {view.machine && (
        <span
          data-approval-machine={view.machine}
          className="inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)]"
        >
          <Server className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <span>{view.machine}</span>
        </span>
      )}
      <code className="min-w-0 break-all select-all font-mono font-medium text-[var(--text-primary)]">
        {view.path}
      </code>
    </div>
  );

  if (view.kind === 'write') {
    const isEmpty = view.content === '';
    const lines = splitLinesPreservingContent(view.content);
    const totalChars = view.content.length;
    const foldable = shouldFoldLines(lines.map((l) => l));
    const sliced = !expanded && foldable ? previewSlice(lines, (l) => l) : null;
    const shownLines = sliced ? sliced.visible : lines;
    const hiddenCount = lines.length - shownLines.length;

    return (
      <div className="space-y-2" data-approval-file-kind="write">
        {header}
        <div className="overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="font-medium">{t('ws.approval.writeContentLabel')}</span>
            <span className="tabular-nums text-[var(--text-muted)]">
              {isEmpty
                ? t('ws.approval.emptyContent')
                : t('ws.approval.lineCount', { count: lines.length })}
            </span>
          </div>
          {isEmpty ? (
            <div className="px-3 py-2 text-[11.5px] text-[var(--text-muted)] italic">
              {t('ws.approval.emptyContent')}
            </div>
          ) : (
            <pre
              className={`overflow-auto px-0 py-1.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] select-text ${
                expanded ? 'max-h-[60vh]' : 'max-h-[36vh]'
              }`}
            >
              {shownLines.map((line, idx) => {
                const isTruncated = !expanded && Boolean(sliced?.truncatedByChars) && idx === shownLines.length - 1;
                const displayLine = isTruncated ? clipSingleLine(line) : line;
                return (
                  <div key={idx} className="flex px-3 whitespace-pre-wrap break-all">
                    <span className="mr-3 inline-block w-7 shrink-0 select-none text-right tabular-nums text-[var(--text-muted)]">
                      {idx + 1}
                    </span>
                    {renderLineContent(line, displayLine, displayLine !== line, t)}
                  </div>
                );
              })}
            </pre>
          )}
          {foldable && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="flex w-full items-center justify-center gap-1 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
            >
              {expanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('ws.approval.collapsePreview')}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {hiddenCount > 0
                      ? t('ws.approval.expandAllLines', { count: lines.length })
                      : t('ws.approval.expandAllChars', { count: totalChars })}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Edit / remote_edit view
  const editHunks = view.edits.map((edit) => ({
    edit,
    rows: computeLineDiff(edit.oldText, edit.newText),
    unchanged: edit.oldText === edit.newText,
  }));
  const allRowsCount = editHunks.reduce((sum, hunk) => sum + hunk.rows.length, 0);
  const allRowTexts = editHunks.flatMap((hunk) => hunk.rows.map((r) => r.text));
  const foldable = shouldFoldLines(allRowTexts);

  let remainingLines = expanded || !foldable ? Number.POSITIVE_INFINITY : PREVIEW_LINE_LIMIT;
  let remainingChars = expanded || !foldable ? Number.POSITIVE_INFINITY : PREVIEW_CHAR_LIMIT;
  let clippedAny = false;

  return (
    <div className="space-y-2" data-approval-file-kind="edit">
      {header}
      <div className="overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
          <span className="font-medium">{t('ws.approval.editDiffLabel')}</span>
          <span className="tabular-nums text-[var(--text-muted)]">
            {view.edits.length > 1
              ? t('ws.approval.editHunkCount', { count: view.edits.length })
              : t('ws.approval.lineCount', { count: allRowsCount })}
          </span>
        </div>

        <div className={`overflow-auto font-mono text-[11.5px] leading-relaxed select-text ${expanded ? 'max-h-[60vh]' : 'max-h-[36vh]'}`}>
          {editHunks.map((hunk, hunkIdx) => {
            if (remainingLines <= 0 || remainingChars <= 0) {
              clippedAny = true;
              return null;
            }
            const visibleRows: Array<{ row: DiffRow; text: string }> = [];
            for (const row of hunk.rows) {
              if (remainingLines <= 0 || remainingChars <= 0) {
                clippedAny = true;
                break;
              }
              const len = row.text.length + 1;
              if (visibleRows.length > 0 && len > remainingChars) {
                clippedAny = true;
                remainingChars = 0;
                break;
              }
              const text = !expanded && row.text.length > PREVIEW_CHAR_LIMIT ? clipSingleLine(row.text) : row.text;
              if (text !== row.text) clippedAny = true;
              visibleRows.push({ row, text });
              remainingLines -= 1;
              remainingChars -= len;
            }
            if (hunk.rows.length > visibleRows.length) clippedAny = true;

            return (
              <div
                key={hunkIdx}
                className={hunkIdx > 0 ? 'border-t border-[var(--border-subtle)]' : undefined}
              >
                {editHunks.length > 1 && (
                  <div className="bg-[color-mix(in_srgb,var(--bg-surface-2)_50%,transparent)] px-3 py-1 text-[10.5px] text-[var(--text-muted)] font-sans">
                    {t('ws.approval.editHunkIndex', { index: hunkIdx + 1, total: editHunks.length })}
                  </div>
                )}
                {hunk.unchanged && (
                  <div className="px-3 py-1 text-[10.5px] text-[var(--text-muted)] font-sans italic">
                    {t('ws.approval.noTextChange')}
                  </div>
                )}
                {visibleRows.length === 0 ? (
                  <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)] font-sans italic">
                    {t('ws.approval.emptyContent')}
                  </div>
                ) : (
                  <div className="py-1">
                    {visibleRows.map(({ row, text }, rowIdx) => {
                      const style = ROW_STYLES[row.kind];
                      return (
                        <div
                          key={rowIdx}
                          data-diff-kind={row.kind}
                          className={`flex px-2.5 whitespace-pre-wrap break-all ${style.row}`}
                        >
                          <span className={`mr-2 inline-block w-3 shrink-0 select-none text-center font-semibold ${style.gutter}`}>
                            {style.marker}
                          </span>
                          {renderLineContent(row.text, text, text !== row.text, t)}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {(foldable || clippedAny || expanded) && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex w-full items-center justify-center gap-1 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('ws.approval.collapsePreview')}</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('ws.approval.expandAllLines', { count: allRowsCount })}</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
};
