/**
 * 定时任务「一次运行」的文案与时间格式（S-a，03-spec-scheduler §2.1）。
 *
 * 时间线上那张汇报卡、它的归并行、以及运行记录对话框（`components/ScheduleRunsDialog.tsx`）都在这里取词，
 * 免得同一件事在两处叫两个名字。纯函数、不碰 React，根测试可以直接 import（`test/web-render.test.ts`）。
 *
 * 两套状态词，别混：
 * - 汇报卡 / 归并行（时间线上给用户看的一句话）：`reportStatusLabel` → 已完成 / 没完成 / 超时 / 已停止。
 * - 运行记录对话框的徽标（带图标的那种）：写在对话框里，`skipped` 用 `skipReasonLabel`。
 *
 * `skipped` 不是失败：它是「这一档没跑」。落到 default「执行失败」会让人以为计划一直在出错。
 */
import type { ScheduledRunStatus } from '../types';
import { getActiveLocale, t as translate } from './i18n';

/**
 * 停机多久以内还会补跑（`src/runtime/scheduler.ts` 的 `RESTART_CATCHUP_GRACE_MS`）。
 * 前后端各写一份常量（前端不该 import 服务端模块），改判定时两处一起改；文案用分钟数，不写死「15」。
 */
export const RESTART_CATCHUP_GRACE_MINUTES = 15;

/** 汇报卡正文默认显示几行（§2.1：超过才有「展开剩余」）。 */
export const SCHEDULED_REPORT_PREVIEW_LINES = 8;

/** 归并行里「首行」最多几个字。 */
export const SCHEDULED_REPORT_LINE_CLIP = 40;

/** 时间线上那次运行的状态词（短句）。缺状态的老 entry 不判失败，只说「已结束」。 */
export function reportStatusLabel(status?: ScheduledRunStatus | string | null): string {
  switch (status) {
    case 'completed':
      return translate('ws.sched.runStatus.completedFull');
    case 'failed':
      return translate('ws.sched.runStatus.failedShort');
    case 'timeout':
      return translate('ws.sched.runStatus.timeout');
    case 'cancelled':
      return translate('ws.sched.runStatus.cancelled');
    case 'running':
      return translate('ws.sched.runStatus.running');
    case 'skipped':
      return translate('ws.sched.runStatus.skipped');
    default:
      return translate('ws.sched.runStatus.ended');
  }
}

/** 失败和超时用红边（§2.1）。`skipped` / `cancelled` 不是失败。 */
export function isReportFailure(status?: ScheduledRunStatus | string | null): boolean {
  return status === 'failed' || status === 'timeout';
}

/**
 * 「这一档为什么没跑」（§2.1 / §3）。
 *
 * `overlap` = 上一次还在跑；`restart-miss` = 停机超过宽限期，不补跑；未知或空 = 只说「这次跳过」。
 */
export function skipReasonLabel(reason?: string | null): string {
  switch (reason) {
    case 'overlap':
      return translate('ws.sched.skipOverlap');
    case 'restart-miss':
      return translate('ws.sched.skipRestartMiss', { mins: RESTART_CATCHUP_GRACE_MINUTES });
    default:
      return translate('ws.sched.skipGeneric');
  }
}

/**
 * 「M月D日 HH:mm」，按计划时区。
 *
 * 为什么不用 `toLocaleString`：zh-CN 下 `month: 'numeric'` 出来是 `1/2 09:05`（`'long'` 又给「一月」），
 * 而规格要的是 `1月2日 09:05`。选项与规格逐字一致，只是自己拼——`formatToParts` 给的还是同一份 ICU 结果。
 *
 * 时区非法（计划里存了脏值）回退 ISO：不猜「今天 / 明天」，服务器时区不可靠（03 E5）。
 */
export function formatScheduleTime(ts?: number | null, timeZone?: string | null): string {
  if (!ts) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const locale = getActiveLocale();
    const parts = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      ...(timeZone ? { timeZone } : {}),
      month: locale === 'en' ? 'short' : 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
    const month = value('month');
    const day = value('day');
    const hour = value('hour');
    const minute = value('minute');
    if (!month || !day) return date.toISOString();
    return locale === 'en' ? `${month} ${day} ${hour}:${minute}` : `${month}月${day}日 ${hour}:${minute}`;
  } catch {
    return date.toISOString();
  }
}

/** 归并行用的一行摘要：第一条非空行，最多 {@link SCHEDULED_REPORT_LINE_CLIP} 字。 */
export function reportFirstLine(text?: string | null): string {
  const line = (text ?? '').split('\n').find((item) => item.trim().length > 0) ?? '';
  const trimmed = line.trim();
  return trimmed.length > SCHEDULED_REPORT_LINE_CLIP
    ? `${trimmed.slice(0, SCHEDULED_REPORT_LINE_CLIP)}…`
    : trimmed;
}
