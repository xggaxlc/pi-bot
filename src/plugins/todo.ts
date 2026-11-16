import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { AppTodos } from '../runtime/docs.js';
import type { TodoItem } from '../runtime/docs.js';
import { renderPrompt } from '../prompts/render.js';

interface WriteArgs {
  items?: { text?: string; status?: string }[];
}

function render(items: TodoItem[]): string {
  if (items.length === 0) return '(空)';
  const mark = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
  return items.map((item) => `${mark[item.status] ?? '[ ]'} ${item.text}`).join('\n');
}

/** 会话待办清单保留的最大条目数（与工具提示词共用同一常量）。 */
export const TODO_MAX_ITEMS = 30;

/**
 * Todo state lives in the conversation, so it survives a restart and is visible to the UI without
 * the model having to re-read a file.
 */
const todoWrite = defineTool({
  name: 'todo_write',
  description: renderPrompt('tools/todo_write', { todo: { maxItems: TODO_MAX_ITEMS } }),
  parameters: obj({
    items: arr(
      obj({
        text: str({ description: '待办内容。' }),
        status: opt(str({ description: 'pending / in_progress / completed，默认 pending。' })),
      }),
      { description: '整份清单，按顺序传。' },
    ),
  }),
  execute: async (rawArgs, api, ctx) => {
    const args = rawArgs as WriteArgs;
    const input = args.items ?? [];
    const items: TodoItem[] = input
      .filter((item) => (item.text ?? '').trim().length > 0)
      .slice(0, TODO_MAX_ITEMS)
      .map((item, index) => {
        const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending';
        return { id: `t${index + 1}`, text: String(item.text).trim(), status };
      });
    await api.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, api.conversationId);
      doc.items = items;
    }, ctx);
    return {
      output: [{ type: 'text' as const, text: `Todo list updated:\n${render(items)}` }],
      details: { count: items.length },
    };
  },
});

const todoRead = defineTool({
  name: 'todo_read',
  description: renderPrompt('tools/todo_read'),
  parameters: obj({}),
  execute: async (_args, api, ctx) => {
    const doc = await api.snapshot(AppTodos, api.conversationId, ctx);
    const items = (doc?.items ?? []) as TodoItem[];
    return { output: [{ type: 'text' as const, text: render(items) }], details: { count: items.length } };
  },
});

export function createTodoPlugin() {
  return defineExtension({ name: 'todo', tools: [todoWrite, todoRead] });
}
