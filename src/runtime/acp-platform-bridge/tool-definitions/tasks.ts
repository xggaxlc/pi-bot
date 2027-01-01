import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import type { PluginServices } from '../../services.js';
import { projectSinglePluginTool } from '../plugin-adapter.js';
import type { McpToolDef } from '../types.js';

function botCommPlugin() {
  return createBotCommPlugin({} as PluginServices);
}

export function listTasksToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'list_tasks', {
    properties: {
      botId: { type: 'string', description: '要查哪个 Bot 的任务 id；省略就是你自己。' },
    },
  });
}

export function assignTaskToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'assign_task', {
    properties: {
      // ACP 桥没有 tool_search，引导改用 list_bots。
      to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
      spec: { type: 'string', description: '自包含的任务说明书：需求、验收标准、相关文件路径；对方看不到当前会话。' },
    },
  });
}

export function messageTaskToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'message_task');
}

export function cancelTaskToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'cancel_task');
}

export function spawnSubagentToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'spawn_subagent', {
    properties: {
      // ACP 外部智能体仅支持当前智能体自己的模型与思考等级对齐，不可跨智能体或原生模型。
      model: {
        type: 'string',
        description:
          '可选：为分身指定当前外部 ACP 智能体支持的模型 id 或名称（不可跨智能体或原生模型）；省略则继承当前 Bot（续用时继承上一轮）。',
      },
      thinkingLevel: {
        type: 'string',
        description:
          '可选：为分身指定思考等级（off / minimal / low / medium / high / xhigh / max，按目标模型支持的档位对齐）；省略则继承当前 Bot（续用时继承上一轮）。',
      },
    },
  });
}

export function cancelSubagentToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'cancel_subagent');
}
