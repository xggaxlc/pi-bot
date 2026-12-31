import { createTodoPlugin } from '../../../plugins/todo.js';
import type { McpToolDef } from '../types.js';

/** 复用原生 `todo` 插件的工具定义（描述与 JSON Schema 单一来源，不改动 prompts/）。 */
export function buildTodoToolDefinitions(): McpToolDef[] {
  const plugin = createTodoPlugin();
  return (plugin.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description.trim(),
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }));
}
