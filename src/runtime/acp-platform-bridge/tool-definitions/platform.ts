import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import { createRemoteToolsPlugin } from '../../../plugins/remote-tools.js';
import type { PluginServices } from '../../services.js';
import { projectSinglePluginTool } from '../plugin-adapter.js';
import type { McpToolDef } from '../types.js';

export function buildPlatformToolDefinitions(): McpToolDef[] {
  const services = {} as PluginServices;
  const remoteTools = createRemoteToolsPlugin(services);
  const botComm = createBotCommPlugin(services);
  const nativeRemoteBash = (remoteTools.tools ?? []).find((t) => t.name === 'remote_bash')!;

  return [
    projectSinglePluginTool(remoteTools, 'env_list'),
    projectSinglePluginTool(remoteTools, 'remote_bash', {
      // ACP 桥没有原生 background/waitSec/daemon 参数，改由桥接层分窗托管 jobId/action。
      description: [
        nativeRemoteBash.description.replace(/[^。]*?(?:background|waitSec|daemon)[^。]*。?/g, '').trim(),
        '为避开外部会话 3 分钟单次 MCP 超时，桥接层单次最多同步等待 120 秒；若审批或命令执行未完成，会自动转后台托管并返回 jobId。',
        '传 jobId 并配合 action="wait"（继续等待）、"status"（查看最新输出尾部）或 "cancel"（取消并终止远端进程组）。',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          machine: {
            type: 'string',
            description: '新建执行时必填：远程机器的 ID 或名称（如 dev-vps、dev-box），放在参数最前。',
          },
          command: {
            type: 'string',
            description: '新建执行时必填：要在远程机器上执行的 bash 命令。',
          },
          timeout: {
            type: 'number',
            description: '可选总超时秒数，默认 600 秒（不限制分窗接力，仅控制远端命令自身总上限）。',
          },
          jobId: {
            type: 'string',
            description: '可选：对已转后台托管的远程任务续等、查状态或取消；传入后无需重复填 machine / command。',
          },
          action: {
            type: 'string',
            enum: ['wait', 'status', 'cancel'],
            description: '配合 jobId 使用：wait（默认，继续等一个窗口或至完成）、status（立即看状态与最新输出）、cancel（终止任务）。',
          },
        },
      },
    }),
    projectSinglePluginTool(botComm, 'list_bots'),
  ];
}
