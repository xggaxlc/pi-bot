import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import { useI18n, type MessageKey } from '../../../lib/i18n';
import { formatUpgradeDuration, type UpgradeStepRow } from './upgradePoll';

const STEP_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  preflight: 'settings.about.step.preflight',
  backup: 'settings.about.step.backup',
  verify: 'settings.about.step.verify',
  pull: 'settings.about.step.pull',
  deps: 'settings.about.step.deps',
  typecheck: 'settings.about.step.typecheck',
  build: 'settings.about.step.build',
  sync: 'settings.about.step.sync',
  restart: 'settings.about.step.restart',
  probe: 'settings.about.step.probe',
  rollback: 'settings.about.step.rollback',
};

interface UpgradeStepTimelineProps {
  rows: UpgradeStepRow[];
  expandable?: boolean;
  defaultExpandFailed?: boolean;
  compact?: boolean;
}

export const UpgradeStepTimeline: React.FC<UpgradeStepTimelineProps> = ({
  rows,
  expandable = false,
  defaultExpandFailed = false,
  compact = false,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    if (!defaultExpandFailed) return {};
    const initial: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.status === 'failed' && row.details.length > 0) {
        initial[row.step] = true;
      }
    }
    return initial;
  });

  useEffect(() => {
    if (!defaultExpandFailed) return;
    setExpanded((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const row of rows) {
        if (row.status === 'failed' && row.details.length > 0 && next[row.step] === undefined) {
          next[row.step] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [defaultExpandFailed, rows]);

  const toggle = (step: string) => {
    setExpanded((prev) => ({ ...prev, [step]: !prev[step] }));
  };

  if (rows.length === 0) {
    return (
      <p className="text-[11px] text-[var(--text-muted)] py-2">
        {t('settings.about.lastUpgradeNoSteps')}
      </p>
    );
  }

  return (
    <ul className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden" data-testid="upgrade-step-timeline">
      {rows.map((row) => {
        const labelKey = STEP_LABEL_KEYS[row.step];
        const label = labelKey ? t(labelKey) : row.step;
        const statusLabel =
          row.status === 'running'
            ? t('settings.about.stepStatus.running')
            : row.status === 'ok'
              ? t('settings.about.stepStatus.ok')
              : row.status === 'failed'
                ? t('settings.about.stepStatus.failed')
                : row.status === 'skipped'
                  ? t('settings.about.stepStatus.skipped')
                  : t('settings.about.stepStatus.pending');
        const durationText =
          row.status === 'running'
            ? row.elapsedMs !== undefined
              ? formatUpgradeDuration(row.elapsedMs)
              : '…'
            : row.status === 'pending' || row.status === 'skipped'
              ? '—'
              : formatUpgradeDuration(row.durationMs);
        const canExpand = expandable && row.details.length > 0;
        const isExpanded = Boolean(expanded[row.step]);

        const icon =
          row.status === 'running' ? (
            <Loader2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 animate-spin shrink-0" />
          ) : row.status === 'ok' ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          ) : row.status === 'failed' ? (
            <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
          ) : row.status === 'skipped' ? (
            <MinusCircle className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          ) : (
            <Circle className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-60 shrink-0" />
          );

        const rowBody = (
          <div className={`flex items-start sm:items-center justify-between gap-2 w-full ${compact ? 'px-2.5 py-1.5' : 'px-3 py-2'}`}>
            <div className="flex items-start sm:items-center gap-2 min-w-0 flex-1">
              {canExpand ? (
                isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5 sm:mt-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 mt-0.5 sm:mt-0" />
                )
              ) : null}
              <span className="mt-0.5 sm:mt-0">{icon}</span>
              <div className="min-w-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span
                  className={`text-xs font-medium break-words ${
                    row.status === 'failed'
                      ? 'text-rose-700 dark:text-rose-300'
                      : row.status === 'running'
                        ? 'text-emerald-900 dark:text-emerald-200'
                        : row.status === 'pending' || row.status === 'skipped'
                          ? 'text-[var(--text-muted)]'
                          : 'text-[var(--text-primary)]'
                  }`}
                >
                  {label}
                </span>
                {row.parallel && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap">
                    {t('settings.about.stepParallelNote')}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 text-[11px] tabular-nums">
              <span
                className={
                  row.status === 'failed'
                    ? 'text-rose-600 dark:text-rose-400 font-medium'
                    : row.status === 'running'
                      ? 'text-emerald-700 dark:text-emerald-300 font-medium'
                      : 'text-[var(--text-muted)]'
                }
              >
                {statusLabel}
              </span>
              <span className="font-mono text-[var(--text-secondary)] min-w-[3.25rem] text-right">
                {durationText}
              </span>
            </div>
          </div>
        );

        return (
          <li key={row.step} data-step={row.step} data-status={row.status}>
            {canExpand ? (
              <button
                type="button"
                onClick={() => toggle(row.step)}
                aria-expanded={isExpanded}
                className="w-full text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              >
                {rowBody}
              </button>
            ) : (
              rowBody
            )}
            {canExpand && isExpanded && (
              <div
                data-testid={`upgrade-step-detail-${row.step}`}
                className="px-3 pb-2.5 pt-1 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
              >
                <div className="space-y-1.5">
                  {row.details.map((msg, idx) => (
                    <pre
                      key={`${row.step}-${idx}`}
                      className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-words leading-relaxed m-0"
                    >
                      {msg}
                    </pre>
                  ))}
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
};
