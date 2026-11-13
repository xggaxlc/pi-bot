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
    return new Date(ts).toLocaleString('zh-CN', {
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
  if (op === 'add') return { label: '新增条目', tone: 'bg-emerald-50 text-emerald-700 border-emerald-200/70' };
  if (op === 'replace') return { label: '合并替换', tone: 'bg-blue-50 text-blue-700 border-blue-200/70' };
  if (op === 'remove') return { label: '删除条目', tone: 'bg-rose-50 text-rose-700 border-rose-200/70' };
  if (op === 'edit') return { label: '整篇保存', tone: 'bg-amber-50 text-amber-700 border-amber-200/70' };
  if (op === 'undo') return { label: '撤销恢复', tone: 'bg-zinc-100 text-zinc-700 border-zinc-200' };
  if (op === 'search') return { label: '检索审计', tone: 'bg-zinc-100 text-zinc-500 border-zinc-200/70' };
  if (op.startsWith('topic-delete:')) {
    return { label: `删除主题 ${op.slice('topic-delete:'.length)}`, tone: 'bg-rose-50 text-rose-700 border-rose-200/70' };
  }
  if (op.startsWith('topic:')) {
    return { label: `写入主题 ${op.slice('topic:'.length)}`, tone: 'bg-indigo-50 text-indigo-700 border-indigo-200/70' };
  }
  return { label: op, tone: 'bg-zinc-100 text-zinc-600 border-zinc-200' };
}

export function sourceLabel(source: string): string {
  if (source === 'review' || source === 'flush') return '后台自动提炼';
  if (source === 'tool') return 'Bot 工具写入';
  if (source === 'ui') return '界面手动编辑';
  if (source.startsWith('memory_search')) return source.includes('via=http') ? '界面搜索' : 'Bot 搜索';
  return source || '未知来源';
}
