/**
 * 会话种类判别（D230 / D231 / D260）。
 *
 * 以 `thread.taskId` 为准：主对话没有 taskId；定时执行会话以 `sched:` 开头；分身以 `sa` 开头；
 * 其余带 taskId 的任务会话就是工单（任务）会话。
 */

export function sessionTaskId(thread: { taskId?: string } | null | undefined): string {
  return thread?.taskId ?? '';
}

/** 定时任务的执行会话（主运行与 `sched:check:` 检查会话都算）。 */
export function isRoutineWorkerSession(thread: { taskId?: string } | null | undefined): boolean {
  return sessionTaskId(thread).startsWith('sched:');
}

/** 私有分身会话。 */
export function isSubagentSession(thread: { taskId?: string } | null | undefined): boolean {
  return sessionTaskId(thread).startsWith('sa');
}

/** 工单（任务）会话：有 taskId，但不是分身、也不是定时执行会话。 */
export function isAssignmentSession(thread: { taskId?: string } | null | undefined): boolean {
  const id = sessionTaskId(thread);
  return id !== '' && !id.startsWith('sched:') && !id.startsWith('sa');
}

/** 工单会话或分身会话：D260 禁止在这里派单、开分身、给其他 Bot / 任务传话。 */
export function isTaskOrSubagentSession(thread: { taskId?: string } | null | undefined): boolean {
  return isAssignmentSession(thread) || isSubagentSession(thread);
}

/**
 * 拒绝之后的出路（D260）。工单会话与分身会话里唯一的对外出口是 `report_to_user`：它写进上一级会话的工作卡，
 * `kind: 'decision'` 还能发决定卡要人拍板。八条拒绝文本都带上这句——只把结论写进最后一条回复的模型，遇到
 * 真要人决定或要汇报进度的事就没有下一步了（`ROUTINE_ASSIGN_REFUSAL` 指 `routine_complete summary` 同理）。
 */
const REPORT_TO_USER_HINT = '要用户拍板或汇报进度，用 report_to_user。';

/** `spawn_subagent` from a work-order session (D260). Model-visible, glossary terms only (D228). */
export const ASSIGNMENT_SPAWN_REFUSAL =
  `任务会话里不能开分身。把任务自己做完，把结论写在最后一条回复里。${REPORT_TO_USER_HINT}`;

/** `assign_task` from a work-order session (D260). */
export const ASSIGNMENT_ASSIGN_REFUSAL =
  `任务会话里不能再派任务。把当前任务自己做完，把结论写在最后一条回复里。${REPORT_TO_USER_HINT}`;

/** `send_message` from a work-order session (D260). */
export const ASSIGNMENT_SEND_MESSAGE_REFUSAL =
  `任务会话里不能给其他 Bot 发消息。把当前任务自己做完，把结论写在最后一条回复里。${REPORT_TO_USER_HINT}`;

/** `message_task` from a work-order session (D260). */
export const ASSIGNMENT_MESSAGE_TASK_REFUSAL =
  `任务会话里不能给其他任务补话。把当前任务自己做完，把结论写在最后一条回复里。${REPORT_TO_USER_HINT}`;

/** `spawn_subagent` from a subagent session (D131 / D260). */
export const SUBAGENT_SPAWN_REFUSAL = `分身会话里不能再开分身。把结论写在最后一条回复里即可。${REPORT_TO_USER_HINT}`;

/** `assign_task` from a subagent session (D260). */
export const SUBAGENT_ASSIGN_REFUSAL = `分身会话里不能派任务。把结论写在最后一条回复里即可。${REPORT_TO_USER_HINT}`;

/** `send_message` from a subagent session (D260). */
export const SUBAGENT_SEND_MESSAGE_REFUSAL =
  `分身会话里不能给其他 Bot 发消息。把结论写在最后一条回复里即可。${REPORT_TO_USER_HINT}`;

/** `message_task` from a subagent session (D260). */
export const SUBAGENT_MESSAGE_TASK_REFUSAL =
  `分身会话里不能给其他任务补话。把结论写在最后一条回复里即可。${REPORT_TO_USER_HINT}`;
