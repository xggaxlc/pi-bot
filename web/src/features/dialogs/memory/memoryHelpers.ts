import { getActiveLocale, t } from '../../../lib/i18n';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * 首屏还债（候选 A，07-spec-web-batch2 §4.1）：`tailwind-merge` 只留在这条懒加载链上。
 *
 * 弹窗里有 base + 条件类真冲突的地方（如 `rounded-full` 配 `badge.tone`），所以这里仍要 `twMerge`；
 * 但它是 `CapabilitiesSection` 的 `React.lazy`，不该出现在首屏，也不要改回 `lib/utils` 的 `cn`。
 */
export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

export type ModalTab = 'entries' | 'topics' | 'history';

export function stripTopicsIndex(rawText: string): string {
  return rawText.replace(/\n*<!-- topics -->[\s\S]*$/, '');
}

export function isUndoableOp(op: string): boolean {
  return (
    op === 'add' ||
    op === 'replace' ||
    op === 'remove' ||
    op === 'edit' ||
    op.startsWith('topic:') ||
    op.startsWith('topic-delete:')
  );
}

export function formatEventTime(ts: number): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString(getActiveLocale(), {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

export function opLabel(op: string): { label: string; tone: string } {
  if (op === 'add')
    return {
      label: t('dialogs.memory.op.add'),
      tone: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20',
    };
  if (op === 'replace')
    return {
      label: t('dialogs.memory.op.replace'),
      tone: 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/20',
    };
  if (op === 'remove')
    return {
      label: t('dialogs.memory.op.remove'),
      tone: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20',
    };
  if (op === 'edit')
    return {
      label: t('dialogs.memory.op.edit'),
      tone: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20',
    };
  if (op === 'undo')
    return {
      label: t('dialogs.memory.op.undo'),
      tone: 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] border-[var(--border-subtle)]',
    };
  if (op === 'search')
    return {
      label: t('dialogs.memory.op.search'),
      tone: 'bg-[var(--bg-surface-2)] text-[var(--text-muted)] border-[var(--border-subtle)]',
    };
  if (op.startsWith('topic-delete:')) {
    return {
      label: t('dialogs.memory.op.topicDelete', { name: op.slice('topic-delete:'.length) }),
      tone: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20',
    };
  }
  if (op.startsWith('topic:')) {
    return {
      label: t('dialogs.memory.op.topicUpdate', { name: op.slice('topic:'.length) }),
      tone: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/20',
    };
  }
  return {
    label: op,
    tone: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  };
}

export function sourceLabel(source: string): string {
  if (source === 'review' || source === 'flush') return t('dialogs.memory.source.review');
  if (source === 'tool') return t('dialogs.memory.source.tool');
  if (source === 'ui') return t('dialogs.memory.source.ui');
  if (source.startsWith('memory_search')) return source.includes('via=http') ? t('dialogs.memory.source.uiSearch') : t('dialogs.memory.source.botSearch');
  return source || t('dialogs.memory.source.unknown');
}
