import React, { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Folder } from 'lucide-react';
import type { SwarmDetailView, SwarmMessageView } from '../../types';
import { useI18n } from '../../lib/i18n';
import { formatRemainingDuration, formatShortClock, isSwarmTerminal } from './swarmDisplay';

export const SwarmRunDetails: React.FC<{
  swarm: SwarmDetailView;
  messages: readonly SwarmMessageView[];
  nowTick: number;
  defaultOpen?: boolean;
}> = ({ swarm, messages, nowTick, defaultOpen = false }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const terminal = isSwarmTerminal(swarm.status);
  const aliveCount = swarm.members.filter((m) => m.state !== 'killed').length;
  const wakesLeft = Math.max(0, swarm.maxAutoWakes - swarm.autoWakeCount);
  const msgsLeft = Math.max(0, swarm.maxBoardMessages - swarm.botMessageCount);
  const nearWakeLimit = swarm.maxAutoWakes > 0 && swarm.autoWakeCount / swarm.maxAutoWakes >= 0.75;
  const nearMsgLimit = swarm.maxBoardMessages > 0 && swarm.botMessageCount / swarm.maxBoardMessages >= 0.75;
  const hasDeadline =
    !terminal && typeof swarm.deadlineAt === 'number' && Number.isFinite(swarm.deadlineAt) && swarm.deadlineAt > 0;
  const deadlineRemainingMs = hasDeadline ? swarm.deadlineAt! - nowTick : 0;
  const deadlineExpired = hasDeadline && deadlineRemainingMs <= 0;
  const deadlineText = hasDeadline
    ? deadlineExpired
      ? t('swarm.progress.metricDeadlineExpired', { time: formatShortClock(swarm.deadlineAt!, nowTick) })
      : t('swarm.progress.metricDeadline', {
          time: formatShortClock(swarm.deadlineAt!, nowTick),
          remaining: formatRemainingDuration(deadlineRemainingMs),
        })
    : '';
  const workDir = swarm.workDir?.trim() ?? '';
  const hasCoordWakes =
    typeof swarm.coordinatorWakeCount === 'number' && Number.isFinite(swarm.coordinatorWakeCount);
  const hasCoordDelivered =
    typeof swarm.coordinatorLastDeliveredSeq === 'number' && Number.isFinite(swarm.coordinatorLastDeliveredSeq);
  const coordinatorStatsText =
    hasCoordWakes && hasCoordDelivered
      ? t('swarm.coordinator.stats', {
          wakes: swarm.coordinatorWakeCount!,
          seq: swarm.coordinatorLastDeliveredSeq!,
        })
      : hasCoordWakes
        ? t('swarm.coordinator.statsWakes', { wakes: swarm.coordinatorWakeCount! })
        : hasCoordDelivered
          ? t('swarm.coordinator.statsDelivered', { seq: swarm.coordinatorLastDeliveredSeq! })
          : '';
  const hasAlerts = !terminal && (nearWakeLimit || nearMsgLimit || deadlineExpired);

  return (
    <section className="space-y-1.5 min-w-0">
      {hasAlerts && (
        <div
          data-testid="swarm-run-details-alerts"
          className="flex flex-wrap items-center gap-1.5 px-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          {nearWakeLimit && (
            <span className="tabular-nums">
              {t('swarm.flow.runDetailsAlertWake', { left: wakesLeft, max: swarm.maxAutoWakes })}
            </span>
          )}
          {nearMsgLimit && (
            <span className="tabular-nums">
              {t('swarm.flow.runDetailsAlertMsg', { left: msgsLeft, max: swarm.maxBoardMessages })}
            </span>
          )}
          {deadlineExpired && (
            <span data-testid="swarm-progress-deadline" className="tabular-nums">
              {deadlineText}
            </span>
          )}
        </div>
      )}

      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] min-w-0 overflow-hidden">
        <button
          type="button"
          data-testid="swarm-run-details-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="w-full min-h-[40px] sm:min-h-[34px] px-3 py-1.5 flex items-center justify-between gap-2 text-left text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5">
            {open ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            )}
            <span>{t('swarm.flow.runDetails')}</span>
          </span>
          <span className="text-[11px] font-normal text-[var(--text-muted)] tabular-nums truncate">
            {t('swarm.progress.metricMembers', { count: swarm.members.length })} ·{' '}
            {t('swarm.progress.metricMessages', { count: swarm.boardSeq || messages.length })}
          </span>
        </button>

        {open && (
          <dl
            data-testid="swarm-run-details-body"
            className="border-t border-[var(--border-subtle)] px-3 py-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-[11.5px]"
          >
            <div className="flex items-baseline justify-between gap-2 min-w-0">
              <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsMembersQuota')}</dt>
              <dd className="text-[var(--text-primary)] tabular-nums text-right">
                {t('swarm.flow.runDetailsMembersValue', { alive: aliveCount, max: swarm.maxMembers })}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2 min-w-0">
              <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsMessages')}</dt>
              <dd className="text-[var(--text-primary)] tabular-nums text-right">
                {swarm.boardSeq || messages.length}
              </dd>
            </div>
            {!terminal && (
              <>
                <div className="flex items-baseline justify-between gap-2 min-w-0">
                  <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsWakeQuota')}</dt>
                  <dd
                    className={`tabular-nums text-right ${
                      nearWakeLimit ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {t('swarm.flow.runDetailsQuotaValue', {
                      left: wakesLeft,
                      max: swarm.maxAutoWakes,
                      used: swarm.autoWakeCount,
                    })}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-2 min-w-0">
                  <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsMsgQuota')}</dt>
                  <dd
                    className={`tabular-nums text-right ${
                      nearMsgLimit ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {t('swarm.flow.runDetailsQuotaValue', {
                      left: msgsLeft,
                      max: swarm.maxBoardMessages,
                      used: swarm.botMessageCount,
                    })}
                  </dd>
                </div>
              </>
            )}
            {deadlineText && !deadlineExpired && (
              <div className="flex items-baseline justify-between gap-2 min-w-0 sm:col-span-2">
                <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsDeadline')}</dt>
                <dd data-testid="swarm-progress-deadline" className="text-[var(--text-primary)] tabular-nums text-right">
                  {deadlineText}
                </dd>
              </div>
            )}
            {coordinatorStatsText && (
              <div className="flex items-baseline justify-between gap-2 min-w-0 sm:col-span-2">
                <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsCoordinator')}</dt>
                <dd
                  data-testid="swarm-progress-coordinator-stats"
                  className="text-[var(--text-primary)] tabular-nums text-right"
                >
                  {coordinatorStatsText}
                </dd>
              </div>
            )}
            {workDir && (
              <div className="flex items-center justify-between gap-2 min-w-0 sm:col-span-2">
                <dt className="text-[var(--text-muted)] shrink-0">{t('swarm.flow.runDetailsWorkDir')}</dt>
                <dd
                  data-testid="swarm-progress-workdir"
                  title={workDir}
                  className="inline-flex items-center gap-1 min-w-0 font-mono text-[11px] text-[var(--text-secondary)]"
                >
                  <Folder className="w-3 h-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="truncate">{workDir}</span>
                </dd>
              </div>
            )}
          </dl>
        )}
      </div>
    </section>
  );
};
