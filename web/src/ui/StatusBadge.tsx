/**
 * 状态徽标（07-web §2.1 的 `ui/` 设计系统原语）。
 *
 * 时间线、检查器、工作卡以前各写一份状态色（ChatMessageList / CollaborationsSection / SubagentsSection），
 * 同一个「已完成」三种类名、三个词。这里收成一份：**文案来自 `copy/status.ts`，颜色只在本文件**。
 *
 * 文字 + 圆点一起用：状态不只靠颜色区分（07-web-ux §2.9 可访问性），`animate-pulse` 只在运行中出现。
 */
import React from 'react';
import type { BoardTask } from '../types';
import { workStatusHint, workStatusLabel, type WorkStatus } from '../copy/status';

interface Tone {
  /** 胶囊底色 / 边框 / 文字色 */
  pill: string;
  /** 圆点（或图标）颜色 */
  dot: string;
}

const TONES: Record<WorkStatus, Tone> = {
  queued: {
    pill: 'text-[var(--text-secondary)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
    dot: 'bg-[var(--text-muted)]',
  },
  running: {
    pill: 'text-sky-700 bg-sky-500/10 border-sky-500/20 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-400/20',
    dot: 'bg-sky-500 dark:bg-sky-400 animate-pulse',
  },
  completed: {
    pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/20',
    dot: 'bg-emerald-500 dark:bg-emerald-400',
  },
  failed: {
    pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/20',
    dot: 'bg-rose-500 dark:bg-rose-400',
  },
  cancelled: {
    pill: 'text-[var(--text-muted)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
    dot: 'bg-[color-mix(in_srgb,var(--text-muted)_70%,transparent)]',
  },
  timeout: {
    pill: 'text-amber-700 bg-amber-500/10 border-amber-500/20 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/20',
    dot: 'bg-amber-500 dark:bg-amber-400',
  },
};

export interface StatusBadgeProps {
  /**
   * 缺省（`undefined`）或未知值 = **不知道状态**：本组件渲染 `null`，绝不拿「进行中」兜底（D189）。
   */
  status?: BoardTask['status'];
  className?: string;
  /** 覆盖悬停提示；缺省用 `copy/status.ts` 的一句话。 */
  hint?: string;
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({ status, className = '', hint }) => {
  // 不知道状态就别画：说白了比编一个「进行中」好（D189）。
  const tone = status ? TONES[status] : undefined;
  if (!status || !tone) return null;
  return (
    <span
      className={`inline-flex items-center gap-1 shrink-0 whitespace-nowrap rounded-[var(--radius-sm)] border px-1.5 py-0.5 text-[10.5px] font-medium leading-none ${tone.pill} ${className}`}
      title={hint ?? workStatusHint(status)}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone.dot}`} />
      <span>{workStatusLabel(status)}</span>
    </span>
  );
};
