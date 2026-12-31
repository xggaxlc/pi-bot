import React from 'react';
import { Clock, Inbox } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { Hint } from '../../components/Tooltip';
import type { ActivityBotItem, ActivityView } from './sidebarActivity';

interface SidebarActivityListProps {
  view: ActivityView;
  onMarkAllRead?: (botIds: string[]) => void;
  onSwitchToAll?: () => void;
  renderBotItem: (
    item: ActivityBotItem,
    options: { showActivityTime: boolean },
  ) => React.ReactNode;
}

/** 侧栏「动态」面板：按「待处理 > 运行中 > 最近活跃」三区互斥扁平展示。 */
export const SidebarActivityList: React.FC<SidebarActivityListProps> = ({
  view,
  onMarkAllRead,
  onSwitchToAll,
  renderBotItem,
}) => {
  const { t } = useI18n();
  const isEmpty =
    view.attention.length === 0 && view.running.length === 0 && view.recent.length === 0;

  if (isEmpty) {
    return (
      <div
        data-sidebar-activity-list=""
        className="flex-1 overflow-y-auto px-3 py-8 flex flex-col items-center justify-center text-center"
      >
        <div className="w-10 h-10 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-muted)] mb-3">
          <Inbox className="w-5 h-5" />
        </div>
        <p className="text-xs font-medium text-[var(--text-primary)]">
          {t('sidebar.activity.emptyTitle')}
        </p>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)] max-w-[200px]">
          {t('sidebar.activity.emptyDesc')}
        </p>
        {onSwitchToAll && (
          <button
            type="button"
            onClick={onSwitchToAll}
            className="mt-4 h-7 px-3 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] transition-colors cursor-pointer"
          >
            {t('sidebar.activity.backToAll')}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-sidebar-activity-list=""
      className="relative flex-1 overflow-y-auto px-2 py-2.5"
    >
      <div className="space-y-4">
        {view.attention.length > 0 && (
          <section data-activity-section="attention" className="space-y-1">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 min-w-0">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                <span className="truncate">{t('sidebar.activity.attention')}</span>
                <span className="text-[10px] font-normal tabular-nums shrink-0">
                  {view.attention.length}
                </span>
              </span>
              {view.unreadBotIds.length > 0 && onMarkAllRead && (
                <Hint label={t('sidebar.activity.markAllReadTitle')}>
                  <button
                    type="button"
                    data-activity-mark-all-read=""
                    onClick={() => onMarkAllRead(view.unreadBotIds)}
                    className="rounded-[var(--radius-xs)] px-1 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_45%,transparent)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                  >
                    {t('sidebar.activity.markAllRead')}
                  </button>
                </Hint>
              )}
            </div>
            <div className="space-y-0.5">
              {view.attention.map((item) => renderBotItem(item, { showActivityTime: false }))}
            </div>
          </section>
        )}

        {view.running.length > 0 && (
          <section data-activity-section="running" className="space-y-1">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 min-w-0">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span className="truncate">{t('sidebar.activity.running')}</span>
                <span className="text-[10px] font-normal tabular-nums shrink-0">
                  {view.running.length}
                </span>
              </span>
            </div>
            <div className="space-y-0.5">
              {view.running.map((item) => renderBotItem(item, { showActivityTime: false }))}
            </div>
          </section>
        )}

        {view.recent.length > 0 && (
          <section data-activity-section="recent" className="space-y-1">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 min-w-0">
                <Clock className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                <span className="truncate">{t('sidebar.activity.recent')}</span>
                <span className="text-[10px] font-normal tabular-nums shrink-0">
                  {view.recent.length}
                </span>
              </span>
            </div>
            <div className="space-y-0.5">
              {view.recent.map((item) => renderBotItem(item, { showActivityTime: true }))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
