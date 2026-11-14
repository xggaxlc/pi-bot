import type { ThreadEntry } from '../types';
import { alignSendFileEntries, buildFoldedProcessLayout, type ProcessGroupLayout } from './processGroup';
import { describeMessageBody } from './taskExecutionView';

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
      return date.toLocaleString('zh-CN', { ...baseOptions, timeZone });
    } catch {
      // fallback below
    }
  }
  try {
    return date.toLocaleString('zh-CN', baseOptions);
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
      return date.toLocaleTimeString('zh-CN', { ...baseOptions, timeZone });
    } catch {
      // fallback below
    }
  }
  try {
    return date.toLocaleTimeString('zh-CN', baseOptions);
  } catch {
    return '';
  }
}

/**
 * 格式化单次运行耗时（如 `28s` / `1m 1s` / `1h 5m`）；未结束时返回「进行中」。
 */
export function formatRunDuration(startedAt: number, completedAt: number | null): string {
  if (!completedAt || completedAt < startedAt) return '进行中';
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
