import type { Message, TextContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { GenerationTask, defineExtension, defineTool, hook } from '@earendil-works/pi-durable';
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { AppTodos } from '../runtime/docs.js';
import { renderPrompt } from '../prompts/render.js';
import {
  TODO_MAX_ITEMS,
  applyTodoUpdate,
  formatTodoReminder,
  normalizeTodoItems,
  renderTodoChecklist,
  replaceTodoItems,
  type TodoUpdateAction,
} from '../runtime/todos.js';

interface WriteArgs {
  items?: { text?: string; status?: string }[];
}

const TOOL_UPDATE_ACTIONS = ['start', 'complete', 'pending', 'add', 'remove', 'clear_completed', 'clear'] as const;
type ToolUpdateAction = (typeof TOOL_UPDATE_ACTIONS)[number];

interface UpdateArgs {
  action: ToolUpdateAction;
  id?: string;
  text?: string;
}

export { TODO_MAX_ITEMS };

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
    const items = replaceTodoItems(args.items);
    await api.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, api.conversationId);
      const prev = Array.isArray(doc.items) ? doc.items : [];
      const unchanged =
        prev.length === items.length &&
        prev.every(
          (entry, index) =>
            entry?.id === items[index]!.id &&
            entry?.text === items[index]!.text &&
            entry?.status === items[index]!.status,
        );
      if (!unchanged) {
        doc.items = items;
      }
    }, ctx);
    return {
      output: [{ type: 'text' as const, text: `Todo list updated:\n${renderTodoChecklist(items)}` }],
      details: { count: items.length },
    };
  },
});

const todoUpdate = defineTool({
  name: 'todo_update',
  description: renderPrompt('tools/todo_update'),
  parameters: obj({
    action: oneOf(TOOL_UPDATE_ACTIONS, {
      description:
        '操作类型：start（设为进行中，其余进行中自动退回待办）/ complete（标为已完成）/ pending（退回待办）/ add（追加一条）/ remove（删除一条）/ clear_completed（删掉已完成）/ clear（清空整份）。',
    }),
    id: opt(str({ description: '目标条目编号（如 t1），用于 start/complete/pending/remove。' })),
    text: opt(str({ description: 'add 时必填条目内容；start/complete/pending/remove 未传 id 时可按文本匹配。' })),
  }),
  execute: async (rawArgs, api, ctx) => {
    const args = rawArgs as UpdateArgs;
    const result = await api.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, api.conversationId);
      const current = normalizeTodoItems(doc.items);
      const res = applyTodoUpdate(current, {
        action: args.action as TodoUpdateAction,
        id: args.id,
        text: args.text,
      });
      if (res.ok === false) return res;
      if (res.changed) {
        doc.items = res.items;
      }
      return res;
    }, ctx);

    if (result.ok === false) {
      return {
        output: [{ type: 'text' as const, text: result.error }],
        isError: true,
        details: { count: 0 },
      };
    }

    return {
      output: [{ type: 'text' as const, text: `Todo list updated:\n${renderTodoChecklist(result.items, { includeIds: true })}` }],
      details: { count: result.items.length },
    };
  },
});

const todoRead = defineTool({
  name: 'todo_read',
  deferred: true,
  description: renderPrompt('tools/todo_read'),
  parameters: obj({}),
  execute: async (_args, api, ctx) => {
    const doc = await api.snapshot(AppTodos, api.conversationId, ctx);
    const items = normalizeTodoItems(doc?.items);
    return { output: [{ type: 'text' as const, text: renderTodoChecklist(items) }], details: { count: items.length } };
  },
});

function appendReminderToMessage(message: Message, reminder: string): Message {
  if (message.role === 'user') {
    if (typeof message.content === 'string') {
      const prefix = message.content.length > 0 ? `${message.content}\n\n` : '';
      return { ...message, content: `${prefix}${reminder}` } satisfies UserMessage;
    }
    const nextContent: UserMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies UserMessage;
  }
  if (message.role === 'toolResult') {
    const nextContent: ToolResultMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies ToolResultMessage;
  }
  return message;
}

/**
 * 每次向模型发请求前把非空待办列表临时附加在末尾 `user`/`toolResult` 消息上（不写库、不动前置消息与 system）：
 * 既保住 KV 前缀缓存，又能在长对话工具链和上下文压缩后持续提醒模型更新或清理待办。
 */
export const todoReminderHook = hook(GenerationTask, {
  beforeRequest: async ({ messages }, api, context) => {
    const doc = await api.snapshot(AppTodos, api.conversationId, context);
    const items = normalizeTodoItems(doc?.items);
    if (items.length === 0) return undefined;
    const reminder = formatTodoReminder(items);
    if (!reminder) return undefined;

    let targetIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const role = messages[i]?.role;
      if (role === 'user' || role === 'toolResult') {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex < 0) return undefined;

    const next = messages.slice();
    next[targetIndex] = appendReminderToMessage(next[targetIndex]!, reminder);
    return { messages: next };
  },
});

export function createTodoPlugin() {
  return defineExtension({
    name: 'todo',
    tools: [todoWrite, todoUpdate, todoRead],
    hooks: [todoReminderHook],
  });
}
