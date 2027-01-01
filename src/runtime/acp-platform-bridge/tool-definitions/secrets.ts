import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import type { PluginServices } from '../../services.js';
import { projectSinglePluginTool } from '../plugin-adapter.js';
import type { McpToolDef } from '../types.js';

export function buildSecretsToolDefinitions(): McpToolDef[] {
  const botComm = createBotCommPlugin({} as PluginServices);
  const requestSecret = projectSinglePluginTool(botComm, 'request_secret');
  const listSecrets = projectSinglePluginTool(botComm, 'list_secrets');

  return [
    {
      ...requestSecret,
      description: [
        requestSecret.description,
        'ACP 会话补充：用户通过卡片提交后，凭据会保存在当前 Bot 的隔离凭据库中，外部 CLI 进程不会直接收到明文；请通过平台 MCP 工具 `secret_bash` 以 `$KEY_NAME` 引用使用。',
      ].join('\n'),
      inputSchema: {
        ...requestSecret.inputSchema,
        properties: {
          ...(requestSecret.inputSchema.properties as Record<string, unknown>),
          name: {
            type: 'string',
            description:
              '注入本 Bot 隔离凭据库的环境变量名（大写字母开头，仅含大写字母/数字/下划线，长度 2–64，如 GITHUB_TOKEN）；在 `secret_bash` 中通过 `$KEY_NAME` 引用。',
          },
          reason: {
            type: 'string',
            description: '向用户说清为什么需要该凭据、用途及必要影响（≤ 500 字，直接在卡片内展示）。',
          },
        },
      },
    },
    {
      ...listSecrets,
      description: [
        listSecrets.description,
        'ACP 会话补充：这里列出的凭据可在平台 MCP 工具 `secret_bash` 中通过 `$KEY_NAME` 引用。',
      ].join('\n'),
    },
    {
      name: 'secret_bash',
      description: [
        '在 pi-bot 宿主机本 Bot 工作区中执行 bash 命令，自动把当前 Bot 隔离凭据库中的全部凭据注入为环境变量（直接用 `$KEY_NAME` 引用）。',
        '所有输出（stdout/stderr/错误信息）均在宿主机实时脱敏，明文绝不暴露给外部智能体或模型；同时兼容本机 ACP 与远端通道（如 cc-remote）。',
        '注意：需要用到平台凭据库密钥的命令请使用本工具，不要在普通 bash 中索要或打印明文密钥。',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: '要在 pi-bot 宿主机本 Bot 工作区执行的 bash 命令（可直接用 `$KEY_NAME` 引用隔离凭据库环境变量）。',
          },
          timeout: {
            type: 'number',
            description: '可选超时秒数，默认 120 秒，上限 600 秒。',
          },
        },
        required: ['command'],
      },
    },
  ];
}
