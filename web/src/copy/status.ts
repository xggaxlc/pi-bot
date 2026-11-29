/**
 * 状态 → 文案的**唯一来源**（07-web-copy.md §3「状态词表」，07-web §2.1 的 `copy/` 分层）。
 *
 * 只放文案，不放颜色 / className：色板在 `ui/StatusBadge` 里，一处一份。改词只改这里。
 * 枚举沿用看板行（`BoardTask['status']`）；`work_items` 上线后（Phase 2 / W-p）只换这里的输入类型，调用方不动。
 *
 * 用词按 C7-8 术语表：`failed` 对用户说「没完成」（不说「失败」），`cancelled` 说「已停止」（不说「已取消」），
 * `running` 说「进行中」（不说「执行中」）。同一个状态在时间线、检查器、工作卡里必须是同一个词。
 *
 * 详情头 / Handoff 徽标在 §4 第 6 项确认前走 {@link workStatusHeadlineLabel} 的现状映射（执行中 / 执行失败 / 已中止 / 执行超时）。
 * **确认后删除该映射**，四处改走 {@link workStatusLabel}。禁止再开第二张永久词表。
 */
import type { BoardTask } from '../types';

export type WorkStatus = BoardTask['status'];

const LABELS: Record<WorkStatus, string> = {
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  failed: '没完成',
  cancelled: '已停止',
  timeout: '超时',
};

/**
 * 详情头 / Handoff 在 §4 第 6 项确认前的现状映射。
 * `queued` / `completed` 两侧已是「排队中」「已完成」，不必进映射。
 * **确认后删除本映射。**
 */
const HEADLINE_STATUS_OVERRIDES: Partial<Record<WorkStatus, string>> = {
  running: '执行中',
  failed: '执行失败',
  cancelled: '已中止',
  timeout: '执行超时',
};

export function isWorkStatus(value: string): value is WorkStatus {
  return Object.prototype.hasOwnProperty.call(LABELS, value);
}

/** 徽标文案：≤ 4 个字（07-web-copy §1 第 9 条「短」）。未知枚举落到 `LABELS.running`。 */
export function workStatusLabel(status: WorkStatus | string): string {
  return isWorkStatus(status) ? LABELS[status] : LABELS.running;
}

/**
 * 详情头 / Handoff 徽标文案。已知状态走词表（再套现状映射）；未识别值展示原始 `status` 字符串，
 * 不改成「进行中」或空。§4 第 6 项确认后删除映射，改走 {@link workStatusLabel}。
 */
export function workStatusHeadlineLabel(status: string): string {
  if (!isWorkStatus(status)) return status;
  return HEADLINE_STATUS_OVERRIDES[status] ?? LABELS[status];
}

/** 卡片副标题 / 悬停提示的一句话（§3 第三列）。只写这张卡真能拿到的事实，不知道就不编。 */
export function workStatusHint(status: WorkStatus, facts: { error?: string } = {}): string {
  switch (status) {
    case 'queued':
      return '轮到就开始';
    case 'running':
      return '正在做';
    case 'completed':
      return '做完了';
    case 'failed':
      return facts.error ? `没完成：${facts.error}` : '没完成，可以打开详情看原因';
    case 'cancelled':
      return '已经停了';
    case 'timeout':
      return '超过时限，已停止';
    default:
      return '';
  }
}
