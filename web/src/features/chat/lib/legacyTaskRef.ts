import type { ThreadEntry } from '../../../types';

/**
 * **只服务旧数据**的老任务报告规则（C7-14：旧 transcript 不迁移，必须一直能看）。
 *
 * 平台在回执 / 报告的第一行写过 `[任务 #t2 完成] 写周报`（`src/runtime/assignment.ts`）。那时候 entry 上没有
 * `taskId`，所以旧渲染器只能从正文里认「这是一份报告 / 它讲的是哪条工单」—— 这是**唯一**允许扫正文的地方，
 * 而且只对**没有 `taskId`** 的 entry 生效（W-w，07-spec-web-batch2 §3 第 2 条）。
 *
 * 新数据一律带 `entry.taskId`：判定（是不是报告块、这张卡指哪条工单、点「详情」开哪一条）只看那个字段。
 * 正文里随手写一句 `[任务 #t9]` / `#t9` 不再能把用户的话变成一张卡或一个链接。
 *
 * 两条规则都**原样搬自** `ChatMessageList.tsx`（W-w 只是搬家 + 加了「没有 taskId」这个前置条件）：
 * 报告块判定是 `startsWith`（`[任务 #t2 完成]` 这种带状态的表头也算报告），认工单号是行首正则（要求
 * `#id` 后面紧跟 `]`）。不要「顺手统一」成一个：前者放宽会把报告块弄丢，后者放宽会认错号。
 */

/** 旧报告块的判定：正文以 `[任务 #` 开头（旧实现就是 `trim().startsWith('[任务 #')`）。 */
const LEGACY_TASK_REPORT_PREFIX = '[任务 #';

/** 认工单号：行首 `[任务 #<id>]`。行号后面必须有 `]`，否则 `[任务 #t2 完成]` 这种表头认不出号（旧行为）。 */
const LEGACY_TASK_REF = /^\[任务 #([a-zA-Z0-9_-]+)\]/;

/** 从旧数据的表头里认工单号；认不出（或根本不是表头）= `undefined`。不做 trim（旧正则就是行首匹配）。 */
export function legacyTaskRefId(text: string): string | undefined {
  const match = (text ?? '').match(LEGACY_TASK_REF);
  return match ? match[1] : undefined;
}

/**
 * 这条 entry 是不是一份**旧**任务报告（老渲染器的折叠块）。
 *
 * 三个条件缺一不可：`role === 'user'`（旧数据就是这么写的）、**没有 `taskId`**（有就是新数据，走工作卡）、
 * 正文以 `[任务 #` 开头。第三条只在第二条成立时才有机会被读到。
 */
export function isLegacyTaskReport(entry: Pick<ThreadEntry, 'role' | 'text'> & { taskId?: string }): boolean {
  if (entry.role !== 'user' || entry.taskId) return false;
  return (entry.text ?? '').trim().startsWith(LEGACY_TASK_REPORT_PREFIX);
}
