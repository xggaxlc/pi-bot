import { t as translate } from './i18n';

/**
 * 定时任务的三档送达方式（D220）：创建 / 编辑弹窗、设置页、聊天里的汇报卡片共用这一份文案。
 *
 * - `if_needed`（新建缺省）：有问题才通知 —— 没事聊天里零消息；有事送到聊天并让 Bot 跟进（叫醒）。
 * - `wake`：每次有结果都送到聊天并让 Bot 跟进。
 * - `card`：只送到聊天，不叫醒 Bot（卡片不进 Bot 的上下文）。
 *
 * 三档都受同一条判定约束：巡检收尾说 `notify: false`、或成功却什么都没写，就什么都不送。
 */
export type ScheduleDeliver = 'card' | 'wake' | 'if_needed';

/** 弹窗里的三个选项，顺序即展示顺序（缺省那一档在最前）。 */
export const SCHEDULE_DELIVER_OPTIONS: readonly { value: ScheduleDeliver; label: string; hint: string }[] = [
  { value: 'if_needed', label: '有问题才通知', hint: '没事不出声；有问题送到聊天并让 Bot 跟进处理' },
  { value: 'wake', label: '每次都让 Bot 跟进', hint: '每次有结果都送到聊天，并叫醒 Bot 跟进' },
  { value: 'card', label: '只送到聊天', hint: '有结果就在聊天里放一张卡片，不叫醒 Bot' },
];

/** 新建计划的缺省（与后端 `RoutineService.create` 一致）。 */
export function getScheduleDeliverOptions(): readonly { value: ScheduleDeliver; label: string; hint: string }[] {
  return [
    { value: 'if_needed', label: translate('ws.sched.deliver.ifNeededLabel'), hint: translate('ws.sched.deliver.ifNeededHint') },
    { value: 'wake', label: translate('ws.sched.deliver.wakeLabel'), hint: translate('ws.sched.deliver.wakeHint') },
    { value: 'card', label: translate('ws.sched.deliver.cardLabel'), hint: translate('ws.sched.deliver.cardHint') },
  ];
}

export const DEFAULT_SCHEDULE_DELIVER: ScheduleDeliver = 'if_needed';

/** 读到的值 → 三档之一；不认识按 `wake`（与后端读库同一条口径）。 */
export function normalizeScheduleDeliver(deliver?: string | null): ScheduleDeliver {
  return deliver === 'card' || deliver === 'if_needed' ? deliver : 'wake';
}

/**
 * 汇报卡片底部那一行：这次**实际**怎么送的。`if_needed` 送到了就一定叫醒过，所以说清楚两件事。
 * 缺省（旧 entry 没有 `deliver`）返回空串 —— 调用方不渲染那一行。
 */
export function reportDeliverLabel(deliver?: string | null): string {
  if (deliver === 'if_needed') return translate('ws.sched.report.ifNeeded');
  if (deliver === 'wake') return translate('ws.sched.report.wake');
  if (deliver === 'card') return translate('ws.sched.report.card');
  return '';
}
