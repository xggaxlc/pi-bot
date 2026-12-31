import { createBackgroundJobsPlugin } from '../../../plugins/background-jobs.js';
import type { PluginServices } from '../../services.js';
import type { McpToolDef } from '../types.js';

export const ACP_BG_JOB_MAX_WAIT_SEC = 45;

/** 桥接层后台命令工具定义：新增 `bg_job_start`，其余 3 个直接复用原生 `background-jobs` 插件定义。 */
export function buildBackgroundJobToolDefinitions(): McpToolDef[] {
  const plugin = createBackgroundJobsPlugin({} as PluginServices);
  const existing = (plugin.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description.trim(),
    inputSchema: tool.parameters as unknown as Record<string, unknown>,
  }));

  const startDef: McpToolDef = {
    name: 'bg_job_start',
    description: [
      '在本机启动受平台托管的后台命令（支持长命令、日志落盘与主对话完成唤醒）。远程机器请继续使用 remote_bash。',
      `为避免触发外部会话约 60 秒的 MCP 调用超时，桥接层 waitSec 同步等待封顶 ${ACP_BG_JOB_MAX_WAIT_SEC} 秒；超时仍在运行时会自动转后台返回 jobId，不会报错。`,
      '未传 waitSec 时立即转后台返回 jobId。主对话启动后请简短告诉用户并结束本轮等待完成唤醒，不要 sleep 轮询；任务会话非常驻任务不会自动唤醒，请自行调用 bg_job_list / bg_job_logs 查询。',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '必填：要在本机执行的 bash 命令。',
        },
        cwd: {
          type: 'string',
          description: '可选：工作目录；默认取当前会话工作区，相对路径以此为起点。',
        },
        timeout: {
          type: 'number',
          description: '可选：命令超时秒数（正数，默认由平台服务决定）。',
        },
        waitSec: {
          type: 'number',
          description: `可选：同步等待秒数（正数；桥接层封顶 ${ACP_BG_JOB_MAX_WAIT_SEC} 秒，超过后自动转后台返回 jobId）。`,
        },
        label: {
          type: 'string',
          description: '可选：展示在任务列表和通知里的简短标签。',
        },
        daemon: {
          type: 'boolean',
          description: '可选：是否为常驻服务模式（仅异常退出或超时时唤醒）。',
        },
      },
      required: ['command'],
    },
  };

  return [startDef, ...existing];
}
