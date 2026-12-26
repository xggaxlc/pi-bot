import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import type { FollowUpRecord, FollowUpStatus } from '../contracts/followup.js';
import { renderPrompt } from '../prompts/render.js';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import {
  SWARM_FOLLOWUP_REFUSAL,
  SWARM_COORDINATOR_FOLLOWUP_REFUSAL,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';

function formatTs(ts: number | null): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ts).toISOString();
  }
}

function formatFollowUpLine(row: FollowUpRecord): string {
  const statusText =
    row.status === 'pending'
      ? '等待唤醒'
      : row.status === 'fired'
        ? '已触发'
        : row.status === 'cancelled'
          ? '已取消'
          : '失败';
  return `- \`${row.id}\` [${statusText}] 预计：${formatTs(row.fireAt)} · 原因：${row.reason}`;
}

async function resolveFollowUpSession(
  services: PluginServices,
  conversationId: string,
  api: Parameters<Parameters<typeof defineTool>[0]['execute']>[1],
  ctx: Parameters<Parameters<typeof defineTool>[0]['execute']>[2],
): Promise<{ ok: true; botId: string } | { ok: false; message: string }> {
  const doc = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
  if (doc?.kind === 'task' && isSwarmMemberSession(doc)) {
    return { ok: false, message: SWARM_FOLLOWUP_REFUSAL };
  }
  if (doc?.kind === 'task' && isSwarmCoordinatorSession(doc)) {
    return { ok: false, message: SWARM_COORDINATOR_FOLLOWUP_REFUSAL };
  }
  if (doc?.kind === 'task' && (isRoutineWorkerSession(doc) || isSubagentSession(doc))) {
    return { ok: false, message: '分身或定时任务会话不支持设置跟进提醒，请在主对话或任务会话中使用。' };
  }
  const thread = await services.whoIs(conversationId);
  return { ok: true, botId: thread.bot.id };
}

export function createFollowUpPlugin(services: PluginServices) {
  const followupSet = defineTool({
    name: 'followup_set',
    deferred: true,
    description: renderPrompt('tools/followup_set'),
    parameters: obj({
      reason: str({ description: '到点唤醒时提醒自己的简短原因（最多 500 字符，按字符数计而非字节；建议 100–200 字符内写清核心检查对象即可，不要贴完整 commit hash 或大段代码）。' }),
      delaySec: opt(num({ description: '相对当前时间的延时秒数，与 atIso 二选一。' })),
      atIso: opt(str({ description: '绝对 ISO 时间戳（如 2026-11-15T10:00:00Z），与 delaySec 二选一。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { reason?: string; delaySec?: number; atIso?: string };
      const conversationId = conversationKey(api.conversationId);
      const session = await resolveFollowUpSession(services, conversationId, api, ctx);
      if (!session.ok) {
        return { output: [{ type: 'text' as const, text: session.message }], isError: true };
      }
      const res = await services.scheduleFollowUp({
        botId: session.botId,
        conversationId,
        reason: args.reason ?? '',
        delaySec: args.delaySec,
        atIso: args.atIso,
      });
      if (!res.ok) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `已设置跟进提醒 \`${res.followUp.id}\`，将在 ${formatTs(res.followUp.fireAt)} 唤醒当前对话。原因：${res.followUp.reason}`,
          },
        ],
        details: {
          followUpId: res.followUp.id,
          fireAt: res.followUp.fireAt,
          status: res.followUp.status,
        },
      };
    },
  });

  const followupCancel = defineTool({
    name: 'followup_cancel',
    deferred: true,
    description: renderPrompt('tools/followup_cancel'),
    parameters: obj({
      id: str({ description: '要取消的跟进提醒 id。' }),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { id?: string };
      const conversationId = conversationKey(api.conversationId);
      const session = await resolveFollowUpSession(services, conversationId, api, ctx);
      if (!session.ok) {
        return { output: [{ type: 'text' as const, text: session.message }], isError: true };
      }
      const res = await services.cancelFollowUp({
        id: args.id ?? '',
        conversationId,
      });
      if (!res.ok) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [{ type: 'text' as const, text: `已取消跟进提醒 \`${res.followUp.id}\`。` }],
        details: { followUpId: res.followUp.id, status: res.followUp.status },
      };
    },
  });

  const followupList = defineTool({
    name: 'followup_list',
    deferred: true,
    description: renderPrompt('tools/followup_list'),
    parameters: obj({
      status: opt(str({ description: '可选过滤：pending / fired / cancelled / failed。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { status?: string };
      const conversationId = conversationKey(api.conversationId);
      const doc = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (doc?.kind === 'task' && isSwarmMemberSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_FOLLOWUP_REFUSAL }], isError: true };
      }
      if (doc?.kind === 'task' && isSwarmCoordinatorSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_COORDINATOR_FOLLOWUP_REFUSAL }], isError: true };
      }
      const status: FollowUpStatus | undefined =
        args.status === 'pending' || args.status === 'fired' || args.status === 'cancelled' || args.status === 'failed'
          ? args.status
          : undefined;
      const rows = services.listFollowUps({ conversationId, status });
      if (rows.length === 0) {
        return { output: [{ type: 'text' as const, text: '当前对话没有匹配的跟进提醒。' }], details: { count: 0 } };
      }
      return {
        output: [{ type: 'text' as const, text: rows.map(formatFollowUpLine).join('\n') }],
        details: { count: rows.length },
      };
    },
  });

  return defineExtension({
    name: 'followup',
    tools: [followupSet, followupCancel, followupList],
  });
}
