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
  queued: { pill: 'text-zinc-500 bg-zinc-50 border-zinc-200/70', dot: 'bg-zinc-400' },
  running: { pill: 'text-blue-600 bg-blue-50 border-blue-200/60', dot: 'bg-blue-500 animate-pulse' },
  completed: { pill: 'text-emerald-600 bg-emerald-50 border-emerald-200/60', dot: 'bg-emerald-500' },
  failed: { pill: 'text-rose-600 bg-rose-50 border-rose-200/60', dot: 'bg-rose-500' },
  cancelled: { pill: 'text-zinc-400 bg-zinc-50 border-zinc-200/60', dot: 'bg-zinc-300' },
  timeout: { pill: 'text-amber-600 bg-amber-50 border-amber-200/70', dot: 'bg-amber-500' },
};

export interface StatusBadgeProps {
  /**
   * 缺省（`undefined`）= **不知道状态**：本组件渲染 `null`，绝不拿「进行中」兜底（D189）。
   */
  status?: BoardTask['status'];
  className?: string;
  /** 覆盖悬停提示；缺省用 `copy/status.ts` 的一句话。 */
  hint?: string;
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({ status, className = '', hint }) => {
  // 不知道状态就别画：说白了比编一个「进行中」好（D189）。
  if (!status) return null;
  const tone = TONES[status] ?? TONES.running;
  return (
    <span
      className={`inline-flex items-center gap-1 shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${tone.pill} ${className}`}
      title={hint ?? workStatusHint(status)}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone.dot}`} />
      <span>{workStatusLabel(status)}</span>
    </span>
  );
};
