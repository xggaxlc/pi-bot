import type {
  ExtensionConfigField,
  ExtensionScope,
  ExtensionStatus,
  ExtensionView,
} from '../../../types';

export const STATUS_BADGE: Record<ExtensionStatus, { label: string; cls: string }> = {
  running: {
    label: '运行中',
    cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  },
  starting: {
    label: '启动中',
    cls: 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25',
  },
  idle: {
    label: '待命',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  },
  disabled: {
    label: '已停用',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]',
  },
  crashed: {
    label: '异常退出',
    cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  tripped: {
    label: '已熔断',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  error: {
    label: '加载错误',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
};

export function runtimeLabel(ext: ExtensionView): string {
  if (ext.runtime === 'none') return '声明式';
  return ext.daemon ? 'Node · 常驻' : 'Node · 按需';
}

export function scopeSummary(scope: ExtensionScope): string {
  if (scope.scope === 'off') return '已关闭（无智能体生效）';
  if (scope.scope === 'selected') {
    const count = scope.bots?.length ?? 0;
    return count > 0 ? `仅指定 ${count} 个智能体` : '仅指定智能体（尚未勾选）';
  }
  const denyCount = scope.deny?.length ?? 0;
  return denyCount > 0 ? `全部智能体（排除 ${denyCount} 个）` : '全部智能体';
}

export function mergeConfigWithSchema(
  schema: ExtensionConfigField[] | undefined,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const field of schema ?? []) {
    if (out[field.key] === undefined && field.default !== undefined) {
      out[field.key] = field.default;
    }
  }
  return out;
}
