import { isBrowserEvalEnabled } from '../../../domain/browser-capability.js';
import { createBrowserExtPlugin } from '../../../plugins/browser-ext.js';
import type { PluginServices } from '../../services.js';
import type { McpToolDef } from '../types.js';

/** 复用原生 `browser-ext` 插件的工具定义（描述与 JSON Schema 单一来源，不另抄一份）。 */
export function buildBrowserToolDefinitions(options?: { includeEval?: boolean }): McpToolDef[] {
  const plugin = createBrowserExtPlugin({} as PluginServices, {
    includeEval: options?.includeEval ?? isBrowserEvalEnabled(),
  });
  return (plugin.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description.trim(),
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }));
}
