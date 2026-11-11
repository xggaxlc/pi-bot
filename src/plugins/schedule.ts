import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';

interface ScheduleToolArgs {
  action?: string;
  id?: string;
  title?: string;
  prompt?: string;
  kind?: string;
  cronExpr?: string;
  every?: string;
  at?: string;
  timezone?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
}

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

function formatScheduleLine(task: ScheduledTask): string {
  const state = task.runningRunId
    ? '执行中'
    : task.enabled
      ? '启用中'
      : '已暂停/已结束';
  const rawSpec =
    task.kind === 'cron'
      ? `cron: \`${task.cronExpr}\` (${task.timezone})`
      : task.kind === 'every'
        ? `every: ${Math.round((task.everyMs ?? 0) / 60_000)}m`
        : `at: ${formatTs(task.atMs, task.timezone)}`;
  const nextStr = task.enabled && task.nextRunAt ? formatTs(task.nextRunAt, task.timezone) : '无';
  const lastStr = task.lastRunAt
    ? `${formatTs(task.lastRunAt, task.timezone)} (${task.lastStatus ?? '未知'})`
    : '从未执行';
  return [
    `- **${task.title}** (\`${task.id}\`) [${state}]`,
    `  计划：${task.scheduleSummary} · ${rawSpec}`,
    `  下次触发：${nextStr} ｜ 上次执行：${lastStr}（累计 ${task.runCount} 次）`,
    `  指令摘要：${task.prompt.replace(/\s+/g, ' ').slice(0, 120)}${task.prompt.length > 120 ? '…' : ''}`,
  ].join('\n');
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
  const notified = run.notifiedAt ? '已通知主对话' : '未通知';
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

const READ_ONLY_ACTIONS = new Set(['list', 'runs']);

export function createSchedulePlugin(services: PluginServices) {
  const scheduleTool = defineTool({
    name: 'schedule_task',
    deferred: true,
    description:
      'Manage scheduled tasks owned by THIS bot. Actions: ' +
      '`create` (create cron / fixed-interval `every` / one-shot `at` task), ' +
      '`list` (list this bot\'s scheduled tasks), ' +
      '`update` (modify title, prompt, or schedule), ' +
      '`pause` / `resume`, ' +
      '`run` (trigger immediately once), ' +
      '`cancel_run` (abort an in-flight execution), ' +
      '`delete` (remove a scheduled task), ' +
      '`runs` (view recent execution history of one task). ' +
      'Every scheduled execution runs in an isolated worker session and automatically notifies this bot\'s main DM when completed, failed, or timed out.',
    parameters: obj({
      action: str(),
      id: opt(str()),
      title: opt(str()),
      prompt: opt(str()),
      kind: opt(str()),
      cronExpr: opt(str()),
      every: opt(str()),
      at: opt(str()),
      timezone: opt(str()),
      enabled: opt(bool()),
      deleteAfterRun: opt(bool()),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as ScheduleToolArgs;
      const action = (args.action ?? '').trim().toLowerCase();
      const cid = conversationKey(api.conversationId);
      const { bot } = await services.whoIs(cid);

      // Recursion guard (Hermes Agent pattern): a scheduled run worker may inspect schedules,
      // but must never create, trigger, or mutate schedules from inside an automated run.
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const inScheduledWorker = thread?.kind === 'task' && typeof thread.taskId === 'string' && thread.taskId.startsWith('sched:');
      if (inScheduledWorker && !READ_ONLY_ACTIONS.has(action)) {
        return {
          output: [
            {
              type: 'text' as const,
              text: '不能在定时任务执行会话内部新建、修改、触发或删除定时任务（防止递归衍生）。请在最终回复里说明建议调整的计划，回到主对话后再决策。',
            },
          ],
          isError: true,
        };
      }

      if (action === 'list') {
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
      }

      if (action === 'create') {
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
                `每次执行完毕后会自动发送结果通知回到当前主对话。`,
            },
          ],
          details: { scheduleId: s.id, title: s.title },
        };
      }

      const id = (args.id ?? '').trim();
      if (!id) {
        return {
          output: [{ type: 'text' as const, text: `操作 \`${action || '(空)'}\` 需要提供定时任务 id（可先用 action="list" 查看）。` }],
          isError: true,
        };
      }

      if (action === 'runs') {
        const owned = services.listScheduledTasks(bot.id).find((item) => item.id === id);
        if (!owned) {
          return {
            output: [{ type: 'text' as const, text: `未找到属于当前 Bot 的定时任务 \`${id}\`。` }],
            isError: true,
          };
        }
        const runs = services.listScheduledTaskRuns(id, 10);
        if (runs.length === 0) {
          return {
            output: [{ type: 'text' as const, text: `定时任务「${owned.title}」（\`${id}\`）尚无执行记录。` }],
            details: { scheduleId: id, count: 0 },
          };
        }
        return {
          output: [
            {
              type: 'text' as const,
              text: `定时任务「${owned.title}」（\`${id}\`）最近 ${runs.length} 次执行记录：\n\n${runs.map((r) => formatRunLine(r, owned.timezone)).join('\n')}`,
            },
          ],
          details: { scheduleId: id, count: runs.length },
        };
      }

      if (action === 'update') {
        const res = await services.updateScheduledTask(
          id,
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
              text: `已更新定时任务「${s.title}」（\`${s.id}\`）：${s.scheduleSummary}，状态：${s.enabled ? '启用中' : '已暂停'}，下次执行：${formatTs(s.nextRunAt, s.timezone)}。`,
            },
          ],
          details: { scheduleId: s.id, title: s.title },
        };
      }

      if (action === 'pause') {
        const res = await services.pauseScheduledTask(id, bot.id);
        if (res.ok === false) {
          return { output: [{ type: 'text' as const, text: res.message }], isError: true };
        }
        return {
          output: [{ type: 'text' as const, text: `已暂停定时任务「${res.schedule.title}」（\`${res.schedule.id}\`）。` }],
          details: { scheduleId: res.schedule.id },
        };
      }

      if (action === 'resume') {
        const res = await services.resumeScheduledTask(id, bot.id);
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
      }

      if (action === 'run') {
        const res = await services.triggerScheduledTaskNow(id, bot.id);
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
      }

      if (action === 'cancel_run') {
        const res = await services.cancelScheduledTaskRun(id, bot.id);
        if (res.ok === false) {
          return { output: [{ type: 'text' as const, text: res.message }], isError: true };
        }
        return {
          output: [{ type: 'text' as const, text: res.message }],
          details: { scheduleId: res.schedule.id },
        };
      }

      if (action === 'delete') {
        const res = await services.deleteScheduledTask(id, bot.id);
        if (res.ok === false) {
          return { output: [{ type: 'text' as const, text: res.message }], isError: true };
        }
        return {
          output: [{ type: 'text' as const, text: res.message }],
          details: { scheduleId: id },
        };
      }

      return {
        output: [
          {
            type: 'text' as const,
            text: `未知 action「${args.action ?? ''}」。支持：create / list / update / pause / resume / run / cancel_run / delete / runs。`,
          },
        ],
        isError: true,
      };
    },
  });

  return defineExtension({
    name: 'schedule',
    tools: [scheduleTool],
  });
}
