import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import type { PluginServices } from '../../services.js';
import { projectSinglePluginTool } from '../plugin-adapter.js';
import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';

function botCommPlugin() {
  return createBotCommPlugin({} as PluginServices);
}

export function sendFileToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'send_file', {
    properties: {
      path: {
        type: 'string',
        description: '相对工作目录或工作区内的路径；支持图片、视频、文档、源码、压缩包。禁止传私钥、脚本或可执行文件。',
      },
    },
  });
}

export function sendMessageToolDefinition(): McpToolDef {
  return projectSinglePluginTool(botCommPlugin(), 'send_message', {
    properties: {
      // ACP 桥历来默认 followUp（与原生默认 steer 不同）。
      mode: {
        type: 'string',
        description: 'steer 立刻改计划，followUp 等这一轮结束；默认 followUp。',
      },
    },
  });
}

const REPORT_ACP_PROPERTY_OVERRIDES: Record<string, unknown> = {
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
};

export function reportToUserToolDefinition(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef {
  const coordinator = sessionKind === 'swarm_coordinator';
  return projectSinglePluginTool(botCommPlugin(), 'report_to_user', {
    ...(coordinator
      ? {
          description:
            "Swarm 协调者工作会话仅用于挂决定卡到用户主对话（kind: 'decision'，单选/多选/分步提问）；其它 kind 会被拒，不要报进度/结果/阻塞（改用 swarm_post）。text 最多 500 字。",
        }
      : {}),
    properties: {
      ...REPORT_ACP_PROPERTY_OVERRIDES,
      ...(coordinator
        ? {
            kind: {
              type: 'string',
              description: "仅允许 'decision'（挂决定卡到用户主对话）；其它值会被拒绝。",
            },
          }
        : {}),
    },
    omitProperties: ['level'],
  });
}
