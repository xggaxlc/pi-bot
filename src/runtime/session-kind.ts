/**
 * 会话种类判别（D230 / D231 / D260）。
 *
 * 以 `thread.taskId` 为准：主对话没有 taskId；定时执行会话以 `sched:` 开头；分身以 `sa` 开头；
 * Swarm 成员会话以 `sw:` 开头；其余带 taskId 的任务会话就是工单（任务）会话。
 */

export const SWARM_TASK_PREFIX = 'sw:';
export const SWARM_COORDINATOR_TASK_PREFIX = 'swc:';

export function formatSwarmTaskId(swarmId: string, memberName: string): string {
  return `${SWARM_TASK_PREFIX}${swarmId}:${memberName}`;
}

export function formatSwarmCoordinatorTaskId(swarmId: string): string {
  return `${SWARM_COORDINATOR_TASK_PREFIX}${swarmId}`;
}

export function parseSwarmCoordinatorTaskId(
  taskId: string | null | undefined,
): { swarmId: string } | undefined {
  const raw = (taskId ?? '').trim();
  if (!raw.startsWith(SWARM_COORDINATOR_TASK_PREFIX)) return undefined;
  const swarmId = raw.slice(SWARM_COORDINATOR_TASK_PREFIX.length).trim();
  return swarmId ? { swarmId } : undefined;
}

export function parseSwarmTaskId(taskId: string | null | undefined): { swarmId: string; memberName: string } | undefined {
  const raw = (taskId ?? '').trim();
  if (!raw.startsWith(SWARM_TASK_PREFIX)) return undefined;
  const rest = raw.slice(SWARM_TASK_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  return { swarmId: rest.slice(0, sep), memberName: rest.slice(sep + 1) };
}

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

/** Swarm 成员会话。 */
export function isSwarmMemberSession(thread: { taskId?: string } | null | undefined): boolean {
  return sessionTaskId(thread).startsWith(SWARM_TASK_PREFIX);
}

/** Swarm 协调者独立工作会话（`swc:<swarmId>`）。 */
export function isSwarmCoordinatorSession(thread: { taskId?: string } | null | undefined): boolean {
  return sessionTaskId(thread).startsWith(SWARM_COORDINATOR_TASK_PREFIX);
}

/** 任意 Swarm 后台执行会话（成员 `sw:` 或协调者工作会话 `swc:`）。 */
export function isSwarmBackgroundSession(thread: { taskId?: string } | null | undefined): boolean {
  return isSwarmMemberSession(thread) || isSwarmCoordinatorSession(thread);
}

/** 工单（任务）会话：有 taskId，但不是分身、不是定时执行会话、也不是 Swarm 成员会话。 */
export function isAssignmentSession(thread: { taskId?: string } | null | undefined): boolean {
  const id = sessionTaskId(thread);
  return (
    id !== '' &&
    !id.startsWith('sched:') &&
    !id.startsWith('sa') &&
    !id.startsWith(SWARM_TASK_PREFIX) &&
    !id.startsWith(SWARM_COORDINATOR_TASK_PREFIX)
  );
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

/** Swarm 成员会话的对外出口提示：统一走共享消息板直接 @ 下一棒成员，或仅在最终结果/卡住/改分工/拍板时 @coordinator。 */
const SWARM_BOARD_HINT = '请在Swarm内用 swarm_post 发消息：下一步该谁做就直接 @成员名；仅最终结果、卡住或需改分工/拍板时 @coordinator（不确定成员名先调 swarm_status）。';

export const SWARM_SPAWN_REFUSAL = `Swarm成员会话里不能再开分身。${SWARM_BOARD_HINT}`;
export const SWARM_ASSIGN_REFUSAL = `Swarm成员会话里不能派任务。${SWARM_BOARD_HINT}`;
export const SWARM_SEND_MESSAGE_REFUSAL = `Swarm成员会话里不能给其他 Bot 发消息。${SWARM_BOARD_HINT}`;
export const SWARM_MESSAGE_TASK_REFUSAL = `Swarm成员会话里不能给其他任务补话。${SWARM_BOARD_HINT}`;
export const SWARM_ROUTINE_REFUSAL = `Swarm成员会话里不能新建、修改、触发或删除定时任务。${SWARM_BOARD_HINT}`;
export const SWARM_REPORT_TO_USER_REFUSAL = `Swarm 成员会话里不用 report_to_user。${SWARM_BOARD_HINT}`;
export const SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL =
  '协调者工作会话里 report_to_user 只用于 kind: "decision" 挂决定卡；进度和结果用 swarm_post 更新消息板，收尾用 swarm({action:"close"})，主动暂停用 swarm({action:"pause"})。';
/**
 * Swarm 协调者工作会话（`swc:`）禁用的工具集合。
 * 消费方：
 * - `SWARM_COORDINATOR_CAPABILITY_VIEW.omit`（能力清单裁剪）
 * - `allowedToolsForKind('swarm_coordinator')`（ACP 平台桥白名单裁剪）
 * - 原生插件与运行时守卫对 `swc:` 同样拒执行（各自按需引用对应的 refusal 文案）。
 */
export const SWARM_COORDINATOR_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  'spawn_subagent',
  'cancel_subagent',
  'assign_task',
  'message_task',
  'cancel_task',
  'send_message',
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'platform',
  'ext_inspect',
  'ext_save',
  'ext_test',
  'ext_apply',
  'ext_manage',
  'acp_run',
  'skill_promote',
  'followup_set',
  'followup_cancel',
  'followup_list',
  'request_secret',
  'share_workspace',
  'stop_all_work',
]);

const SWARM_COORDINATOR_TOOL_HINT =
  'Swarm 协调者工作会话请通过 swarm({ action: "add" }) 拆活，或用 swarm_post / swarm 协调当前 Swarm。';

export const SWARM_COORDINATOR_SPAWN_REFUSAL = `Swarm 协调者工作会话里不能开分身（spawn_subagent）。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_COORDINATOR_ASSIGN_REFUSAL = `Swarm 协调者工作会话里不能派任务（assign_task）。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL = `Swarm 协调者工作会话里不能给其他 Bot 发消息（send_message）。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL = `Swarm 协调者工作会话里不能给其他任务补话（message_task）。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_COORDINATOR_CANCEL_REFUSAL = `Swarm 协调者工作会话里不能取消外部任务或分身。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_COORDINATOR_ROUTINE_REFUSAL = `Swarm 协调者工作会话里不能新建、修改、触发或删除定时任务。${SWARM_COORDINATOR_TOOL_HINT}`;

export const SWARM_FOLLOWUP_REFUSAL = `Swarm 成员会话不支持设置、取消或查看跟进提醒。${SWARM_BOARD_HINT}`;
export const SWARM_COORDINATOR_FOLLOWUP_REFUSAL = `Swarm 协调者工作会话不支持设置、取消或查看跟进提醒。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_CANCEL_REFUSAL = `Swarm 成员会话里不能取消外部任务或分身。${SWARM_BOARD_HINT}`;
export const SWARM_PLATFORM_REFUSAL = `Swarm 成员会话里不能调用平台管理接口。${SWARM_BOARD_HINT}`;
export const SWARM_COORDINATOR_PLATFORM_REFUSAL = `Swarm 协调者工作会话里不能调用平台管理接口。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_EXT_REFUSAL = `Swarm 成员会话里不能检查或修改功能扩展。${SWARM_BOARD_HINT}`;
export const SWARM_COORDINATOR_EXT_REFUSAL = `Swarm 协调者工作会话里不能检查或修改功能扩展。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_ACP_REFUSAL = `Swarm 成员会话里不能调用外部 ACP 智能体做黑盒委派。${SWARM_BOARD_HINT}`;
export const SWARM_COORDINATOR_ACP_REFUSAL = `Swarm 协调者工作会话里不能调用 acp_run 做黑盒委派，请用 swarm({ action: "add", acpAgentId })。${SWARM_COORDINATOR_TOOL_HINT}`;
export const SWARM_SKILL_PROMOTE_REFUSAL = `Swarm 成员或协调者工作会话里不能提升技能到实例共享目录（skill_promote）。请在用户主对话执行。`;
