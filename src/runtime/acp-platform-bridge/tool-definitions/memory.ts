import { renderPrompt } from '../../../prompts/render.js';
import {
  memoryFilesToolParameters,
  memorySearchToolParameters,
  memoryToolParameters,
} from '../../tool-params/memory.js';
import { toMcpInputSchema } from '../../tool-params/projection.js';
import type { McpToolDef } from '../types.js';

/** 参数 schema 来自共享 pi-schema 定义（与原生 `memory` 插件同一来源），见 `runtime/tool-params/memory.ts`。 */
export function buildMemoryToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'memory',
      description: renderPrompt('tools/memory').trim(),
      inputSchema: toMcpInputSchema(memoryToolParameters()),
    },
    {
      name: 'memory_files',
      description: renderPrompt('tools/memory_files').trim(),
      inputSchema: toMcpInputSchema(memoryFilesToolParameters()),
    },
    {
      name: 'memory_search',
      description: renderPrompt('tools/memory_search').trim(),
      inputSchema: toMcpInputSchema(memorySearchToolParameters()),
    },
  ];
}
