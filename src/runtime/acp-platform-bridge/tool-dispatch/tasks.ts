import type { PluginServices } from '../../services.js';
import { externalSourceDisplayName } from '../../../contracts/external-mcp.js';
import type { BridgeToolResult } from '../types.js';

export function runListTasksTool(
  services: PluginServices,
  botId: string,
  args: Record<string, unknown>,
): BridgeToolResult {
  if (args.scope !== undefined) {
    return {
      text: 'scope 参数已移除：要查别人的任务请用 botId 显式指定 Bot id；省略 botId 只列自己的。',
      isError: true,
    };
  }
  const targetBotId = (typeof args.botId === 'string' ? args.botId.trim() : '') || botId;
  const tasks = services.listTasks({
    botId: targetBotId,
    status: (typeof args.status === 'string' && args.status ? args.status : undefined) as never,
  });
  if (tasks.length === 0) return { text: '(没有任务)' };
  const text = tasks
    .slice(0, 30)
    .map(
      (task) =>
        `#${task.id} [${task.status}] ${task.title}\n  ${externalSourceDisplayName(task.fromBotId)} → ${task.toBotId} · ${new Date(task.createdAt).toLocaleString()}${
          task.progress ? `\n  进度: ${task.progress}` : ''
        }${task.error ? `\n  错误: ${task.error}` : ''}`,
    )
    .join('\n');
  return { text };
}

export async function runAssignTaskTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const result = await services.assignTask({
    fromConversationId: conversationId,
    toBotId: typeof args.to === 'string' ? args.to.trim() : '',
    title: typeof args.title === 'string' ? args.title.trim() : '',
    spec: typeof args.spec === 'string' ? args.spec.trim() : '',
    priority: args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal',
    fromTool: true,
  });
  return {
    text: result.message,
    isError: !result.ok,
    ...(result.ok && result.task?.id ? { taskId: result.task.id } : {}),
  };
}

export async function runMessageTaskTool(
  services: PluginServices,
  fromBotId: string,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const mode = args.mode === 'steer' || args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'interrupt';
  const result = await services.messageTask({
    taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
    text: typeof args.text === 'string' ? args.text.trim() : '',
    mode,
    fromBotId,
    fromConversationId: conversationId,
  });
  return { text: result.message, isError: !result.ok };
}

export async function runCancelTaskTool(
  services: PluginServices,
  fromBotId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const result = await services.cancelTask({
    taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
    reason: typeof args.reason === 'string' ? args.reason.trim() : '',
    fromBotId,
  });
  return { text: result.message, isError: !result.ok };
}

export async function runSpawnSubagentTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const mode = args.mode === 'steer' || args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'interrupt';
  const result = await services.spawnSubagent({
    conversationId,
    spec: typeof args.spec === 'string' ? args.spec.trim() : '',
    title: typeof args.title === 'string' ? args.title : undefined,
    done: typeof args.done === 'string' ? args.done : undefined,
    continueId: typeof args.continueId === 'string' ? args.continueId : undefined,
    mode,
    model: typeof args.model === 'string' ? args.model : undefined,
    thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
  });
  return { text: result.message, isError: !result.ok };
}

export async function runCancelSubagentTool(
  services: PluginServices,
  fromBotId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const result = await services.cancelSubagent({
    runId: typeof args.runId === 'string' ? args.runId.trim() : '',
    reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined,
    fromBotId,
  });
  return { text: result.message, isError: !result.ok };
}
