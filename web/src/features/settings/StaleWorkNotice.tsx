import React from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import type { StaleWorkItem, StaleWorkReport } from '../../types';
import { useI18n } from '../../lib/i18n';

/**
 * 「卡住但没人知道」的运行行（G-31）。
 *
 * 只看 props，不自己取数：`/api/system/stale-work` 的请求在 `AboutTab` 里发一次（打开面板时），数据形状与
 * 判据都在服务端（`src/runtime/stale-work.ts`）。三种状态分开说：
 *
 *   1. **查不到**（网络 / 500 / `ok:false`）→ 明说「这不代表没有」，不能显示成「一切正常」；
 *   2. 真没有 → 不渲染（面板平时不该多一块）；
 *   3. 有 → 逐条列 id、标题、多久没动、为什么判它卡住、怎么清。
 *
 * 这些行的共同点：看板写着 `running`，harness 那边已经没人能推进它（任务没了 / 定义接不了 / 该唤醒没人叫），
 * 于是它**永久占着并发名额**，不取消就再也不会有结果。
 */
export const StaleWorkNotice: React.FC<{
  report: StaleWorkReport | null;
  /** 请求本身失败时的文案；`null` / 省略 = 没失败。 */
  error?: string | null;
}> = ({ report, error }) => {
  const { t } = useI18n();
  if (error) {
    return (
      <div className="flex items-start gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">{t('settings.stale.errTitle')}</div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-words">
            {error}{t('settings.stale.errSuffix')}
          </p>
        </div>
      </div>
    );
  }
  if (!report) return null;
  if (!report.ok) {
    return (
      <div className="flex items-start gap-3 p-3.5 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">{t('settings.stale.unknownTitle')}</div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5 break-words">
            {report.error || t('settings.stale.fetchFailed')}{t('settings.stale.unknownSuffix')}
          </p>
        </div>
      </div>
    );
  }
  if (report.total === 0) return null;

  const age = (item: StaleWorkItem): string => {
    const minutes = Math.max(1, Math.round(item.ageMs / 60_000));
    if (minutes < 60) return t('settings.stale.ageMin', { n: minutes });
    const hours = Math.round(minutes / 6) / 10;
    return t('settings.stale.ageHr', { n: hours });
  };
  const label: Record<StaleWorkItem['kind'], string> = { task: t('settings.stale.kindTask'), subagent: t('settings.stale.kindSubagent'), schedule: t('settings.stale.kindSchedule') };

  return (
    <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-4 space-y-3">
      <div className="flex items-start gap-3">
        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            {t('settings.stale.foundPrefix')}{report.total}{t('settings.stale.foundSuffix')}
          </div>
          <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
            {t('settings.stale.foundDesc')}
          </p>
        </div>
      </div>
      <ul className="space-y-2">
        {report.items.map((item) => (
          <li
            key={`${item.kind}:${item.id}`}
            className="rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-amber-500/25 px-3 py-2 space-y-1"
          >
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                [{label[item.kind]}] {item.id}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                <Clock className="w-3 h-3" />
                {t('settings.stale.idleFor', { age: age(item) })}
              </span>
              {item.botName && <span className="text-[11px] text-[var(--text-muted)]">{item.botName}</span>}
              {item.title && <span className="text-[11px] text-[var(--text-secondary)] truncate">{item.title}</span>}
            </div>
            <p className="text-[11px] text-amber-800 dark:text-amber-300 break-words">{item.detail}</p>
            <p className="text-[11px] text-[var(--text-muted)]">{t('settings.stale.howToClear', { action: item.action })}</p>
          </li>
        ))}
      </ul>
      {report.truncated && (
        <p className="text-[11px] text-amber-700 dark:text-amber-300">{t('settings.stale.truncated', { count: report.items.length })}</p>
      )}
    </div>
  );
};
