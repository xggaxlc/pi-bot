import { renderPrompt } from '../../../prompts/render.js';
import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';

export function sendFileToolDefinition(): McpToolDef {
  return {
    name: 'send_file',
    description: renderPrompt('tools/send_file').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '相对工作目录或工作区内的路径；支持图片、视频、文档、源码、压缩包。禁止传私钥、脚本或可执行文件。',
        },
        caption: { type: 'string', description: '可选的说明文字，显示在文件上方，最多 500 字。' },
      },
      required: ['path'],
    },
  };
}

export function sendMessageToolDefinition(): McpToolDef {
  return {
    name: 'send_message',
    description: renderPrompt('tools/send_message').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '目标 Bot id。' },
        text: { type: 'string', description: '消息正文。' },
        mode: { type: 'string', description: 'steer 立刻改计划，followUp 等这一轮结束；默认 followUp。' },
      },
      required: ['to', 'text'],
    },
  };
}

export function reportToUserToolDefinition(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef {
  const coordinator = sessionKind === 'swarm_coordinator';
  return {
    name: 'report_to_user',
    description: coordinator
      ? "Swarm 协调者工作会话仅用于挂决定卡到用户主对话（kind: 'decision'，单选/多选/分步提问）；其它 kind 会被拒，不要报进度/结果/阻塞（改用 swarm_post）。text 最多 500 字。"
      : renderPrompt('tools/report_to_user').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '进展概要或决定卡问题概要，最多 500 字（长背景先发在普通回复里）。' },
        kind: {
          type: 'string',
          description: coordinator
            ? "仅允许 'decision'（挂决定卡到用户主对话）；其它值会被拒绝。"
            : 'progress（任务/分身默认）/ result / decision（主对话与协调者工作会话只用此项）/ blocked / plan_change。',
        },
        options: {
          type: 'array',
          description: 'decision 用的 2-4 个选项 { label, description?, recommended? }',
          items: { type: 'object' },
        },
        multiSelect: { type: 'boolean', description: '仅 kind 为 decision 时可用；是否允许用户多选。' },
        questions: {
          type: 'array',
          description: 'decision 一次提 1-4 个相关问题。',
          items: { type: 'object' },
        },
      },
      required: ['text'],
    },
  };
}
