import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { AppThread } from '../domain/docs.js';
import { isRoutineWorkerSession, isSubagentSession } from '../runtime/session-kind.js';

export type BackgroundSessionPolicyResult =
  | {
      ok: true;
      threadBotId?: string;
      notifyOnExit: boolean;
      kind: 'dm' | 'group' | 'task';
    }
  | {
      ok: false;
      message: string;
    };

/**
 * Strictly validate session kind before entering managed background execution (fail-closed).
 *
 * - If `api.snapshot` is unavailable, throws, returns null/empty, or lacks a valid `kind`, refuse.
 * - Any `kind === 'task'` session (subagent, routine worker, or work-order/assignment) refuses
 *   non-daemon background commands so finished/one-shot tasks are never unexpectedly woken later.
 * - Subagents & routine workers use `notifyOnExit: false` even in `daemon: true`.
 * - Active work-orders use `notifyOnExit: true` in `daemon: true` (wakes only on error/timeout while active;
 *   `deliverBackgroundJobCompletion` skips delivery once the work-order ends).
 */
export async function resolveBackgroundSessionPolicy(
  api: ToolExecutionApi,
  context: Context,
  daemonRequested: boolean,
  toolName: 'bash' | 'remote_bash',
): Promise<BackgroundSessionPolicyResult> {
  const maybeSnapshot = (api as { snapshot?: unknown }).snapshot;
  if (typeof maybeSnapshot !== 'function') {
    return {
      ok: false,
      message: '当前调用上下文缺少会话快照接口（snapshot），已拒绝启动后台命令。',
    };
  }

  let rawDoc: unknown;
  try {
    rawDoc = await (maybeSnapshot as (...args: unknown[]) => Promise<unknown>).call(
      api,
      AppThread,
      api.conversationId,
      context,
    );
  } catch {
    return {
      ok: false,
      message: '无法读取当前会话元信息（snapshot 调用失败），已拒绝启动后台命令。',
    };
  }

  if (!rawDoc || typeof rawDoc !== 'object') {
    return {
      ok: false,
      message: '当前会话文档不存在或为空，已拒绝启动后台命令。',
    };
  }

  const doc = rawDoc as { kind?: unknown; botId?: unknown; taskId?: unknown };
  if (doc.kind !== 'dm' && doc.kind !== 'group' && doc.kind !== 'task') {
    return {
      ok: false,
      message: '无法识别当前会话类型（缺少有效 kind），已拒绝启动后台命令。',
    };
  }

  const threadBotId = typeof doc.botId === 'string' && doc.botId.trim() ? doc.botId.trim() : undefined;

  if (doc.kind === 'task') {
    if (!daemonRequested) {
      return {
        ok: false,
        message: `任务会话、分身或定时任务不支持完成后自动唤醒的后台命令（避免错位唤醒）；仅常驻服务可传 daemon: true，或改用同步 ${toolName}。`,
      };
    }
    const threadRef = { taskId: typeof doc.taskId === 'string' ? doc.taskId : undefined };
    const isRoutineOrSubagent = isRoutineWorkerSession(threadRef) || isSubagentSession(threadRef);
    return {
      ok: true,
      threadBotId,
      notifyOnExit: !isRoutineOrSubagent,
      kind: doc.kind,
    };
  }

  return {
    ok: true,
    threadBotId,
    notifyOnExit: true,
    kind: doc.kind,
  };
}

/**
 * Build user/model-facing wake guidance returned when a command enters managed background mode.
 * When `notifyOnExit` is false (e.g. subagent / routine worker), MUST NOT claim abnormal exit wakes the session.
 */
export function formatBackgroundStartWakeHint(job: { daemon: boolean; notifyOnExit: boolean }): string {
  if (!job.notifyOnExit) {
    return job.daemon
      ? '常驻模式已启动（当前会话不启用后台通知，如需查看状态或输出请调用 bg_job_list / bg_job_logs）。'
      : '后台命令已启动（当前会话不启用自动通知，如需查看状态或输出请调用 bg_job_list / bg_job_logs）。';
  }
  return job.daemon
    ? '常驻模式已启动（仅异常退出或超时时唤醒通知）。'
    : '完成后会自动唤醒当前对话，请向用户说明已转后台并结束本轮等待通知，切勿写 sleep 循环轮询。';
}
