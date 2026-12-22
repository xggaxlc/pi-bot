import { createFollowUpPlugin } from '../../../plugins/followup.js';
import type { PluginServices } from '../../services.js';
import type { McpToolDef } from '../types.js';

/** 复用原生 `followup` 插件的工具定义（描述与 JSON Schema 单一来源，不改动 prompts/）。 */
export function buildFollowUpToolDefinitions(): McpToolDef[] {
  const plugin = createFollowUpPlugin({} as PluginServices);
  return (plugin.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description.trim(),
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }));
}
