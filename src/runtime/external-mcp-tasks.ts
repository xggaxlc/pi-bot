import type { BoardTask } from '../domain/types.js';
import {
  TERMINAL_STATUSES,
  hasTasksExtension,
  isoOf,
  jsonRpcError,
  missingTasksCapabilityError,
  textResult,
  type CallScope,
  type CallToolResult,
  type ExternalMcpPlatform,
  type ResolvedExternalMcpOpts,
} from './external-mcp-protocol.js';

export function mapTaskStatus(status: BoardTask['status']): string {
  if (status === 'queued' || status === 'running') return 'working';
  if (status === 'timeout') return 'failed';
  return status;
}

export function failureText(task: BoardTask): string {
  const error = (task.error ?? '').trim();
  if (error) return error;
  return task.status === 'timeout' ? '任务执行超时' : '任务执行失败';
}

export function completedText(task: BoardTask): string {
  return task.result.trim() ? task.result : '任务已完成（没有产出文本）';
}

export function terminalResult(task: BoardTask): CallToolResult {
  if (task.status === 'completed') {
    return textResult(completedText(task), false);
  }
  if (task.status === 'cancelled') {
    return textResult(task.error.trim() || `任务 #${task.id} 已取消`, true);
  }
  return textResult(failureText(task), true);
}

export function createdResult(task: BoardTask): CallToolResult {
  return textResult(
    `任务 #${task.id} 已创建（状态: ${task.status}），目标 Bot: ${task.toBotId}，标题: ${task.title}。请调用 wait_task({ taskId: "${task.id}" }) 等待结果（单次最多等 30 秒）；也可用 get_task({ taskId: "${task.id}" }) 查看状态、cancel_task({ taskId: "${task.id}" }) 取消。`,
    false,
    { taskId: task.id, status: task.status, toBotId: task.toBotId, title: task.title },
  );
}

export function pendingResult(task: BoardTask): CallToolResult {
  const progress = (task.progress ?? '').trim();
  const detail = progress ? `，当前进度：${progress}` : '';
  return textResult(
    `任务 #${task.id} 尚未完成（状态: ${task.status}${detail}）。请调用 wait_task({ taskId: "${task.id}" }) 继续等待，也可用 get_task({ taskId: "${task.id}" }) 查看状态、cancel_task({ taskId: "${task.id}" }) 取消。`,
    false,
    { taskId: task.id, status: task.status },
  );
}

export function summaryResult(task: BoardTask, nowMs: number): CallToolResult {
  const progress = (task.progress ?? '').trim();
  const lines = [
    `任务 #${task.id}`,
    `标题: ${task.title}`,
    `状态: ${task.status}`,
    `目标 Bot: ${task.toBotId}`,
    `进度: ${progress || '（无）'}`,
    `创建时间: ${isoOf(task.createdAt, nowMs)}`,
  ];
  const structured: Record<string, unknown> = {
    taskId: task.id,
    title: task.title,
    status: task.status,
    toBotId: task.toBotId,
    progress,
    createdAt: isoOf(task.createdAt, nowMs),
  };
  if (task.status === 'completed') {
    const result = completedText(task);
    lines.push(`结果: ${result}`);
    structured.result = result;
  } else if (task.status === 'failed' || task.status === 'timeout' || task.status === 'cancelled') {
    const error = failureText(task);
    if (task.error?.trim() || task.status !== 'cancelled') {
      lines.push(`错误: ${error}`);
      structured.error = error;
    }
  }
  return textResult(lines.join('\n'), false, structured);
}

export function waitResult(task: BoardTask): CallToolResult {
  return TERMINAL_STATUSES.has(task.status) ? terminalResult(task) : pendingResult(task);
}

export function busyWaitResult(task: BoardTask): CallToolResult {
  return textResult(
    `任务 #${task.id} 仍在运行（状态: ${task.status}），当前等待请求过多，请稍后重试 wait_task，或先用 get_task({ taskId: "${task.id}" }) 查看状态。`,
    true,
    { taskId: task.id, status: task.status, retry: true },
  );
}

function taskFields(task: BoardTask, opts: ResolvedExternalMcpOpts): Record<string, unknown> {
  const now = opts.now();
  return {
    taskId: task.id,
    status: mapTaskStatus(task.status),
    createdAt: isoOf(task.createdAt, now),
    lastUpdatedAt: isoOf(task.updatedAt ?? task.completedAt ?? task.createdAt, now),
    ttlMs: opts.taskTtlMs,
    pollIntervalMs: opts.taskPollIntervalMs,
  };
}

export function createTaskResult(task: BoardTask, opts: ResolvedExternalMcpOpts): Record<string, unknown> {
  return {
    resultType: 'task',
    ...taskFields(task, opts),
  };
}

export function getTaskResult(task: BoardTask, opts: ResolvedExternalMcpOpts): Record<string, unknown> {
  const base = {
    resultType: 'complete',
    ...taskFields(task, opts),
  };
  if (task.status === 'completed') {
    return {
      ...base,
      result: {
        content: [{ type: 'text', text: completedText(task) }],
        isError: false,
      },
    };
  }
  if (task.status === 'failed' || task.status === 'timeout') {
    const message = failureText(task);
    return {
      ...base,
      statusMessage: message,
      error: { code: -32603, message },
    };
  }
  if (task.status === 'queued' || task.status === 'running') {
    const progress = (task.progress ?? '').trim();
    return progress ? { ...base, statusMessage: progress } : base;
  }
  return base;
}

/** 只认当前客户端自己建的工单：跨客户端、历史裸 `external:mcp` 一律视为未找到。 */
export function lookupExternalTask(
  platform: ExternalMcpPlatform,
  taskId: string,
  scope: CallScope,
): BoardTask | undefined {
  const task = platform.db.getTask(taskId);
  if (!task || task.fromBotId !== scope.sourceId) return undefined;
  return task;
}

export async function waitForExternalTask(
  platform: ExternalMcpPlatform,
  taskId: string,
  waitMs: number,
): Promise<BoardTask | undefined> {
  const initial = platform.db.getTask(taskId);
  if (!initial || TERMINAL_STATUSES.has(initial.status)) return initial;
  return await new Promise<BoardTask | undefined>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = (task?: BoardTask) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      unsubscribe?.();
      resolve(task ?? platform.db.getTask(taskId));
    };
    const check = (task?: BoardTask) => {
      const current = task ?? platform.db.getTask(taskId);
      if (!current || TERMINAL_STATUSES.has(current.status)) finish(current);
    };
    unsubscribe = platform.events.subscribe((event) => {
      if (event.type !== 'task') return;
      const data = event.data as BoardTask | undefined;
      if (data?.id === taskId) check(data);
    });
    timer = setTimeout(() => finish(), waitMs);
    timer.unref?.();
    poll = setInterval(() => check(), Math.min(100, Math.max(10, Math.floor(waitMs / 4) || 10)));
    poll.unref?.();
    check();
  });
}

function taskLookupError(id: unknown): Record<string, unknown> {
  return jsonRpcError(id, -32602, 'Failed to retrieve task: Task not found');
}

export async function handleExternalTasksGet(
  platform: ExternalMcpPlatform,
  opts: ResolvedExternalMcpOpts,
  id: unknown,
  params: Record<string, unknown>,
  scope: CallScope,
): Promise<Record<string, unknown>> {
  if (!hasTasksExtension(params)) return missingTasksCapabilityError(id);
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  const task = taskId ? lookupExternalTask(platform, taskId, scope) : undefined;
  if (!task) return taskLookupError(id);
  return { jsonrpc: '2.0', id, result: getTaskResult(task, opts) };
}

export async function handleExternalTasksUpdate(
  platform: ExternalMcpPlatform,
  id: unknown,
  params: Record<string, unknown>,
  scope: CallScope,
): Promise<Record<string, unknown>> {
  if (!hasTasksExtension(params)) return missingTasksCapabilityError(id);
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  const task = taskId ? lookupExternalTask(platform, taskId, scope) : undefined;
  if (!task) return taskLookupError(id);
  return jsonRpcError(id, -32601, 'tasks/update 暂不支持输入写回，请改用 message_task 追加任务说明');
}

export async function handleExternalTasksCancel(
  platform: ExternalMcpPlatform,
  id: unknown,
  params: Record<string, unknown>,
  scope: CallScope,
): Promise<Record<string, unknown>> {
  if (!hasTasksExtension(params)) return missingTasksCapabilityError(id);
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  const task = taskId ? lookupExternalTask(platform, taskId, scope) : undefined;
  if (!task) return taskLookupError(id);
  if (!TERMINAL_STATUSES.has(task.status)) {
    try {
      await platform.cancelTask({
        taskId,
        reason: '外部接入取消',
        fromBotId: scope.sourceId,
      });
    } catch {
      // cancellation is cooperative; still acknowledge the request
    }
  }
  return { jsonrpc: '2.0', id, result: { resultType: 'complete' } };
}
