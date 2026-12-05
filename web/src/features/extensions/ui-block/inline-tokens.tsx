import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Circle, Clock, Info, OctagonX } from 'lucide-react';
import type { UiChecklistStatus, UiTone } from '../../../types';

export function renderCalloutIcon(tone: Exclude<UiTone, 'neutral'>) {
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

export function renderChecklistIcon(status: UiChecklistStatus) {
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

export const SafeMarkdownBlock: React.FC<{ content: string }> = ({ content }) => {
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
