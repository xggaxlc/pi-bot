import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { compile } from '@earendil-works/pi-schema';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { AppTodos } from '../../../domain/docs.js';
import { createTodoPlugin } from '../../../plugins/todo.js';
import type { PluginServices } from '../../services.js';
import { toBridgeToolResult } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

export const TODO_BRIDGE_TOOL_NAMES = new Set([
  'todo_write',
  'todo_update',
  'todo_read',
]);

export function isTodoBridgeTool(toolName: string): boolean {
  return TODO_BRIDGE_TOOL_NAMES.has(toolName);
}

/** 复用原生 `todo` 插件执行逻辑，直接读写 `AppTodos`（免审批，前端面板与 `updateTodos` 自动同步）。 */
export async function runTodoBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const plugin = createTodoPlugin();
  const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
  if (!tool) {
    return { text: `Error: 未知待办工具 ${toolName}`, isError: true };
  }

  const errors = compile(tool.parameters as never).errors(args);
  if (errors.length > 0) {
    const detail = errors.map((item) => `${item.path || '/'}: ${item.message}`).join('; ');
    return { text: `${toolName} 参数不合法：${detail}`, isError: true };
  }

  const conv = await services.conversationById(context.conversationId);
  if (!conv) {
    return { text: `Error: 会话不存在 ${context.conversationId}`, isError: true };
  }

  const cid = conversationIdOf(context.conversationId);
  const api = {
    conversationId: cid,
    commit: (fn: unknown, ctx: unknown) => conv.commit(fn as never, ctx as never),
    snapshot: async (_doc: unknown, id: unknown) => {
      if (typeof services.snapshotTodos === 'function') {
        return await services.snapshotTodos(String(id));
      }
      return await conv.commit(async (tx) => tx.doc(AppTodos, id as never), BACKGROUND_CONTEXT);
    },
  };

  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);
  return toBridgeToolResult(result.output, result.isError);
}
