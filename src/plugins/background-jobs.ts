import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import type { BackgroundJobRecord, BackgroundJobStatus } from '../contracts/background-jobs.js';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import { formatDurationText } from '../runtime/background-jobs.js';
import { isLocalEnvId } from '../runtime/conversation-env.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from '../security/external-content.js';

function statusTextOf(status: BackgroundJobStatus): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'timeout':
      return '超时';
    case 'cancelled':
      return '已终止';
    case 'interrupted':
      return '已中断';
  }
}

function formatJobSummary(job: BackgroundJobRecord, now = Date.now()): string {
  const durationMs = Math.max(0, (job.finishedAt ?? now) - job.startedAt);
  const envTag = isLocalEnvId(job.envId) ? '本机' : `ssh:${job.envId}`;
  const exitText = job.exitCode === null ? '' : ` · exit=${job.exitCode}`;
  const daemonText = job.daemon ? ' · 常驻' : '';
  const kindText = job.kind === 'acp' ? ` · acp:${job.acpAgent}` : '';
  const bytesText = job.outputBytes > 0 ? ` · ${job.outputBytes} B` : '';
  return `- \`${job.id}\` [${statusTextOf(job.status)} · ${envTag}${kindText}${daemonText}${exitText}] 「${job.label}」 · 耗时 ${formatDurationText(durationMs)}${bytesText}`;
}

export function createBackgroundJobsPlugin(services: PluginServices) {
  const bgJobList = defineTool({
    name: 'bg_job_list',
    deferred: true,
    description: renderPrompt('tools/bg_job_list'),
    parameters: obj({
      status: opt(str({ description: '过滤状态：running / all，默认 all。' })),
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { status?: string };
      if (!services.listBackgroundJobs) {
        return { output: [{ type: 'text' as const, text: '后台命令服务未启用。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const status = args.status === 'running' ? 'running' : 'all';
      const rows = services.listBackgroundJobs({ conversationId, status, limit: 30 });
      if (rows.length === 0) {
        return {
          output: [{ type: 'text' as const, text: status === 'running' ? '当前对话没有运行中的后台命令。' : '当前对话没有后台命令记录。' }],
          details: { count: 0 },
        };
      }
      const now = Date.now();
      return {
        output: [{ type: 'text' as const, text: rows.map((row) => formatJobSummary(row, now)).join('\n') }],
        details: { count: rows.length },
      };
    },
  });

  const bgJobLogs = defineTool({
    name: 'bg_job_logs',
    deferred: true,
    description: renderPrompt('tools/bg_job_logs'),
    parameters: obj({
      jobId: str({ description: '后台命令 ID（如 bg_1234abcd）。' }),
      tailLines: opt(num({ description: '读取末尾多少行（默认 80；传入 offsetBytes 时忽略）。' })),
      offsetBytes: opt(num({ description: '从第几个字节开始读取（正序分段读取时使用）。' })),
      maxBytes: opt(num({ description: '本次最多读取字节数（默认 16384，最大 65536）。' })),
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as {
        jobId?: string;
        tailLines?: number;
        offsetBytes?: number;
        maxBytes?: number;
      };
      if (!services.readBackgroundJobLogs) {
        return { output: [{ type: 'text' as const, text: '后台命令服务未启用。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const useOffset = typeof args.offsetBytes === 'number' && Number.isFinite(args.offsetBytes) && args.offsetBytes >= 0;
      const res = services.readBackgroundJobLogs({
        id: args.jobId ?? '',
        conversationId,
        offsetBytes: useOffset ? args.offsetBytes : undefined,
        maxBytes: args.maxBytes,
        tail: !useOffset,
        tailLines: useOffset ? undefined : (args.tailLines ?? 80),
      });
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      const { job, content, totalBytes, offsetBytes, truncated } = res.logs;
      const isAcp = job.kind === 'acp';
      const isRemote = !isLocalEnvId(job.envId);
      const body = !content
        ? '（暂无输出）'
        : isAcp
          ? wrapExternal(content, { source: 'acp_run', attrs: { agent: job.acpAgent } })
          : isRemote
            ? wrapExternal(content, { source: 'remote_bash', attrs: { machine: job.envId, command: job.command } })
            : content;
      const header = `${isAcp ? '外部智能体任务' : '后台命令'} \`${job.id}\` [${statusTextOf(job.status)}]（${job.label}）· 总输出 ${totalBytes} B · 起始偏移 ${offsetBytes} B${truncated ? '（已截断）' : ''}`;
      return {
        output: [{ type: 'text' as const, text: `${header}\n\n${body}` }],
        details: {
          jobId: job.id,
          status: job.status,
          totalBytes,
          offsetBytes,
          truncated,
        },
      };
    },
  });

  const bgJobStop = defineTool({
    name: 'bg_job_stop',
    deferred: true,
    description: renderPrompt('tools/bg_job_stop'),
    parameters: obj({
      jobId: str({ description: '要终止的后台命令 ID（如 bg_1234abcd）。' }),
      reason: opt(str({ description: '可选，终止原因。' })),
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { jobId?: string; reason?: string };
      if (!services.stopBackgroundJob) {
        return { output: [{ type: 'text' as const, text: '后台命令服务未启用。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const res = await services.stopBackgroundJob({
        id: args.jobId ?? '',
        conversationId,
        reason: args.reason,
      });
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `已终止${res.job.kind === 'acp' ? '外部智能体任务' : '后台命令'} \`${res.job.id}\`（${res.job.label}），状态：${statusTextOf(res.job.status)}。`,
          },
        ],
        details: { jobId: res.job.id, status: res.job.status },
      };
    },
  });

  return defineExtension({
    name: 'background-jobs',
    tools: [bgJobList, bgJobLogs, bgJobStop],
  });
}
