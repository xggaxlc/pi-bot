/**
 * 定时汇报卡（S-a，03-spec-scheduler §2.1）。
 *
 * 时间线上一条 `app.scheduled-report` 一张卡：
 * - 标题 `{title} · {M月D日 HH:mm}`（时间按**计划时区**，用 `runAt`，没有就用 `ts`；不写「定时任务：」，
 *   也不写「今天 / 明天」——服务器时区不可靠，03 E5）；
 * - 状态词四态：已完成 / 没完成 / 超时 / 已停止（失败和超时是红边）；
 * - 正文默认前 8 行纯文本，超过才有「展开剩余」，展开后整篇走 `MessageRenderer`；
 * - 送达那一行按三档说（D220，`lib/scheduleDeliver`）：「直接送到聊天」/「送到聊天并让 Bot 跟进」/
 *   「有问题才通知 · 已送到聊天并让 Bot 跟进」；跟进按钮**只给** `deliver: 'card'` 且成功、
 *   正文非空的运行（缺失 `deliver` 的旧 entry 两者都不渲染）；
 * - 同一计划的连续汇报已经由 `lib/scheduled-report-stack.ts` 收成一叠，这里只多一段「此前 N 次」。
 *
 * 展开由 prop 控制（`expanded` + `onToggle`）：本仓库的渲染测试是 `react-dom/server` 的静态渲染
 * （不跑 effect、不处理点击，见 `test/helpers/web.ts`），受控组件让测试能直接断言两种形态。
 */
import React, { useState } from 'react';
import { AlertCircle, CalendarClock, ChevronRight, Zap } from 'lucide-react';
import type { BotConfig, ScheduledTask, ThreadEntry } from '../../types';
import { followScheduleRun } from '../../lib/api';
import {
  SCHEDULED_REPORT_PREVIEW_LINES,
  formatScheduleTime,
  isReportFailure,
  reportFirstLine,
  reportStatusLabel,
} from '../../lib/scheduleRun';
import { MessageRenderer } from '../chat/MessageRenderer';
import { reportDeliverLabel } from '../../lib/scheduleDeliver';
import { DialogShell } from '../../ui/DialogShell';
import { useI18n } from '../../lib/i18n';

export interface ScheduledReportCardProps {
  entry: ThreadEntry;
  /** 同一计划更早的汇报（时间正序）。空数组 = 这一叠只有它自己。 */
  older?: ThreadEntry[];
  /** 计划本身：只用它的 `timezone`（卡片上的时间按计划时区显示）。 */
  schedule?: ScheduledTask;
  /** 展开态开关（受控）。 */
  expanded?: boolean;
  onToggle?: () => void;
  /** 「执行记录」入口：打开运行记录对话框并定位到这次运行。 */
  onOpenRuns?: (scheduleId: string, runId?: string | null) => void;
  allBots?: BotConfig[];
  onSelectBot?: (botId: string) => void;
  showThinking?: boolean;
}

/** 「让 Bot 跟进」按钮的四态。`done` 之后不可再点（后端也有 `woken_at` 兜底，连点不会叫醒两次）。 */
type FollowState = 'idle' | 'pending' | 'done' | 'error';

function statusBadgeClass(failed: boolean, status?: string | null): string {
  if (failed) return 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25';
  if (status === 'completed') return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
  return 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
}

export const ScheduledReportCard: React.FC<ScheduledReportCardProps> = ({
  entry,
  older = [],
  schedule,
  expanded = false,
  onToggle: _onToggle,
  onOpenRuns,
  allBots,
  onSelectBot,
  showThinking,
}) => {
  const [follow, setFollow] = useState<FollowState>('idle');
  const { t } = useI18n();
  const [detailOpen, setDetailOpen] = useState(false);

  const status = entry.status ?? undefined;
  const failed = isReportFailure(status);
  const timeZone = schedule?.timezone;
  const when = formatScheduleTime(entry.runAt ?? entry.ts, timeZone);
  const title = entry.title || t('ws.report.unnamed');

  const text = entry.text ?? '';
  const lines = text.split('\n');
  const hasMoreLines = lines.length > SCHEDULED_REPORT_PREVIEW_LINES;
  const preview = lines.slice(0, SCHEDULED_REPORT_PREVIEW_LINES).join('\n');
  // 跟进只对「这次真的送到聊天了」且成功、且有正文可说的运行开放（§2.2 的 409 就是这一条）。
  const canFollow = entry.deliver === 'card' && status === 'completed' && text.trim().length > 0;
  const expandable = hasMoreLines || older.length > 0;

  const followNow = async (): Promise<void> => {
    if (follow === 'pending' || follow === 'done') return;
    if (!entry.scheduleId || !entry.runId) return;
    setFollow('pending');
    try {
      await followScheduleRun(entry.scheduleId, entry.runId);
      setFollow('done');
    } catch {
      // 409「这次没有送到聊天，不能跟进」/ 500「没能让它跟进」都落在这里：按钮留着，可以重试。
      setFollow('error');
    }
  };

  const followLabel =
    follow === 'done'
      ? t('ws.report.followedUp')
      : follow === 'pending'
        ? t('ws.report.followingUp')
        : follow === 'error'
          ? t('ws.report.followUpRetry')
          : t('ws.report.followUpBtn');

  const accentBar = failed
    ? 'border-l-[3px] border-l-rose-500'
    : status === 'completed'
      ? 'border-l-[3px] border-l-emerald-500'
      : 'border-l-[3px] border-l-[var(--border-strong)]';

  return (
    <div className="my-2 pl-11 max-w-xl" data-scheduled-report="">
      <div
        className={`rounded-[var(--radius-lg)] border border-[var(--border-subtle)] ${accentBar} bg-[var(--bg-elevated)] overflow-hidden text-xs shadow-2xs`}
      >
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <div className="flex items-center gap-2 min-w-0 flex-1 text-left">
            {failed ? (
              <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 flex-shrink-0" />
            ) : (
              <CalendarClock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
            )}
            <span className="font-medium text-[var(--text-primary)] truncate">
              {title}
              {when ? ` · ${when}` : ''}
            </span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border shrink-0 whitespace-nowrap ${statusBadgeClass(
                failed,
                status,
              )}`}
            >
              {reportStatusLabel(status)}
            </span>
            {entry.scheduleSummary && (
              <span className="hidden sm:inline text-[10.5px] text-[var(--text-muted)] truncate">
                · {entry.scheduleSummary}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] flex-shrink-0">
            {entry.scheduleId && onOpenRuns && (
              <button
                type="button"
                onClick={() => onOpenRuns(entry.scheduleId as string, entry.runId)}
                className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] font-medium cursor-pointer transition-colors"
              >
                {t('ws.report.runsBtn')}
              </button>
            )}
            {expandable && (
              <button
                type="button"
                onClick={() => setDetailOpen(true)}
                className="flex items-center gap-0.5 hover:text-[var(--text-primary)] cursor-pointer"
              >
                <span>
                  {hasMoreLines
                    ? t('ws.report.toggleAria')
                    : t('palette.expandOlder', { count: older.length })}
                </span>
                <ChevronRight className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {expanded ? (
          <div className="p-3 bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] border-t border-[var(--border-subtle)] text-[var(--text-primary)] text-xs">
            <MessageRenderer
              content={text}
              allBots={allBots}
              onSelectBot={onSelectBot}
              showThinking={showThinking}
            />
          </div>
        ) : (
          text.trim().length > 0 && (
            <div className="px-3 pb-2 text-xs text-[var(--text-secondary)] whitespace-pre-wrap break-words">{preview}</div>
          )
        )}

        {/* 送达那一行：缺失 `deliver` 的旧 entry 不渲染（也不给跟进按钮）。 */}
        {entry.deliver && (
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-t border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
            <span>{reportDeliverLabel(entry.deliver)}</span>
            {canFollow && (
              <button
                type="button"
                data-follow=""
                disabled={follow === 'pending' || follow === 'done'}
                onClick={() => void followNow()}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium shrink-0 transition-colors ${
                  follow === 'done'
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25 cursor-default'
                    : follow === 'error'
                      ? 'bg-[var(--bg-surface)] text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10 cursor-pointer'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-primary)] border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-60'
                }`}
              >
                <Zap className="w-2.5 h-2.5 shrink-0" />
                <span>{followLabel}</span>
              </button>
            )}
          </div>
        )}

        {/* 归并：更早的同一计划汇报，一行一次。失败的旧条也留在这叠里，不另占一行。 */}
        {expanded && older.length > 0 && (
          <div className="px-3 py-2 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)]">
            <div className="text-[10.5px] font-medium text-[var(--text-muted)] mb-1">{t('ws.report.olderHeader', { count: older.length })}</div>
            <ul className="space-y-1">
              {older.map((run, index) => (
                <li
                  key={run.id || `${entry.id}-older-${index}`}
                  className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] min-w-0"
                >
                  <span className="tabular-nums shrink-0">
                    {formatScheduleTime(run.runAt ?? run.ts, timeZone) || '—'}
                  </span>
                  <span className="shrink-0">·</span>
                  <span
                    className={`shrink-0 ${isReportFailure(run.status) ? 'text-rose-600 dark:text-rose-400' : ''}`}
                  >
                    {reportStatusLabel(run.status)}
                  </span>
                  <span className="shrink-0">·</span>
                  <span className="truncate">{reportFirstLine(run.text)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {detailOpen && (
        <DialogShell
          open={detailOpen}
          onOpenChange={setDetailOpen}
          maxWidthClassName="max-w-2xl"
          title={
            <div className="flex items-center gap-2 min-w-0">
              {failed ? (
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
              ) : (
                <CalendarClock className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              )}
              <span className="truncate">
                {title}
                {when ? ` · ${when}` : ''}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border shrink-0 whitespace-nowrap ${statusBadgeClass(
                  failed,
                  status,
                )}`}
              >
                {reportStatusLabel(status)}
              </span>
            </div>
          }
          description={entry.scheduleSummary || undefined}
        >
          <div className="space-y-4 text-xs">
            <MessageRenderer
              content={text}
              allBots={allBots}
              onSelectBot={onSelectBot}
              showThinking={showThinking}
            />
            {older.length > 0 && (
              <div className="pt-3 border-t border-[var(--border-subtle)]">
                <div className="text-[11px] font-medium text-[var(--text-muted)] mb-2">{t('ws.report.olderHeader', { count: older.length })}</div>
                <ul className="space-y-1.5">
                  {older.map((run, index) => (
                    <li
                      key={run.id || `${entry.id}-modal-older-${index}`}
                      className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] min-w-0"
                    >
                      <span className="tabular-nums shrink-0">
                        {formatScheduleTime(run.runAt ?? run.ts, timeZone) || '—'}
                      </span>
                      <span className="shrink-0">·</span>
                      <span
                        className={`shrink-0 ${isReportFailure(run.status) ? 'text-rose-600 dark:text-rose-400' : ''}`}
                      >
                        {reportStatusLabel(run.status)}
                      </span>
                      <span className="shrink-0">·</span>
                      <span className="truncate text-[var(--text-muted)]">{reportFirstLine(run.text) || t('ws.report.emptyBody')}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </DialogShell>
      )}
    </div>
  );
};
