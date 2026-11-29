/**
 * 状态徽标（07-web §2.1 的 `ui/` 设计系统原语）。
 *
 * 时间线、检查器、工作卡以前各写一份状态色（ChatMessageList / CollaborationsSection / SubagentsSection），
 * 同一个「已完成」三种类名、三个词。这里收成一份：**文案来自 `copy/status.ts`（词表为唯一来源），颜色只在本文件**。
 * `headline` 已知状态与词表相同，未识别值仍展示原始 `status`。
 *
 * 文字 + 圆点一起用：状态不只靠颜色区分（07-web-ux §2.9 可访问性），`animate-pulse` 只在运行中出现。
 * `appearance="icon"` 是详情头更重的变体（图标替代圆点），色板仍是这一份，禁止再内嵌一份。
 */
import React from 'react';
import { AlertCircle, CheckCircle2, Clock, StopCircle } from 'lucide-react';
import {
  isWorkStatus,
  workStatusHeadlineLabel,
  workStatusHint,
  workStatusLabel,
  type WorkStatus,
} from '../copy/status';

interface Tone {
  /** 胶囊底色 / 边框 / 文字色 */
  pill: string;
  /** 圆点（或图标）颜色 */
  dot: string;
  icon: string;
}

const TONES: Record<WorkStatus, Tone> = {
  queued: {
    pill: 'text-[var(--text-secondary)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
    dot: 'bg-[var(--text-muted)]',
    icon: 'text-[var(--text-muted)]',
  },
  running: {
    pill: 'text-sky-700 bg-sky-500/10 border-sky-500/20 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-400/25',
    dot: 'bg-sky-500 dark:bg-sky-400 animate-pulse',
    icon: 'text-sky-500 dark:text-sky-400',
  },
  completed: {
    pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
    dot: 'bg-emerald-500 dark:bg-emerald-400',
    icon: 'text-emerald-600 dark:text-emerald-400',
  },
  failed: {
    pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/25',
    dot: 'bg-rose-500 dark:bg-rose-400',
    icon: 'text-rose-600 dark:text-rose-400',
  },
  cancelled: {
    pill: 'text-[var(--text-muted)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
    dot: 'bg-[var(--text-muted)]/70',
    icon: 'text-[var(--text-muted)]',
  },
  timeout: {
    pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
    dot: 'bg-amber-500 dark:bg-amber-400',
    icon: 'text-amber-600 dark:text-amber-400',
  },
};

const UNKNOWN_PILL = 'text-[var(--text-secondary)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]';

function StatusIcon({ status, className }: { status: WorkStatus; className: string }) {
  const cls = `w-3 h-3 ${className}`;
  switch (status) {
    case 'queued':
    case 'timeout':
      return <Clock className={cls} />;
    case 'completed':
      return <CheckCircle2 className={cls} />;
    case 'cancelled':
      return <StopCircle className={cls} />;
    case 'failed':
      return <AlertCircle className={cls} />;
    case 'running':
      return <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${TONES.running.dot}`} />;
  }
}

export interface StatusBadgeProps {
  /**
   * 缺省（`undefined`）= **不知道状态**：本组件渲染 `null`，绝不拿「进行中」兜底（D189）。
   * 这只覆盖 `undefined`，不覆盖未识别的枚举字符串。
   */
  status?: string;
  className?: string;
  /** 覆盖悬停提示；缺省用 `copy/status.ts` 的一句话。 */
  hint?: string;
  /**
   * `default`：时间线 / 检查器 / 工作卡，走 {@link workStatusLabel}。
   * `headline`：详情头 / Handoff，走 {@link workStatusHeadlineLabel}（已知状态与词表相同，未识别值仍展示原始 `status`）。
   */
  surface?: 'default' | 'headline';
  /** `icon` 是详情头更重的外观（图标 + 略大字号），色板不变。 */
  appearance?: 'dot' | 'icon';
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({
  status,
  className = '',
  hint,
  surface = 'default',
  appearance = 'dot',
}) => {
  // 不知道状态就别画：说白了比编一个「进行中」好（D189）。只覆盖 undefined。
  if (status === undefined) return null;

  const known = isWorkStatus(status);
  const label = surface === 'headline' ? workStatusHeadlineLabel(status) : workStatusLabel(status);
  const tone = known ? TONES[status] : undefined;
  const sizeClass =
    appearance === 'icon'
      ? 'gap-1 px-2.5 py-0.5 text-[11px] shadow-xs'
      : 'gap-1 px-1.5 py-0.5 text-[10px]';

  return (
    <span
      className={`inline-flex items-center shrink-0 whitespace-nowrap rounded-full border font-medium leading-none ${sizeClass} ${tone?.pill ?? UNKNOWN_PILL} ${className}`}
      title={hint ?? (known ? workStatusHint(status) : undefined)}
    >
      {known && appearance === 'icon' ? (
        <StatusIcon status={status} className={tone!.icon} />
      ) : known ? (
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone!.dot}`} />
      ) : null}
      <span>{label}</span>
    </span>
  );
};
