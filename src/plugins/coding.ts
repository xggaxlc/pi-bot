import { defineExtension } from '@earendil-works/pi-durable';
import { editTool, listDir, readTool, writeTool } from './coding/file-tools.js';
import { globTool } from './coding/glob-tool.js';
import { grepTool } from './coding/grep-tool.js';

export { editTool, readTool, writeTool } from './coding/file-tools.js';
export { globTool } from './coding/glob-tool.js';
export { grepTool } from './coding/grep-tool.js';

export function createCodingPlugin() {
  return defineExtension({
    name: 'coding',
    tools: [readTool, writeTool, editTool, listDir, grepTool, globTool],
  });
}

export const codingExtension = createCodingPlugin();
export const codingTools = { readTool, writeTool, editTool, listDir, grepTool, globTool };
