import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../prompts/render.js';
import { AppThread } from '../runtime/docs.js';
import { ROUTINE_COMPLETE_TOOL, ROUTINE_WORKER_EXTENSION } from '../runtime/routine-outcome.js';
import { isRoutineWorkerSession } from '../runtime/session-kind.js';

/**
 * 定时任务执行会话专用的扩展（D220）：只有一个工具 `routine_complete`，结构化地结束这一次执行。
 *
 * **不在 `PLUGIN_META` 里**：它不是 Bot 能开关的插件，也不进 DM / 工单 / 分身的请求体。注册表里装着它
 * （`createPluginRegistry`），只有 `threads.ts` 的 `agentChangeFor` 在 `sched:` 会话上把它加进扩展列表。
 * 工具自己再守一道：不在 `sched:` 会话里调用就拒绝（防止别处经 `executeTool` 调到它）。
 *
 * 平台读的是工具结果的 `details`（`notify` / `summary`），不是模型写的句子（`routine-outcome.ts`）。
 */
export { ROUTINE_WORKER_EXTENSION };

type ToolResult = {
  output: { type: 'text'; text: string }[];
  details?: Record<string, string | number | boolean | null>;
  isError?: boolean;
};

export function createRoutineWorkerPlugin() {
  const routineComplete = defineTool({
    name: ROUTINE_COMPLETE_TOOL,
    description: renderPrompt('tools/routine_complete'),
    parameters: obj({
      notify: bool({ description: 'true = 有需要用户知道或处理的问题，送到主对话由主对话处理；false = 没事，不找人。' }),
      summary: str({ description: '一两句结论，写进执行记录；notify 为 true 时也是送到主对话的正文。' }),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolResult> => {
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const inScheduledWorker = thread?.kind === 'task' && isRoutineWorkerSession(thread);
      if (!inScheduledWorker) {
        return {
          output: [{ type: 'text' as const, text: 'routine_complete 只能在定时任务的执行会话里用。' }],
          isError: true,
        };
      }
      const args = (rawArgs ?? {}) as { notify?: unknown; summary?: unknown };
      if (typeof args.notify !== 'boolean') {
        return { output: [{ type: 'text' as const, text: 'notify 必须是 true 或 false。' }], isError: true };
      }
      const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
      if (!summary) {
        return { output: [{ type: 'text' as const, text: 'summary 不能为空：写一两句结论。' }], isError: true };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: args.notify
              ? '已记录：这次会送到主对话，由主对话处理。本轮到此结束，不要再输出正文。'
              : '已记录：这次不找人，结论只进执行记录。本轮到此结束，不要再输出正文。',
          },
        ],
        details: { notify: args.notify, summary },
      };
    },
  });

  return defineExtension({ name: ROUTINE_WORKER_EXTENSION, tools: [routineComplete] });
}
