import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { conversationKey } from '../domain/conversation-id.js';
import { AppThread } from '../domain/docs.js';
import { FEISHU_SEND_EXTENSION, FEISHU_SEND_TOOL } from '../domain/feishu-send.js';
import { renderPrompt } from '../prompts/render.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import type { PluginServices } from '../runtime/services.js';
import { isRoutineWorkerSession } from '../runtime/session-kind.js';

const failed = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

/** Attached by `extensionsForThread` to the main conversation and routines of a bot with an active group binding. */
export function createFeishuSendPlugin(services: PluginServices) {
  const feishuSend = defineTool({
    name: FEISHU_SEND_TOOL,
    description: renderPrompt('tools/feishu_send'),
    parameters: obj({
      text: opt(str({ description: '消息正文，支持加粗、列表、引用、代码块和链接，不支持表格。text 和 image 至少填一项。' })),
      image: opt(str({ description: '一张图片的路径，相对工作目录；最大 10 MB，路径限制与 send_file 相同。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { text?: string; image?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId || !services.feishuSend) return failed('无法确定当前 Bot，这次没有发送。');
      const envId = resolveConversationEnvId(thread.env, services.store.getBot(thread.botId)?.defaultEnv);
      const isRemote = args.image !== undefined && !isLocalEnvId(envId);
      if (isRemote && !api.env) return failed(`会话绑定在远程机器 "${envId}" 上，但没有可用的执行环境，这次没有发送。`);
      // `api.callId` comes from the model and is not unique across turns or conversations (some models number calls
      // per turn, e.g. `functions.feishu_send:0`). The conversation and this call's durable tool task are: a rerun of
      // the same call keeps its task id, while the next turn gets a new one.
      const requestId = `native:${conversationKey(api.conversationId)}:${String(api.taskId)}`;
      const result = await services.feishuSend({
        botId: thread.botId,
        conversationId: conversationKey(api.conversationId),
        session: thread.kind === 'dm' ? 'dm' : isRoutineWorkerSession(thread) ? 'routine' : 'other',
        requestId,
        text: args.text,
        image: args.image,
        ...(isRemote ? { remote: { env: api.env!, root: api.env!.cwd, context: ctx } } : {}),
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });
  return defineExtension({ name: FEISHU_SEND_EXTENSION, tools: [feishuSend] });
}
