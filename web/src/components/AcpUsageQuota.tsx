import React, { useSyncExternalStore } from 'react';
import { AlertCircle, BarChart3, Loader2, RefreshCw } from 'lucide-react';
import { fetchAcpAgentUsage } from '../lib/api';
import { t, useI18n } from '../lib/i18n';
import type { AcpUsageBucketView, AcpUsageView } from '../types';

export interface AcpUsageState {
  loading: boolean;
  usage: AcpUsageView | null;
  error: string | null;
}

const EMPTY_USAGE_STATE: AcpUsageState = Object.freeze({
  loading: false,
  usage: null,
  error: null,
});

const usageStore = new Map<string, AcpUsageState>();
const inFlightRequests = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function getUsageSnapshot(agentId: string): AcpUsageState {
  return usageStore.get(agentId) ?? EMPTY_USAGE_STATE;
}

export function clearAcpUsageCache(agentId?: string): void {
  if (agentId) {
    usageStore.delete(agentId);
  } else {
    usageStore.clear();
  }
  notifyListeners();
}

export async function triggerAcpUsageFetch(agentId: string): Promise<void> {
  const existing = inFlightRequests.get(agentId);
  if (existing) return existing;

  const prev = getUsageSnapshot(agentId);
  usageStore.set(agentId, { ...prev, loading: true, error: null });
  notifyListeners();

  const pending = fetchAcpAgentUsage(agentId)
    .then((res) => {
      if (res.ok && res.usage) {
        usageStore.set(agentId, {
          loading: false,
          usage: res.usage,
          error: null,
        });
      } else {
        usageStore.set(agentId, {
          loading: false,
          usage: res.code === 'unsupported' ? null : prev.usage,
          error:
            res.code === 'unsupported'
              ? t('dialogs.acpQuota.unsupported')
              : res.error || t('dialogs.acpQuota.failed'),
        });
      }
    })
    .catch((err: unknown) => {
      usageStore.set(agentId, {
        loading: false,
        usage: prev.usage,
        error: err instanceof Error ? err.message : t('dialogs.acpQuota.failed'),
      });
    })
    .finally(() => {
      if (inFlightRequests.get(agentId) === pending) {
        inFlightRequests.delete(agentId);
      }
      notifyListeners();
    });

  inFlightRequests.set(agentId, pending);
  return pending;
}

export function useAcpUsageState(agentId?: string | null): AcpUsageState {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => {
        listeners.delete(onStoreChange);
      };
    },
    () => (agentId ? getUsageSnapshot(agentId) : EMPTY_USAGE_STATE),
    () => (agentId ? getUsageSnapshot(agentId) : EMPTY_USAGE_STATE),
  );
}

export function formatQuotaPercent(fraction: number): string {
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return `${Math.round(clamped * 100)}%`;
}

export function formatQuotaWindowLabel(bucket: Pick<AcpUsageBucketView, 'window' | 'name'>): string {
  const win = (bucket.window || '').trim().toLowerCase();
  if (win === '5h' || win === '5_hour' || win === 'pt5h') return t('dialogs.acpQuota.win5h');
  if (win === 'weekly' || win === 'week' || win === '7d' || win === 'p7d') {
    return t('dialogs.acpQuota.winWeekly');
  }
  return bucket.name;
}

export function formatQuotaResetCountdown(
  resetTime: string | undefined,
  nowMs = Date.now(),
): string | null {
  if (!resetTime) return null;
  const targetMs = Date.parse(resetTime);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) return t('dialogs.acpQuota.resetSoon');
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return t('dialogs.acpQuota.resetMin', { m: totalMinutes });
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? t('dialogs.acpQuota.resetHourMin', { h: totalHours, m: remMinutes }) : t('dialogs.acpQuota.resetHour', { h: totalHours });
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? t('dialogs.acpQuota.resetDayHour', { d: days, h: remHours }) : t('dialogs.acpQuota.resetDay', { d: days });
}

export function formatQuotaCheckedAgo(checkedAt: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - checkedAt) / 1000));
  if (diffSec < 60) return t('dialogs.acpQuota.justNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('dialogs.acpQuota.minsAgo', { m: mins });
  const hours = Math.floor(mins / 60);
  return t('dialogs.acpQuota.hoursAgo', { h: hours });
}

export function quotaBarColorClass(fraction: number): string {
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  if (clamped <= 0.15) return 'bg-rose-500';
  if (clamped <= 0.35) return 'bg-amber-500';
  return 'bg-[var(--accent-brand)]';
}

export interface AcpUsageQuotaProps {
  agentId: string;
  variant?: 'inspector' | 'card';
  /** 测试或服务端预填充状态，未提供时从全局按需缓存读取。 */
  initialState?: AcpUsageState;
}

export const AcpUsageQuota: React.FC<AcpUsageQuotaProps> = ({
  agentId,
  variant = 'inspector',
  initialState,
}) => {
  const { t } = useI18n();
  const subscribedState = useAcpUsageState(agentId);
  const state = initialState ?? subscribedState;
  const { loading, usage, error } = state;

  if (variant === 'card' && !loading && !usage && !error) {
    return null;
  }

  const singleGroupName = usage && usage.groups.length === 1 ? usage.groups[0]!.name : null;

  const renderBuckets = (buckets: readonly AcpUsageBucketView[]) => (
    <div className="space-y-2">
      {buckets.map((bucket) => {
        const pctText = formatQuotaPercent(bucket.remainingFraction);
        const pctNum = Math.round(Math.min(1, Math.max(0, bucket.remainingFraction)) * 100);
        const resetText = formatQuotaResetCountdown(bucket.resetTime);
        return (
          <div key={bucket.id} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[var(--text-secondary)] font-medium truncate">
                  {formatQuotaWindowLabel(bucket)}
                </span>
                {resetText && (
                  <span className="text-[10px] text-[var(--text-muted)] truncate">
                    · {resetText}
                  </span>
                )}
              </div>
              <span className="font-mono font-semibold text-[var(--text-primary)] text-[10.5px] shrink-0">
                {pctText}
              </span>
            </div>
            <div className="h-1.5 w-full bg-[var(--bg-surface-2)] rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-300 rounded-full ${quotaBarColorClass(bucket.remainingFraction)}`}
                style={{ width: `${Math.max(pctNum, pctNum > 0 ? 2 : 0)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );

  if (variant === 'card') {
    return (
      <div className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-2">
        {loading && !usage && (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
            <span>{t('dialogs.acpQuota.querying')}</span>
          </div>
        )}
        {error && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1">
            <AlertCircle className="w-3 h-3 shrink-0" />
            <span>{error}</span>
          </p>
        )}
        {usage && usage.groups.length === 0 && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
              <span>{t('dialogs.acpQuota.title')}</span>
              <span>{formatQuotaCheckedAgo(usage.checkedAt)}</span>
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">{t('dialogs.acpQuota.empty')}</div>
          </div>
        )}
        {usage && usage.groups.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
              <span>{t('dialogs.acpQuota.title')}{singleGroupName ? ` · ${singleGroupName}` : ''}</span>
              <span>{formatQuotaCheckedAgo(usage.checkedAt)}</span>
            </div>
            <div className="space-y-2.5">
              {usage.groups.map((group) => (
                <div key={group.name} className="space-y-1.5">
                  {usage.groups.length > 1 && (
                    <div className="text-[10.5px] font-medium text-[var(--text-secondary)]">
                      {group.name}
                    </div>
                  )}
                  {renderBuckets(group.buckets)}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium min-w-0">
          <BarChart3 className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
          <span className="truncate">
            {t('dialogs.acpQuota.title')}{singleGroupName ? ` · ${singleGroupName}` : ''}
          </span>
        </span>

        {!usage && !loading ? (
          <button
            type="button"
            onClick={() => void triggerAcpUsageFetch(agentId)}
            aria-label={t('dialogs.acpQuota.checkAria')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-2.5 h-2.5 shrink-0" />
            <span>{t('dialogs.acpQuota.checkBtn')}</span>
          </button>
        ) : loading ? (
          <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)] shrink-0">
            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
            <span>{t('dialogs.acpQuota.checking')}</span>
          </span>
        ) : (
          <div className="flex items-center gap-1.5 shrink-0">
            {usage && (
              <span className="text-[10px] text-[var(--text-muted)]">
                {formatQuotaCheckedAgo(usage.checkedAt)}
              </span>
            )}
            <button
              type="button"
              onClick={() => void triggerAcpUsageFetch(agentId)}
              aria-label={t('dialogs.acpQuota.refreshAria')}
              title={t('dialogs.acpQuota.refreshAria')}
              className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="p-2 rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {usage && usage.groups.length === 0 && (
        <div className="text-[11px] text-[var(--text-muted)]">{t('dialogs.acpQuota.empty')}</div>
      )}

      {usage && usage.groups.length > 0 && (
        <div className="space-y-2.5">
          {usage.groups.map((group) => (
            <div key={group.name} className="space-y-1.5">
              {usage.groups.length > 1 && (
                <div className="text-[10.5px] font-medium text-[var(--text-secondary)]">
                  {group.name}
                </div>
              )}
              {renderBuckets(group.buckets)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
