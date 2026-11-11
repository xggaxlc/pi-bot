import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord';
import type { Submission } from '@earendil-works/pi-durable';
import { arr, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import type { BoardTask, TaskStatus } from '../domain/types.js';
import { readRemoteOutboundSource } from '../outbound-files.js';
import type { OutboundSourceBytes } from '../outbound-files.js';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import type { PluginServices } from '../runtime/services.js';
import { stopAllMessage } from '../runtime/work.js';
import { renderPrompt } from '../prompts/render.js';

function terminalPhrase(status: TaskStatus): string {
  if (status === 'cancelled') return '已取消';
  if (status === 'failed') return '已失败';
  if (status === 'timeout') return '已超时';
  if (status === 'completed') return '已完成';
  return '已结束';
}

/**
 * The replacement for `delegate_task`: tasks are created immediately and report back through the
 * delegator's inbox. Nothing here blocks on another bot.
 */
export function createBotCommPlugin(services: PluginServices) {
  const assignTask = defineTool({
    name: 'assign_task',
    description: renderPrompt('tools/assign_task'),
    parameters: obj({
      to: str(),
      title: str(),
      spec: str(),
      priority: opt(str()),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; title?: string; spec?: string; priority?: string };
      const result = await services.assignTask({
        fromConversationId: conversationKey(api.conversationId),
        toBotId: (args.to ?? '').trim(),
        title: (args.title ?? '').trim(),
        spec: (args.spec ?? '').trim(),
        priority: args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal',
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        // Structured fields for the UI: without `to`/`title` the hand-off banner has to wait for the board row
        // to arrive and falls back to a neutral label until then (D44).
        details: {
          taskId: result.task?.id ?? null,
          to: result.task?.toBotId ?? null,
          title: result.task?.title ?? null,
        },
      };
    },
  });

  const messageTask = defineTool({
    name: 'message_task',
    deferred: true,
    description: renderPrompt('tools/message_task'),
    parameters: obj({ taskId: str(), text: str(), mode: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; text?: string; mode?: string };
      const mode = args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'steer';
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.messageTask({
        taskId: (args.taskId ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode,
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const cancelTask = defineTool({
    name: 'cancel_task',
    deferred: true,
    // 说清它到底做了什么：撤得掉的是「排队中的派发」，撤不掉的是已经开跑的那一轮（实测过：以前界面说
    // 已取消，执行方照样跑完并产出结果）。
    description: renderPrompt('tools/cancel_task'),
    parameters: obj({ taskId: str(), reason: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; reason?: string };
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.cancelTask({
        taskId: (args.taskId ?? '').trim(),
        reason: (args.reason ?? '').trim(),
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const stopAllWork = defineTool({
    name: 'stop_all_work',
    description:
      'Stop **all** work this bot started: every work order it dispatched (their downstream work orders and subagents included) and its own private subagents. The current round of this conversation is stopped too. Scheduled runs keep going — this does not pause routines, and work orders other bots sent to this bot are not touched. Not undoable; the same thing the user\'s 「全部停止」 button runs. Only from the bot\'s own main conversation, and only when the user asked to stop everything.',
    parameters: obj({ reason: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { reason?: string };
      const conversationId = conversationKey(api.conversationId);
      const { bot } = await services.whoIs(conversationId);
      // 工单会话、分身会话、`sched:` 定时会话里没有「这个 Bot 的全部工作」这个概念：那里停一项用 cancel_task /
      // cancel_subagent。不执行，也不偷偷降级成停一项。
      if (!(await services.isBotDm(bot.id, conversationId))) {
        return {
          output: [
            {
              type: 'text' as const,
              text: '全部停止只能从主会话调用。要停当前工单用 cancel_task，要停一个分身用 cancel_subagent。',
            },
          ],
          isError: true,
        };
      }
      const result = await services.stopAllWork({
        botId: bot.id,
        conversationId,
        reason: (args.reason ?? '').trim() || undefined,
        // 调用者就是这一轮自己的工具（G-60）：平台不能在这里 `await conversation.abort()`——它等的是「本会话 idle」，
        // 而正在跑这个工具的 tool task 就是它要等的那批 work 之一，自己等自己（实测 4 分钟不返回）。
        fromOwnRun: true,
      });
      const text =
        stopAllMessage({
          tasks: result.stopped.tasks.length,
          subagents: result.stopped.subagents.length,
          // 平台在动手前读的那一位，不是「一项都没停所以肯定停了这一轮」的反推（G-25）。
          turn: result.turn,
          truncated: result.truncated,
        }) || '没有在跑的工作。';
      return {
        output: [{ type: 'text' as const, text }],
        details: JSON.parse(JSON.stringify(result)) as JsonValue,
        // 这一轮就停在这个边界上：工具结果交付给模型之后**不再要第二次请求**。没有它，模型会自己接一句收尾，
        // 「已经停掉了，但你还在等这一轮」——G-60 的另一半（这一轮必须真的结束）。
        control: { terminate: true },
      };
    },
  });

  const spawnSubagent = defineTool({
    name: 'spawn_subagent',
    description: renderPrompt('tools/spawn_subagent'),
    parameters: obj({ spec: str(), title: opt(str()), done: opt(str()), continueId: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { spec?: string; title?: string; done?: string; continueId?: string };
      const result = await services.spawnSubagent({
        conversationId: conversationKey(api.conversationId),
        spec: (args.spec ?? '').trim(),
        title: args.title,
        done: args.done,
        continueId: args.continueId,
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        details: { runId: result.runId ?? null },
      };
    },
  });

  const cancelSubagent = defineTool({
    name: 'cancel_subagent',
    deferred: true,
    description: renderPrompt('tools/cancel_subagent'),
    parameters: obj({ runId: str(), reason: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { runId?: string; reason?: string };
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.cancelSubagent({
        runId: (args.runId ?? '').trim(),
        reason: (args.reason ?? '').trim() || undefined,
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const listTasks = defineTool({
    name: 'list_tasks',
    description: renderPrompt('tools/list_tasks'),
    parameters: obj({ status: opt(str()), scope: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { status?: string; scope?: string };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const tasks = services.listTasks({
        botId: args.scope === 'all' ? undefined : bot.id,
        status: (args.status as never) ?? undefined,
      });
      if (tasks.length === 0) return { output: [{ type: 'text' as const, text: '(没有任务)' }] };
      const text = tasks
        .slice(0, 30)
        .map(
          (task) =>
            `#${task.id} [${task.status}] ${task.title}\n  ${task.fromBotId} → ${task.toBotId} · ${new Date(task.createdAt).toLocaleString()}${
              task.progress ? `\n  进度: ${task.progress}` : ''
            }${task.error ? `\n  错误: ${task.error}` : ''}`,
        )
        .join('\n');
      return { output: [{ type: 'text' as const, text }], details: { count: tasks.length } };
    },
  });

  const getTask = defineTool({
    name: 'get_task',
    description: renderPrompt('tools/get_task'),
    parameters: obj({ taskId: str() }),
    execute: async (rawArgs) => {
      const args = rawArgs as { taskId?: string };
      const task = services.getTask((args.taskId ?? '').trim());
      if (!task) return { output: [{ type: 'text' as const, text: `没有任务 ${args.taskId}` }], isError: true };
      const text = [
        `#${task.id} ${task.title} [${task.status}]`,
        `发起: ${task.fromBotId} → 执行: ${task.toBotId}`,
        `优先级: ${task.priority} · 深度: ${task.depth}`,
        task.progress ? `进度: ${task.progress}` : '',
        task.result ? `结果:\n${task.result}` : '',
        task.error ? `错误: ${task.error}` : '',
        `创建: ${new Date(task.createdAt).toLocaleString()}`,
      ]
        .filter(Boolean)
        .join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const sendMessage = defineTool({
    name: 'send_message',
    description: renderPrompt('tools/send_message'),
    parameters: obj({ to: str(), text: str(), mode: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; text?: string; mode?: string };
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.sendBotMessage({
        fromBotId: thread.bot.id,
        toBotId: (args.to ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode: args.mode === 'followUp' ? 'followUp' : 'steer',
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const sendFile = defineTool({
    name: 'send_file',
    description: renderPrompt('tools/send_file'),
    parameters: obj({ path: str(), caption: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { path?: string; caption?: string };
      // The tool writes into the conversation it is running in — never into the user dm on behalf of a worker
      // thread, and never into another bot's thread (D53: a task's worker conversation is where its work happens).
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) {
        return { output: [{ type: 'text' as const, text: '无法确定当前 Bot，投递失败。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const rawPath = (args.path ?? '').trim();
      // R-f：会话绑在远程机器上时，字节从那台机器的执行环境读（路径也按它的 cwd 判）。读不到就报错；
      // **不**回头读本机同一路径 —— 那样会“投递成功”，而用户收到的是另一台机器上的同名文件，事后看不出来。
      const envId = resolveConversationEnvId(thread.env, services.store.getBot(thread.botId)?.defaultEnv);
      let source: OutboundSourceBytes | undefined;
      if (!isLocalEnvId(envId)) {
        if (!api.env) {
          return {
            output: [
              {
                type: 'text' as const,
                text: `会话绑定在远程机器 "${envId}" 上，但没有可用的执行环境，投递失败（没有读取本机文件）。`,
              },
            ],
            isError: true,
          };
        }
        try {
          source = await readRemoteOutboundSource({ env: api.env, root: api.env.cwd, rawPath, context: ctx });
        } catch (error) {
          return { output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
      }
      const result = await services.sendFile({
        botId: thread.botId,
        conversationId,
        rawPath,
        caption: args.caption,
        source,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const reportToUser = defineTool({
    name: 'report_to_user',
    description: renderPrompt('tools/report_to_user'),
    parameters: obj({
      text: str(),
      kind: opt(str()),
      options: opt(arr(unknown())),
      level: opt(str()),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as {
        text?: string;
        kind?: string;
        options?: Array<{ id?: string; label: string; recommended?: boolean }>;
        level?: string;
      };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const result = await services.reportToUser({
        fromBotId: thread?.botId ?? '',
        conversationId: conversationKey(api.conversationId),
        text: args.text ?? '',
        kind: (args.kind ?? 'progress') as never,
        options: Array.isArray(args.options) ? args.options : undefined,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const roster = defineTool({
    name: 'list_bots',
    description: renderPrompt('tools/list_bots'),
    parameters: obj({}),
    execute: async (_args, api, _ctx) => {
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      // 名单是全部 Bot：平级协作，任何 Bot 都能给任何 Bot 派活或发消息。
      const peers = services.store.listBots().filter((member) => member.id !== bot.id);
      if (peers.length === 0) return { output: [{ type: 'text' as const, text: '(没有其他 Bot)' }] };
      const text = peers.map((peer) => `- ${peer.id}（${peer.name}）`).join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  return defineExtension({
    name: 'bot-comm',
    tools: [
      assignTask,
      messageTask,
      cancelTask,
      stopAllWork,
      spawnSubagent,
      cancelSubagent,
      listTasks,
      getTask,
      sendMessage,
      sendFile,
      reportToUser,
      roster,
    ],
  });
}
