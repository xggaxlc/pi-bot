import type { ThreadEntry } from '../../../types';
import { alignSendFileEntries, buildFoldedProcessLayout, type ProcessGroupLayout } from '../../../lib/processGroup';
import { describeMessageBody } from '../../../lib/taskExecutionView';
import { getIntlLocale, t as translate } from '../../../lib/i18n';

export interface RunTraceOptions {
  showThinking?: boolean;
}

export interface RunTranscriptView {
  visibleEntries: ThreadEntry[];
  processLayout: ProcessGroupLayout & { thinkingFolded: Set<number> };
}

/**
 * 按计划时区格式化「MM/DD HH:mm:ss」；时区非法时回退浏览器默认时区，避免抛出异常。
 */
export function formatRunDateTime(ts: number | null | undefined, timeZone?: string | null): string {
  if (!ts || ts <= 0) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const baseOptions: Intl.DateTimeFormatOptions = {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  };
  if (timeZone) {
    try {
      return date.toLocaleString(getIntlLocale(), { ...baseOptions, timeZone });
    } catch {
      // fallback below
    }
  }
  try {
    return date.toLocaleString(getIntlLocale(), baseOptions);
  } catch {
    return '—';
  }
}

/**
 * 按计划时区格式化「HH:mm:ss」；没有有效时间戳时返回空串（不编造时间）。
 */
export function formatRunClock(ts: number | null | undefined, timeZone?: string | null): string {
  if (!ts || ts <= 0) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const baseOptions: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  };
  if (timeZone) {
    try {
      return date.toLocaleTimeString(getIntlLocale(), { ...baseOptions, timeZone });
    } catch {
      // fallback below
    }
  }
  try {
    return date.toLocaleTimeString(getIntlLocale(), baseOptions);
  } catch {
    return '';
  }
}

/**
 * 格式化单次运行耗时（如 `28s` / `1m 1s` / `1h 5m`）；未结束时返回「进行中」。
 */
export function formatRunDuration(startedAt: number, completedAt: number | null): string {
  if (!completedAt || completedAt < startedAt) return translate('ws.sched.runStatus.inProgress');
  const sec = Math.max(1, Math.round((completedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * 判断定时任务后台会话的一条记录是否有可展示内容。
 *
 * 与任务执行控制台（`describeMessageBody`）保持同一口径：纯 tool_call 的空正文 assistant 回合、
 * 关掉思考展示时的 thinking-only 回合、以及没有任何正文/附件/错误的占位记录一律过滤，
 * 避免在运行日志里出现空白边框卡片。
 */
export function isVisibleRunEntry(entry: ThreadEntry, options: RunTraceOptions = {}): boolean {
  if (entry.role === 'tool') return true;
  const hasText = Boolean(entry.text?.trim());
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  if (entry.role === 'assistant') {
    const body = describeMessageBody(entry, { showThinking: options.showThinking ?? true });
    return body.renderer || body.error !== null || hasAttachments;
  }
  if (entry.role === 'user' || entry.role === 'bot-file') {
    return hasText || hasAttachments;
  }
  if (entry.role === 'note' || entry.role === 'bot-message' || entry.role === 'work-progress') {
    return hasText;
  }
  if (entry.role === 'task-card') {
    return Boolean(entry.title?.trim() || hasText);
  }
  return false;
}

/**
 * 过滤空白条目并按主时间线规则折叠连续的中间过程（thinking-only 回合与工具调用），
 * 并在末轮思考紧跟过程组时将其并入上一组，避免重复卡片。
 */
export function buildRunTranscriptView(
  entries: readonly ThreadEntry[] | null | undefined,
  options: RunTraceOptions = {},
): RunTranscriptView {
  const showThinking = options.showThinking ?? true;
  const visibleEntries = alignSendFileEntries(
    (entries ?? []).filter((entry) => isVisibleRunEntry(entry, { showThinking })),
  );
  const processLayout = buildFoldedProcessLayout(visibleEntries, {
    showThinking,
    showTools: true,
  });
  return { visibleEntries, processLayout };
}

/**
 * 判断一条触发指令是否较长、值得默认折叠为单行预览条。
 */
export function isLongTriggerPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return trimmed.includes('\n') || trimmed.length > 96;
}

export type ScheduleRunsMobilePane = 'list' | 'detail';

/**
 * 计算定时任务运行记录弹窗打开时的移动端默认视图：
 * - 带 `initialRunId`（如从对话里的定时汇报卡点进某次运行）时直达详情；
 * - 否则默认先看记录列表，避免小屏把列表与详情上下硬劈成两段。
 */
export function resolveInitialMobilePane(
  initialRunId: string | null | undefined,
): ScheduleRunsMobilePane {
  return initialRunId ? 'detail' : 'list';
}

/**
 * 运行记录加载完成或出错后兜底移动端视图：无记录或报错时退回列表页，避免停在空详情。
 */
export function reconcileMobilePaneAfterLoad(
  current: ScheduleRunsMobilePane,
  hasRuns: boolean,
  hasError: boolean,
): ScheduleRunsMobilePane {
  if (hasError || !hasRuns) return 'list';
  return current;
}

/**
 * 在详情页按偏移量（-1 上一条 / +1 下一条）切换运行记录；越界返回 null。
 */
export function stepRunSelection<T extends { id: string }>(
  runs: readonly T[],
  selectedRunId: string | null,
  delta: -1 | 1,
): string | null {
  if (!selectedRunId || runs.length === 0) return null;
  const index = runs.findIndex((r) => r.id === selectedRunId);
  if (index < 0) return null;
  const target = runs[index + delta];
  return target ? target.id : null;
}
