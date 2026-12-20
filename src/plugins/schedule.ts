import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { scheduledDeliveryOf, type ScheduledContext, type ScheduledDelivery, type ScheduledTask, type ScheduledTaskRun } from '../domain/types.js';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import { renderPrompt } from '../prompts/render.js';
import {
  SWARM_COORDINATOR_ROUTINE_REFUSAL,
  SWARM_ROUTINE_REFUSAL,
  isRoutineWorkerSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';

function formatTs(ts: number | null | undefined, tz?: string): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      ...(tz ? { timeZone: tz } : {}),
      hour12: false,
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

/** `every` 与 `watch` 共用 `everyMs`（每 N 分钟），文案里只差一个「检查一次」。 */
function formatInterval(task: ScheduledTask): string {
  return `${Math.max(1, Math.round((task.everyMs ?? 0) / 60_000))} 分钟`;
}

function formatScheduleLine(task: ScheduledTask): string {
  // S-f：检查（`checkRunId`）和主运行（`runningRunId`）是两条路，都可以同时在飞。展示上分得开，
  // 判「这一只没在跑」时也别只看一列。
  const state = task.runningRunId
    ? '执行中'
    : task.checkRunId
      ? '检查中'
      : task.enabled
        ? '启用中'
        : '已暂停/已结束';
  const rawSpec =
    task.kind === 'cron'
      ? `cron: \`${task.cronExpr}\` (${task.timezone})`
      : task.kind === 'every'
        ? `every: ${formatInterval(task)}`
        : task.kind === 'watch'
          ? `watch: 每 ${formatInterval(task)}检查一次（有内容才开主运行）`
          : `at: ${formatTs(task.atMs, task.timezone)}`;
  const nextStr = task.enabled && task.nextRunAt ? formatTs(task.nextRunAt, task.timezone) : '无';
  const lastStr = task.lastRunAt
    ? `${formatTs(task.lastRunAt, task.timezone)} (${task.lastStatus ?? '未知'})`
    : '从未执行';
  return [
    `- **${task.title}** (\`${task.id}\`) [${state}]`,
    `  计划：${task.scheduleSummary} · ${rawSpec} · 送达：${deliverText(task.deliver)}`,
    `  下次触发：${nextStr} ｜ 上次执行：${lastStr}（累计 ${task.runCount} 次）`,
    `  指令摘要：${task.prompt.replace(/\s+/g, ' ').slice(0, 120)}${task.prompt.length > 120 ? '…' : ''}`,
  ].join('\n');
}

/** 送达方式的一句话（D220）：与前端 `scheduleDeliverLabel` 同一套说法。 */
function deliverText(deliver: ScheduledDelivery): string {
  if (deliver === 'if_needed') return '有问题才通知（没事不打扰；有事送卡片并叫醒你跟进）';
  if (deliver === 'wake') return '送卡片并叫醒你跟进';
  return '只送卡片';
}

/**
 * `skipped` 的说明（S-b / D151）。这一档没有执行，所以不要说「执行失败」——它根本没开始。
 * 文案与前端 `ScheduleRunsDialog` 保持一致；未知原因就只说「这次跳过」。
 */
function skipReasonLabel(reason: string | null | undefined): string {
  if (reason === 'overlap') return '上一次还在跑，这次跳过';
  if (reason === 'restart-miss') return '停机超过 15 分钟，这次不补跑';
  return '这次跳过';
}

function formatRunLine(run: ScheduledTaskRun, tz?: string): string {
  // D220：没通知时说清楚是哪一种「没通知」——收尾说不用找人，还是上一次跟进还在进行。
  const notified = run.notifiedAt
    ? '已通知主对话'
    : run.followUpSuppressedBy
      ? `未通知（上一次跟进 ${run.followUpSuppressedBy} 还在进行）`
      : run.notify === false
        ? '未通知（无需找人）'
        : '未通知';
  const statusText = run.status === 'skipped' ? '跳过' : run.status;
  const summary = (run.status === 'skipped'
    ? skipReasonLabel(run.skipReason)
    : run.status === 'completed'
      ? run.result
      : run.error || run.result
  )
    .replace(/\s+/g, ' ')
    .slice(0, 140);
  return `- \`${run.id}\` [${statusText}] (${run.trigger === 'manual' ? '手动' : '计划'}) 开始：${formatTs(run.scheduledAt ?? run.startedAt, tz)} · ${notified}${summary ? `\n  摘要：${summary}` : ''}`;
}

type ToolResult = {
  output: { type: 'text'; text: string }[];
  // 只用扁平标量（id / 计数 / 标题），免得为了一个 details 去 import JsonValue。
  details?: Record<string, string | number | boolean | null>;
  isError?: boolean;
};

type ToolApi = Parameters<NonNullable<ToolRegistration['execute']>>[1];
type ToolContext = Parameters<NonNullable<ToolRegistration['execute']>>[2];

/**
 * 定时运行会话里**只读**的那一档（S-g）：看得到计划与历史，改不了。
 *
 * 这张表就是旧 `schedule_task` 里 `READ_ONLY_ACTIONS` 的等价物——分成 9 个工具之后，守卫从「按 action 判」
 * 变成「按工具名判」，语义一字不改：`list` / `runs` 仍然是那两个放行的。
 */
const READ_ONLY_IN_ROUTINE_WORKER = new Set(['routine_list', 'routine_history']);

const WORKER_REFUSAL =
  '不能在定时任务执行会话内部新建、修改、触发或删除定时任务（防止递归衍生）。把建议怎么调整写进 routine_complete 的 summary（notify: true），交给主对话决定。';

/**
 * 递归衍生守卫（Hermes Agent 那套思路）：定时运行 worker 可以看计划，但从自动运行里改计划一律拒。
 *
 * 判据是会话文档而不是调用参数：`thread.kind === 'task'` 且 `taskId` 以 `sched:` 开头（`threads.ts` 按这个前缀
 * 选 `thread/routine` 段落）。返回 `null` 表示放行。
 */
async function refuseInRoutineWorker(
  toolName: string,
  api: ToolApi,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  if (READ_ONLY_IN_ROUTINE_WORKER.has(toolName)) return null;
  const thread = await api.snapshot(AppThread, api.conversationId, ctx);
  if (thread?.kind === 'task' && isSwarmMemberSession(thread)) {
    return { output: [{ type: 'text' as const, text: SWARM_ROUTINE_REFUSAL }], isError: true };
  }
  if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) {
    return { output: [{ type: 'text' as const, text: SWARM_COORDINATOR_ROUTINE_REFUSAL }], isError: true };
  }
  const inScheduledWorker = thread?.kind === 'task' && isRoutineWorkerSession(thread);
  if (!inScheduledWorker) return null;
  return { output: [{ type: 'text' as const, text: WORKER_REFUSAL }], isError: true };
}

/** 除 `routine_list` / `routine_create` 之外都有 `id`；缺了就直说，不要落到服务层报一句看不懂的话。 */
function requiredId(rawArgs: unknown): { id: string } | { error: ToolResult } {
  const id = String((rawArgs as { id?: string }).id ?? '').trim();
  if (id) return { id };
  return {
    error: {
      output: [
        {
          type: 'text' as const,
          text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。',
        },
      ],
      isError: true,
    },
  };
}

/** 除 `routine_list` / `routine_create` 之外的工具都只有这一个参数，抽出来免得 7 份 schema 各写一遍。 */
const idParameters = () => obj({ id: str({ description: '定时任务 id（routine_list 可以查）' }) });

/**
 * 定时计划（routine）的全部工具。S-g 把旧的单入口 `schedule_task`（`action` 参数分派）拆成 9 个同名步骤的工具，
 * 与旧 action 一一对应，一个能力都不丢：
 *
 * | 旧 action | 工具 |
 * |---|---|
 * | `list` | `routine_list`（**常驻**，见 `capabilities.ts`） |
 * | `create` | `routine_create` |
 * | `update` | `routine_update` |
 * | `pause` / `resume` / `delete` | `routine_pause` / `routine_resume` / `routine_delete` |
 * | `run` | `routine_run_now` |
 * | `runs` | `routine_history` |
 * | `cancel_run` | `routine_cancel_run` |
 *
 * 除 `routine_list` 外全部 `deferred: true`（P-d）：它们不进当轮请求，模型先 `tool_search` 载入。名字里的
 * `routine_` 前缀是刻意的——搜索是按描述里的中文词命中的（「暂停定时」→ `routine_pause`）。
 */
export function createSchedulePlugin(services: PluginServices) {
  const routineList = defineTool({
    name: 'routine_list',
    description: renderPrompt('tools/routine_list'),
    parameters: obj({}),
    execute: async (_rawArgs, api) => {
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const list = services.listScheduledTasks(bot.id);
      if (list.length === 0) {
        return {
          output: [{ type: 'text' as const, text: `当前 Bot（${bot.name}）还没有任何定时任务。` }],
          details: { count: 0 },
        };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `当前 Bot（${bot.name}）共有 ${list.length} 个定时任务：\n\n${list.map(formatScheduleLine).join('\n\n')}`,
          },
        ],
        details: { count: list.length },
      };
    },
  });

  const routineCreate = defineTool({
    name: 'routine_create',
    // S-g：除 `routine_list` 外全部延迟（P-d），模型先 `tool_search` 载入。
    deferred: true,
    description: renderPrompt('tools/routine_create'),
    parameters: obj({
      title: str({ description: '定时任务的标题，一句话说明要做什么' }),
      prompt: str({ description: '每次触发时发给执行会话的完整指令' }),
      kind: opt(str({ description: 'cron / every / at / watch；不传时按给的时间字段推断' })),
      cronExpr: opt(str({ description: 'kind=cron：5 段 cron 表达式，如 "0 9 * * 1-5"' })),
      every: opt(str({ description: 'kind=every / watch：固定间隔，如 "30m"、"2h"' })),
      at: opt(str({ description: 'kind=at：一次性触发时间，ISO 时间或 "in 30m"' })),
      timezone: opt(str({ description: 'IANA 时区，默认取平台设置的时区' })),
      enabled: opt(bool({ description: '创建后是否立即启用，默认启用' })),
      deleteAfterRun: opt(bool({ description: 'kind=at：跑完自动删除这个定时任务' })),
      context: opt(str({ description: '运行上下文：fresh（默认，每次新会话）/ continue（复用上一次的执行会话）' })),
      deliver: opt(str({ description: '送达方式：if_needed（默认，有问题才通知：没事主对话零消息，有事送卡片并叫醒你跟进）/ wake（每次有结果都送卡片并叫醒）/ card（只送卡片，不叫醒）' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_create', api, ctx);
      if (refused) return refused;
      const args = rawArgs as {
        title?: string;
        prompt?: string;
        kind?: string;
        cronExpr?: string;
        every?: string;
        at?: string;
        timezone?: string;
        enabled?: boolean;
        deleteAfterRun?: boolean;
        context?: string;
        deliver?: string;
      };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.createScheduledTask({
        botId: bot.id,
        title: args.title ?? '',
        prompt: args.prompt ?? '',
        kind: args.kind,
        cronExpr: args.cronExpr,
        every: args.every,
        at: args.at,
        timezone: args.timezone,
        enabled: args.enabled,
        deleteAfterRun: args.deleteAfterRun,
        // 只有创建能选运行上下文（S-e / D181）：`update` 没有这个字段，别把现有计划翻成 continue。
        ...(args.context === 'fresh' || args.context === 'continue'
          ? { context: args.context satisfies ScheduledContext }
          : {}),
        ...(scheduledDeliveryOf(args.deliver) ? { deliver: scheduledDeliveryOf(args.deliver) } : {}),
        createdBy: 'bot',
      });
      if (res.ok === false) {
        return {
          output: [{ type: 'text' as const, text: `创建定时任务失败：${res.message}` }],
          isError: true,
        };
      }
      const s = res.schedule;
      return {
        output: [
          {
            type: 'text' as const,
            text:
              `已创建定时任务「${s.title}」（ID: \`${s.id}\`）：\n` +
              `- 计划：${s.scheduleSummary}（时区：${s.timezone}）\n` +
              `- 状态：${s.enabled ? '已启用' : '已暂停'}\n` +
              `- 下次执行：${formatTs(s.nextRunAt, s.timezone)}\n` +
              `- 送达：${deliverText(s.deliver)}`,
          },
        ],
        details: { scheduleId: s.id, title: s.title },
      };
    },
  });

  const routineUpdate = defineTool({
    name: 'routine_update',
    deferred: true,
    description: renderPrompt('tools/routine_update'),
    parameters: obj({
      id: str({ description: '定时任务 id（routine_list 可以查）' }),
      title: opt(str({ description: '新的标题' })),
      prompt: opt(str({ description: '新的触发指令' })),
      kind: opt(str({ description: '新的调度类型：cron / every / at / watch' })),
      cronExpr: opt(str({ description: 'kind=cron：新的 5 段 cron 表达式' })),
      every: opt(str({ description: 'kind=every / watch：新的固定间隔，如 "30m"' })),
      at: opt(str({ description: 'kind=at：新的一次性触发时间' })),
      timezone: opt(str({ description: '新的 IANA 时区' })),
      enabled: opt(bool({ description: 'true 启用 / false 暂停' })),
      deleteAfterRun: opt(bool({ description: 'kind=at：跑完是否自动删除' })),
      deliver: opt(str({ description: '送达方式：if_needed（默认，有问题才通知：没事主对话零消息，有事送卡片并叫醒你跟进）/ wake（每次有结果都送卡片并叫醒）/ card（只送卡片，不叫醒）' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_update', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const args = rawArgs as {
        title?: string;
        prompt?: string;
        kind?: string;
        cronExpr?: string;
        every?: string;
        at?: string;
        timezone?: string;
        enabled?: boolean;
        deleteAfterRun?: boolean;
        deliver?: string;
      };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.updateScheduledTask(
        picked.id,
        {
          title: args.title,
          prompt: args.prompt,
          kind: args.kind,
          cronExpr: args.cronExpr,
          every: args.every,
          at: args.at,
          timezone: args.timezone,
          enabled: args.enabled,
          deleteAfterRun: args.deleteAfterRun,
          ...(scheduledDeliveryOf(args.deliver) ? { deliver: scheduledDeliveryOf(args.deliver) } : {}),
        },
        bot.id,
      );
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: `更新失败：${res.message}` }], isError: true };
      }
      const s = res.schedule;
      return {
        output: [
          {
            type: 'text' as const,
            text: `已更新定时任务「${s.title}」（\`${s.id}\`）：${s.scheduleSummary}，状态：${s.enabled ? '启用中' : '已暂停'}，下次执行：${formatTs(s.nextRunAt, s.timezone)}，送达：${deliverText(s.deliver)}。`,
          },
        ],
        details: { scheduleId: s.id, title: s.title },
      };
    },
  });

  const routinePause = defineTool({
    name: 'routine_pause',
    deferred: true,
    description: renderPrompt('tools/routine_pause'),
    parameters: idParameters(),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_pause', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.pauseScheduledTask(picked.id, bot.id);
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [
          { type: 'text' as const, text: `已暂停定时任务「${res.schedule.title}」（\`${res.schedule.id}\`）。` },
        ],
        details: { scheduleId: res.schedule.id },
      };
    },
  });

  const routineResume = defineTool({
    name: 'routine_resume',
    deferred: true,
    description: renderPrompt('tools/routine_resume'),
    parameters: idParameters(),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_resume', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.resumeScheduledTask(picked.id, bot.id);
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `已恢复定时任务「${res.schedule.title}」（\`${res.schedule.id}\`），下次执行：${formatTs(res.schedule.nextRunAt, res.schedule.timezone)}。`,
          },
        ],
        details: { scheduleId: res.schedule.id },
      };
    },
  });

  const routineDelete = defineTool({
    name: 'routine_delete',
    deferred: true,
    description: renderPrompt('tools/routine_delete'),
    parameters: idParameters(),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_delete', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.deleteScheduledTask(picked.id, bot.id);
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [{ type: 'text' as const, text: res.message }],
        details: { scheduleId: picked.id },
      };
    },
  });

  const routineRunNow = defineTool({
    name: 'routine_run_now',
    deferred: true,
    description: renderPrompt('tools/routine_run_now'),
    parameters: idParameters(),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_run_now', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.triggerScheduledTaskNow(picked.id, bot.id);
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `已立即启动定时任务「${res.schedule.title}」（运行 ID: \`${res.run.id}\`）。正在独立后台会话中执行，完成后会自动发通知回到当前会话。`,
          },
        ],
        details: { scheduleId: res.schedule.id, runId: res.run.id },
      };
    },
  });

  const routineCancelRun = defineTool({
    name: 'routine_cancel_run',
    deferred: true,
    description: renderPrompt('tools/routine_cancel_run'),
    parameters: idParameters(),
    execute: async (rawArgs, api, ctx) => {
      const refused = await refuseInRoutineWorker('routine_cancel_run', api, ctx);
      if (refused) return refused;
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const res = await services.cancelScheduledTaskRun(picked.id, bot.id);
      if (res.ok === false) {
        return { output: [{ type: 'text' as const, text: res.message }], isError: true };
      }
      return {
        output: [{ type: 'text' as const, text: res.message }],
        details: { scheduleId: res.schedule.id },
      };
    },
  });

  const routineHistory = defineTool({
    name: 'routine_history',
    deferred: true,
    description: renderPrompt('tools/routine_history'),
    parameters: idParameters(),
    execute: async (rawArgs, api) => {
      const picked = requiredId(rawArgs);
      if ('error' in picked) return picked.error;
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const owned = services.listScheduledTasks(bot.id).find((item) => item.id === picked.id);
      if (!owned) {
        return {
          output: [{ type: 'text' as const, text: `未找到属于当前 Bot 的定时任务 \`${picked.id}\`。` }],
          isError: true,
        };
      }
      const runs = services.listScheduledTaskRuns(picked.id, 10);
      if (runs.length === 0) {
        return {
          output: [
            { type: 'text' as const, text: `定时任务「${owned.title}」（\`${picked.id}\`）尚无执行记录。` },
          ],
          details: { scheduleId: picked.id, count: 0 },
        };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `定时任务「${owned.title}」（\`${picked.id}\`）最近 ${runs.length} 次执行记录：\n\n${runs.map((r) => formatRunLine(r, owned.timezone)).join('\n')}`,
          },
        ],
        details: { scheduleId: picked.id, count: runs.length },
      };
    },
  });

  return defineExtension({
    name: 'schedule',
    tools: [
      routineList,
      routineCreate,
      routineUpdate,
      routinePause,
      routineResume,
      routineDelete,
      routineRunNow,
      routineCancelRun,
      routineHistory,
    ],
  });
}
