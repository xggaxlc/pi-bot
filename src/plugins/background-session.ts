import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { AppThread } from '../domain/docs.js';
import { isAssignmentSession } from '../runtime/session-kind.js';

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
 * - Task sessions without a valid `taskId` are refused: the session kind cannot be classified.
 * - Work-order (assignment) sessions allow `background` / `waitSec` with `notifyOnExit: false`: the model
 *   must poll `bg_job_list` / `bg_job_logs` itself and is never woken automatically.
 * - Subagents & routine workers refuse non-daemon background work so finished/one-shot tasks are never
 *   unexpectedly woken later; their daemons use `notifyOnExit: false`.
 * - Work-order daemons use `notifyOnExit: true` (wakes only on error/timeout while the work-order is still
 *   queued/running; `deliverBackgroundJobCompletion` fail-closes once the work-order is missing or ended).
 *
 * `toolName` only shapes the refusal copy: the caller must be told to fall back to *its own* synchronous form
 * (`bash` / `remote_bash` / `acp_run`). Delegated agents have no `daemon` mode, so their copy never suggests one.
 */
export async function resolveBackgroundSessionPolicy(
  api: ToolExecutionApi,
  context: Context,
  daemonRequested: boolean,
  toolName: 'bash' | 'remote_bash' | 'acp_run' | 'bg_job_start',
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
    const taskId = typeof doc.taskId === 'string' ? doc.taskId.trim() : '';
    if (!taskId) {
      return {
        ok: false,
        message: '任务会话缺少 taskId，无法判定会话类型，已拒绝启动后台命令。',
      };
    }
    if (isAssignmentSession({ taskId })) {
      return {
        ok: true,
        threadBotId,
        // Work-orders: non-daemon background jobs never wake; daemons wake only on error/timeout while active.
        notifyOnExit: daemonRequested,
        kind: doc.kind,
      };
    }
    if (!daemonRequested) {
      return {
        ok: false,
        message:
          toolName === 'acp_run'
            ? '分身会话或定时任务不支持非常驻的后台执行（避免错位唤醒）；请改用同步 acp_run 调用。'
            : toolName === 'bg_job_start'
              ? '分身、Swarm 或定时任务会话不支持使用 bg_job_start 启动后台命令（避免错位唤醒）；请改用同步命令执行。'
              : `分身会话或定时任务不支持非常驻的后台执行（避免错位唤醒）；仅常驻服务可传 daemon: true，或改用同步 ${toolName} 调用。`,
      };
    }
    return {
      ok: true,
      threadBotId,
      notifyOnExit: false,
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
 * Build user/model-facing wake guidance returned when work enters managed background mode.
 * When `notifyOnExit` is false (e.g. subagent / routine worker), MUST NOT claim abnormal exit wakes the session.
 * `kind` only picks the noun (`后台命令` vs `外部智能体任务`), never the wake semantics.
 */
export function formatBackgroundStartWakeHint(job: {
  daemon: boolean;
  notifyOnExit: boolean;
  kind?: 'shell' | 'acp';
}): string {
  const noun = job.kind === 'acp' ? '外部智能体任务' : '后台命令';
  if (!job.notifyOnExit) {
    return job.daemon
      ? '常驻模式已启动（当前会话不启用后台通知，如需查看状态或输出请调用 bg_job_list / bg_job_logs）。'
      : `${noun}已启动（不会自动通知；请自行调用 bg_job_list / bg_job_logs 查看状态和输出，不要结束本轮干等通知）。`;
  }
  return job.daemon
    ? '常驻模式已启动（仅异常退出或超时时唤醒通知）。'
    : '完成后会自动唤醒当前对话，请向用户说明已转后台并结束本轮等待通知，切勿写 sleep 循环轮询。';
}
