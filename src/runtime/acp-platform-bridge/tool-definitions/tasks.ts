import { renderPrompt } from '../../../prompts/render.js';
import type { McpToolDef } from '../types.js';

export function listTasksToolDefinition(): McpToolDef {
  return {
    name: 'list_tasks',
    description: renderPrompt('tools/list_tasks').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'queued / running / completed / failed / cancelled / timeout；省略列全部。' },
        botId: { type: 'string', description: '要查哪个 Bot 的任务 id；省略就是你自己。' },
      },
    },
  };
}

export function assignTaskToolDefinition(): McpToolDef {
  return {
    name: 'assign_task',
    description: renderPrompt('tools/assign_task').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
        title: { type: 'string', description: '一句话标题。' },
        spec: { type: 'string', description: '自包含的任务说明书：需求、验收标准、相关文件路径；对方看不到当前会话。' },
        priority: { type: 'string', description: 'low / normal / high，默认 normal。' },
      },
      required: ['to', 'title', 'spec'],
    },
  };
}

export function messageTaskToolDefinition(): McpToolDef {
  return {
    name: 'message_task',
    description: renderPrompt('tools/message_task').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id。' },
        text: { type: 'string', description: '要追加的话，可以借此改需求。' },
        mode: {
          type: 'string',
          description:
            '默认 interrupt：任务未开跑时撤回派单，在跑时打断当前轮并立即处理；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
        },
      },
      required: ['taskId', 'text'],
    },
  };
}

export function cancelTaskToolDefinition(): McpToolDef {
  return {
    name: 'cancel_task',
    description: renderPrompt('tools/cancel_task').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id。' },
        reason: { type: 'string', description: '可选，撤销的原因。' },
      },
      required: ['taskId'],
    },
  };
}

export function spawnSubagentToolDefinition(): McpToolDef {
  return {
    name: 'spawn_subagent',
    description: renderPrompt('tools/spawn_subagent').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'string', description: '自包含的任务说明或追加要求：目标、现状、相关文件；分身看不到当前会话。' },
        title: { type: 'string', description: '一句话标题，显示在工作卡上。' },
        done: { type: 'string', description: '做完的判据，写给分身看。' },
        continueId: {
          type: 'string',
          description: '向运行中分身插话（默认打断当前轮立即处理，可配 mode 选 steer/followUp），或把已结束（完成/失败/超时/取消）的分身在原分身会话里重新拉起接着做下一轮；填该分身最新一轮的 runId（sa…），优先续用而非重开。',
        },
        mode: {
          type: 'string',
          description: '仅运行中插话生效：interrupt 打断当前轮并立即处理（默认）；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
        },
        model: {
          type: 'string',
          description: '可选：为分身指定当前外部 ACP 智能体支持的模型 id 或名称（不可跨智能体或原生模型）；省略则继承当前 Bot（续用时继承上一轮）。',
        },
        thinkingLevel: {
          type: 'string',
          description: '可选：为分身指定思考等级（off / minimal / low / medium / high / xhigh / max，按目标模型支持的档位对齐）；省略则继承当前 Bot（续用时继承上一轮）。',
        },
      },
      required: ['spec'],
    },
  };
}

export function cancelSubagentToolDefinition(): McpToolDef {
  return {
    name: 'cancel_subagent',
    description: renderPrompt('tools/cancel_subagent').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '分身 id，spawn_subagent 返回的 sa… 那一串。' },
        reason: { type: 'string', description: '可选，停掉的原因。' },
      },
      required: ['runId'],
    },
  };
}
