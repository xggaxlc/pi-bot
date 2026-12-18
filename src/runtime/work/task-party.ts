import type { BoardTask } from '../../domain/types.js';

/**
 * 工单当事人校验：只有派单方（`task.fromBotId`）或执行方（`task.toBotId`）能操作工单；
 * 人工控制台（`source === 'user'`）视为当事人放行。
 *
 * 非当事人一律按「没有任务」处理（fail-closed），不泄漏任务是否存在。
 * `cancel_task` 与 `message_task` 共用这一条口径。
 */
export function isTaskParty(
  task: Pick<BoardTask, 'fromBotId' | 'toBotId'>,
  caller: { fromBotId: string; source?: 'bot' | 'user' },
): boolean {
  if (caller.source === 'user') return true;
  return caller.fromBotId === task.fromBotId || caller.fromBotId === task.toBotId;
}
