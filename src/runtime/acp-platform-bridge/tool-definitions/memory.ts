import { createMemoryPlugin } from '../../../plugins/memory.js';
import type { PluginServices } from '../../services.js';
import { projectPluginTools } from '../plugin-adapter.js';
import type { McpToolDef } from '../types.js';

/** 复用原生 `memory` 插件的 3 个常驻工具定义（不含延迟的 `session_read`）。 */
export function buildMemoryToolDefinitions(): McpToolDef[] {
  return projectPluginTools(createMemoryPlugin({} as PluginServices), {
    names: ['memory', 'memory_files', 'memory_search'],
  });
}
