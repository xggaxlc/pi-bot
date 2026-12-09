import { t as defaultT, type MessageKey, type TranslationParams } from '../../../lib/i18n';

type TranslateFn = (key: MessageKey, params?: TranslationParams) => string;
import type {
  ExtensionConfigField,
  ExtensionScope,
  ExtensionStatus,
  ExtensionView,
} from '../../../types';

const STATUS_META: Record<ExtensionStatus, { key: MessageKey; cls: string }> = {
  running: {
    key: 'ext.status.running',
    cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  },
  starting: {
    key: 'ext.status.starting',
    cls: 'bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25',
  },
  idle: {
    key: 'ext.status.idle',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  },
  disabled: {
    key: 'ext.status.disabled',
    cls: 'bg-[var(--bg-hover)] text-[var(--text-muted)] border-[var(--border-subtle)]',
  },
  crashed: {
    key: 'ext.status.crashed',
    cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  tripped: {
    key: 'ext.status.tripped',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  error: {
    key: 'ext.status.error',
    cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
};

export function getExtensionStatusBadge(
  status: ExtensionStatus,
  t: TranslateFn = defaultT,
): { label: string; cls: string } {
  const meta = STATUS_META[status] ?? STATUS_META.idle;
  return { label: t(meta.key), cls: meta.cls };
}

export function runtimeLabel(ext: ExtensionView, t: TranslateFn = defaultT): string {
  if (ext.runtime === 'none') return t('ext.rt.declarative');
  return ext.daemon ? t('ext.rt.daemon') : t('ext.rt.onDemand');
}

export function scopeSummary(scope: ExtensionScope, t: TranslateFn = defaultT): string {
  if (scope.scope === 'off') return t('ext.scope.off');
  if (scope.scope === 'selected') {
    const count = scope.bots?.length ?? 0;
    return count > 0 ? t('ext.scope.selectedCount', { count }) : t('ext.scope.selectedEmpty');
  }
  const denyCount = scope.deny?.length ?? 0;
  return denyCount > 0 ? t('ext.scope.allDeny', { count: denyCount }) : t('ext.scope.all');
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
