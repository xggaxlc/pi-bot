import { createRemoteFileTools } from '../../../plugins/remote-files.js';
import type { PluginServices } from '../../services.js';
import type { McpToolDef } from '../types.js';

/** 复用原生远程文件工具的 description 与参数 schema（保持单一来源）。 */
export function buildRemoteFileToolDefinitions(): McpToolDef[] {
  const tools = createRemoteFileTools({} as PluginServices);
  return [
    tools.remoteRead,
    tools.remoteEdit,
    tools.remoteWrite,
    tools.remoteGrep,
    tools.remoteGlob,
  ].map((tool) => ({
    name: tool.name,
    description: tool.description.trim(),
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }));
}
