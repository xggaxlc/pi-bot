import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord';
import type { Submission } from '@earendil-works/pi-durable';
import { arr, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import type { BoardTask, TaskStatus } from '../domain/types.js';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { stopAllMessage } from '../runtime/work.js';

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
    description:
      'Create a task for another bot and start it in its own thread. Returns at once with the task id; the result comes back to this conversation as a follow-up.',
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
    description:
      'Send a follow-up into a running work order\'s own session. mode=steer changes the plan at the next tool boundary, mode=followUp waits until the current turn ends, mode=interrupt withdraws a still-queued hand-off. The session is the executing bot\'s working context for this order.',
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
    // 说清它到底做了什么：撤得掉的是「排队中的派发」，撤不掉的是已经开跑的那一轮（实测过：以前界面说
    // 已取消，执行方照样跑完并产出结果）。
    description:
      'Cancel a work order. A hand-off that is still queued is withdrawn. A session that already started is aborted, so it stops producing output. Nothing already written is undone.',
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
      });
      const text =
        stopAllMessage({
          tasks: result.stopped.tasks.length,
          subagents: result.stopped.subagents.length,
          turn: result.stopped.tasks.length === 0 && result.stopped.subagents.length === 0,
          truncated: result.truncated,
        }) || '没有在跑的工作。';
      return {
        output: [{ type: 'text' as const, text }],
        details: JSON.parse(JSON.stringify(result)) as JsonValue,
      };
    },
  });

  const spawnSubagent = defineTool({
    name: 'spawn_subagent',
    description:
      'Open a private subagent of your own and return at once. It runs in its own session and posts the result back into this conversation when the turn ends. Other bots cannot see it or talk to it.\n\n' +
      'Use it when finishing here would block this conversation (reading and writing a lot of code, running builds or tests, or two reviews that can run in parallel). spec must be self-contained — the goal, what is already done, what is left, and the relevant files: the subagent cannot see this conversation.\n\n' +
      'After calling it, say one line to the user ("已转到后台，完成后会回来") and stop: do not keep working, and do not call more tools.\n\n' +
      'Refused inside a subagent session and inside a scheduled-task worker. There, finish in this turn, or assign_task the work to another bot.\n\n' +
      'continueId, when set, must be a runId this conversation already opened. A finished run starts another round in the same session and returns a new runId. A run that has not finished is steered instead (no new runId); if it is busy the platform queues the text and the reply says so. Stop after either call, the same way as a fresh spawn. Refused for a run opened elsewhere, a deleted session, or a work-order id — use message_task for a work order.',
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
    description:
      'Stop one of your own private subagents. runId is the id spawn_subagent returned (it starts with sa). This does not cancel a work order — use cancel_task for that.',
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
    description: 'List tasks of this bot, or of every bot. Filter by status to see what is running, done or stuck.',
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
    description: 'Read one task: status, progress, result, error.',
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
    description: 'Send a one-way note into another bot\'s main thread. Both windows keep a copy. The reply is not sent back automatically — use assign_task when you need a delivery.',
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
    description:
      'Deliver **one** file from your workspace into the conversation you are running in (the user dm, or a task / scheduled-run worker conversation) so the user can actually see it. ' +
      'Images are shown inline with a lightbox; every other allowed type becomes a download card. The file is copied to the bot’s uploads directory and a display-only entry is written — the bytes do **not** go into the model context, and you do not get the file’s content back.\n\n' +
      'path: relative to your working directory, or an absolute path inside it. Symlinks, directories, empty files, secrets (.env/.pem/.key/…), executables and scripts are refused, and the content has to match the extension. ' +
      'Limits: images 15MB, text 8MB, pdf/zip 30MB; at most 8 files and 40MB per round.\n\n' +
      'caption: optional short line shown above the file (max 500 chars).\n\n' +
      'Only say “上图 / 附件 / 截图见上” after this tool returned success — a delivery that failed wrote nothing and the user would be looking at an empty chat.',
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
      const result = await services.sendFile({
        botId: thread.botId,
        conversationId,
        rawPath: (args.path ?? '').trim(),
        caption: args.caption,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const reportToUser = defineTool({
    name: 'report_to_user',
    description:
      '向用户报一条短进展，不结束当前回合。kind 省略时是 progress，只能是 progress、result、decision、blocked、plan_change。' +
      '在主会话里写到这条聊天；在工单或分身会话里写到上一级会话的工作卡，不直接写到用户的聊天。' +
      'decision 要带 2 到 4 个 options（label，最多一个 recommended）。定时运行里不要用 decision。' +
      'level 已废弃，传了也会被忽略。',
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
    description: 'List the bots you can talk to, with their ids and roles.',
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
