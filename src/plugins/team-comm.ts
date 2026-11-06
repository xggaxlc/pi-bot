import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';

/**
 * The replacement for `delegate_task`: tasks are created immediately and report back through the
 * delegator's inbox. Nothing here blocks on another bot.
 */
export function createTeamCommPlugin(services: PluginServices) {
  const assignTask = defineTool({
    name: 'assign_task',
    description:
      'Create a task for another bot and start it in its own thread. Returns at once with the task id; the result comes back to this conversation as a follow-up. Requires being the team lead.',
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
        details: { taskId: result.task?.id ?? null },
      };
    },
  });

  const messageTask = defineTool({
    name: 'message_task',
    description:
      'Send a follow-up instruction to a running task. mode=steer interrupts the current tool round ("change of plan"), mode=followUp waits until the run ends, mode=interrupt aborts and restarts with the new text.',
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
    description: 'Abort a task immediately. The worker stops at its next checkpoint; nothing already written is undone.',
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

  const listTasks = defineTool({
    name: 'list_tasks',
    description: 'List tasks of this bot (or its team). Filter by status to see what is running, done or stuck.',
    parameters: obj({ status: opt(str()), scope: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { status?: string; scope?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const { bot, team } = await services.whoIs(conversationKey(api.conversationId));
      const tasks = services.listTasks({
        botId: args.scope === 'all' ? undefined : bot.id,
        teamId: args.scope === 'team' ? (team?.id ?? thread?.teamId ?? undefined) : undefined,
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
    description: 'Send a plain message to another bot\'s main thread (not a task). Use it to ask a peer a question.',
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

  const reportToUser = defineTool({
    name: 'report_to_user',
    description: 'Push a short progress note to the user without ending your turn. Use it for long work.',
    parameters: obj({ text: str(), level: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { text?: string; level?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      await services.reportToUser({
        fromBotId: thread.botId,
        conversationId: conversationKey(api.conversationId),
        text: (args.text ?? '').trim(),
      });
      return { output: [{ type: 'text' as const, text: '已推送给用户。' }] };
    },
  });

  const teamRoster = defineTool({
    name: 'list_team',
    description: 'List the bots you can talk to, with their ids and roles.',
    parameters: obj({}),
    execute: async (_args, api, _ctx) => {
      const { bot, team } = await services.whoIs(conversationKey(api.conversationId));
      const peers = team
        ? services.store.botsInTeam(team.id).filter((member) => member.id !== bot.id)
        : services.store.listBots().filter((member) => member.id !== bot.id);
      if (peers.length === 0) return { output: [{ type: 'text' as const, text: '(没有其他 Bot)' }] };
      const text = peers
        .map((peer) => `- ${peer.id}（${peer.name} · ${peer.title}）${team?.lead === peer.id ? ' [lead]' : ''}`)
        .join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  return defineExtension({
    name: 'team-comm',
    tools: [assignTask, messageTask, cancelTask, listTasks, getTask, sendMessage, reportToUser, teamRoster],
  });
}

/** Tools a member bot must not have: assigning and cancelling belongs to the lead. */
export const LEAD_ONLY_TOOLS = ['assign_task', 'cancel_task'];
