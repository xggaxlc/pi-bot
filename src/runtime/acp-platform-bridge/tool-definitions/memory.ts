import { renderPrompt } from '../../../prompts/render.js';
import type { McpToolDef } from '../types.js';

export function buildMemoryToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'memory',
      description: renderPrompt('tools/memory').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'view 列条目；add 新增；replace 替换；remove 删除；history 看写入账本；undo 撤销一条。' },
          scope: { type: 'string', description: 'user 全部 Bot 共享，bot 只自己可见；默认 bot。' },
          content: { type: 'string', description: '要写进去的事实，一条一个，短而具体。' },
          oldText: { type: 'string', description: 'replace / remove 用来定位旧条目的片段，必须在条目里唯一。' },
          limit: { type: 'number', description: 'history 看最近几条账本，默认 30。' },
          eventId: { type: 'number', description: 'undo 要撤销的账本编号，来自 history 的 #号。' },
        },
        required: ['action'],
      },
    },
    {
      name: 'memory_files',
      description: renderPrompt('tools/memory_files').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'view 读；create 新建；str_replace 替换；insert 插入；delete 删除；rename 改名。' },
          scope: { type: 'string', description: 'user 或 bot，默认 bot。' },
          path: { type: 'string', description: '主题文件名，如 topics/pi-bot-web.md。' },
          oldText: { type: 'string', description: 'str_replace 要替换掉的原文。' },
          newText: { type: 'string', description: 'str_replace / insert 写入的新文本。' },
          insertLine: { type: 'string', description: 'insert：新内容插在这一行之后。' },
          newPath: { type: 'string', description: 'rename 的新文件名。' },
          fileText: { type: 'string', description: 'create 的正文。' },
        },
        required: ['command', 'path'],
      },
    },
    {
      name: 'memory_search',
      description: renderPrompt('tools/memory_search').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的内容，自然语言问题也行。' },
          scope: { type: 'string', description: 'all / conversations / memory，默认 all。' },
          limit: { type: 'string', description: '最多几条，默认 8。' },
          since: { type: 'string', description: '只看这之后更新的：ISO 日期或毫秒时间戳。' },
        },
        required: ['query'],
      },
    },
  ];
}
