import type { ScheduledDelivery, ScheduledTask, ScheduledTaskRun } from '../../domain/types.js';
import { BROWSER_EXT_DECLARED_TOOL_NAMES } from '../../plugins/browser-ext.js';
import { SWARM_COORDINATOR_BLOCKED_TOOLS } from '../session-kind.js';
import type { AcpBridgeSessionKind } from './types.js';

const REMOTE_JOB_TAIL_CHARS = 4096;

const COMMON_TOOL_NAMES = new Set([
  'memory',
  'memory_files',
  'memory_search',
  'send_file',
  'env_list',
  'remote_bash',
  'remote_read',
  'remote_edit',
  'remote_write',
  'remote_grep',
  'remote_glob',
  'list_bots',
  'list_tasks',
  'routine_list',
  'routine_history',
  'list_secrets',
  'secret_bash',
  'skill_list',
  'skill_read',
  'skill_save',
  'platform_mcp_list',
  'platform_mcp_call',
  'todo_write',
  'todo_update',
  'todo_read',
  ...BROWSER_EXT_DECLARED_TOOL_NAMES,
]);

const DM_ONLY_TOOL_NAMES = new Set([
  'send_message',
  'assign_task',
  'message_task',
  'cancel_task',
  'spawn_subagent',
  'cancel_subagent',
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'request_secret',
]);

const FOLLOWUP_WRITE_TOOL_NAMES = new Set([
  'followup_set',
  'followup_cancel',
]);

const FOLLOWUP_READ_TOOL_NAMES = new Set([
  'followup_list',
]);

/** 任务 / 分身会话唯一的对外出口（D260）；主对话与协调者工作会话仅用于 kind: 'decision' 挂决定卡。 */
const WORKER_ONLY_TOOL_NAMES = new Set([
  'report_to_user',
]);

const ROUTINE_ONLY_TOOL_NAMES = new Set([
  'routine_complete',
]);

/** 主对话与协调者工作会话可用的 Swarm 管理与消息板工具；成员会话走 SWARM_MEMBER_TOOL_NAMES，其余会话不暴露。 */
const SWARM_DM_TOOL_NAMES = new Set([
  'swarm',
  'swarm_post',
  'swarm_read',
  'swarm_status',
]);

/** Swarm 成员会话：拿共享消息板工具 + 受控 swarm 工具（仅限 add 分裂下级 / kill 自己子树 / status / models）。 */
const SWARM_MEMBER_TOOL_NAMES = new Set([
  'swarm',
  'swarm_post',
  'swarm_read',
  'swarm_status',
]);

const BACKGROUND_JOB_TOOL_NAMES = new Set([
  'bg_job_start',
  'bg_job_list',
  'bg_job_logs',
  'bg_job_stop',
]);

export const ROUTINE_WRITE_TOOL_NAMES = new Set([
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
]);

export function allowedToolsForKind(sessionKind: AcpBridgeSessionKind): ReadonlySet<string> {
  const allowed = new Set<string>(COMMON_TOOL_NAMES);
  if (sessionKind === 'dm') {
    for (const name of DM_ONLY_TOOL_NAMES) allowed.add(name);
    for (const name of SWARM_DM_TOOL_NAMES) allowed.add(name);
    for (const name of FOLLOWUP_WRITE_TOOL_NAMES) allowed.add(name);
    for (const name of FOLLOWUP_READ_TOOL_NAMES) allowed.add(name);
    for (const name of BACKGROUND_JOB_TOOL_NAMES) allowed.add(name);
    allowed.add('skill_promote');
    allowed.add('platform');
    // 主对话保留 `report_to_user` 供 `kind: 'decision'` 挂决定卡；非 decision 会在服务端拒绝。
    for (const name of WORKER_ONLY_TOOL_NAMES) allowed.add(name);
  }
  if (sessionKind === 'swarm_coordinator') {
    for (const name of SWARM_DM_TOOL_NAMES) allowed.add(name);
    // 协调者工作会话保留 `report_to_user` 供 `kind: 'decision'` 挂决定卡；屏蔽 DM 专属委派/定时写入等工具。
    for (const name of WORKER_ONLY_TOOL_NAMES) allowed.add(name);
    for (const name of SWARM_COORDINATOR_BLOCKED_TOOLS) allowed.delete(name);
  }
  if (sessionKind === 'assignment' || sessionKind === 'subagent') {
    for (const name of WORKER_ONLY_TOOL_NAMES) allowed.add(name);
    for (const name of FOLLOWUP_READ_TOOL_NAMES) allowed.add(name);
    allowed.add('skill_promote');
    allowed.add('platform');
    if (sessionKind === 'assignment') {
      for (const name of FOLLOWUP_WRITE_TOOL_NAMES) allowed.add(name);
      for (const name of BACKGROUND_JOB_TOOL_NAMES) allowed.add(name);
    }
  }
  if (sessionKind === 'routine') {
    for (const name of ROUTINE_ONLY_TOOL_NAMES) allowed.add(name);
    for (const name of FOLLOWUP_READ_TOOL_NAMES) allowed.add(name);
    allowed.add('skill_promote');
    allowed.add('platform');
  }
  if (sessionKind === 'swarm') {
    for (const name of SWARM_MEMBER_TOOL_NAMES) allowed.add(name);
  }
  return allowed;
}

export function delayWithSignals(ms: number, ...signals: Array<AbortSignal | undefined>): Promise<void> {
  const activeSignals = signals.filter((sig): sig is AbortSignal => Boolean(sig));
  if (activeSignals.some((sig) => sig.aborted)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const sig of activeSignals) sig.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    for (const sig of activeSignals) sig.addEventListener('abort', finish, { once: true });
  });
}

export function appendBoundedTail(current: string, chunk: string): string {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length > REMOTE_JOB_TAIL_CHARS ? combined.slice(-REMOTE_JOB_TAIL_CHARS) : combined;
}

export function formatTs(ts: number | null | undefined, tz?: string): string {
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

export function deliverText(deliver: ScheduledDelivery): string {
  if (deliver === 'if_needed') return '有问题才通知（没事不打扰；有事送卡片并叫醒你跟进）';
  if (deliver === 'wake') return '送卡片并叫醒你跟进';
  return '只送卡片';
}

export function formatRoutineModelText(target: {
  model?: { provider: string; modelId: string };
  modelName?: string;
  thinkingLevel?: string;
}): string {
  const modelLabel = target.model
    ? target.modelName || `${target.model.provider}/${target.model.modelId}`
    : '';
  const thinkingLabel = target.thinkingLevel ? `思考：${target.thinkingLevel}` : '';
  if (modelLabel && thinkingLabel) return `${modelLabel}（${thinkingLabel}）`;
  if (modelLabel) return modelLabel;
  if (thinkingLabel) return `跟随 Bot 模型（${thinkingLabel}）`;
  return '跟随 Bot 默认';
}

export function formatScheduleLine(task: ScheduledTask): string {
  const state = task.runningRunId
    ? '执行中'
    : task.checkRunId
      ? '检查中'
      : task.enabled
        ? '启用中'
        : '已暂停/已结束';
  const intervalMin = `${Math.max(1, Math.round((task.everyMs ?? 0) / 60_000))} 分钟`;
  const rawSpec =
    task.kind === 'cron'
      ? `cron: \`${task.cronExpr}\` (${task.timezone})`
      : task.kind === 'every'
        ? `every: ${intervalMin}`
        : task.kind === 'watch'
          ? `watch: 每 ${intervalMin}检查一次（有内容才开主运行）`
          : `at: ${formatTs(task.atMs, task.timezone)}`;
  const nextStr = task.enabled && task.nextRunAt ? formatTs(task.nextRunAt, task.timezone) : '无';
  const lastStr = task.lastRunAt
    ? `${formatTs(task.lastRunAt, task.timezone)} (${task.lastStatus ?? '未知'})`
    : '从未执行';
  const modelMeta =
    task.model || task.thinkingLevel ? ` · 模型：${formatRoutineModelText(task)}` : '';
  return [
    `- **${task.title}** (\`${task.id}\`) [${state}]`,
    `  计划：${task.scheduleSummary} · ${rawSpec} · 送达：${deliverText(task.deliver)}${modelMeta}`,
    `  下次触发：${nextStr} ｜ 上次执行：${lastStr}（累计 ${task.runCount} 次）`,
    `  指令摘要：${task.prompt.replace(/\s+/g, ' ').slice(0, 120)}${task.prompt.length > 120 ? '…' : ''}`,
  ].join('\n');
}

export function formatRunLine(run: ScheduledTaskRun, tz?: string): string {
  const notified = run.notifiedAt
    ? '已通知主对话'
    : run.followUpSuppressedBy
      ? `未通知（上一次跟进 ${run.followUpSuppressedBy} 还在进行）`
      : run.notify === false
        ? '未通知（无需找人）'
        : '未通知';
  const statusText = run.status === 'skipped' ? '跳过' : run.status;
  const rawSummary =
    run.status === 'skipped'
      ? run.skipReason === 'overlap'
        ? '上一次还在跑，这次跳过'
        : run.skipReason === 'restart-miss'
          ? '停机超过 15 分钟，这次不补跑'
          : '这次跳过'
      : run.status === 'completed'
        ? run.result
        : run.error || run.result;
  const summary = rawSummary.replace(/\s+/g, ' ').slice(0, 140);
  const modelMeta = run.model || run.thinkingLevel ? ` · 模型：${formatRoutineModelText(run)}` : '';
  return `- \`${run.id}\` [${statusText}] (${run.trigger === 'manual' ? '手动' : '计划'}) 开始：${formatTs(run.scheduledAt ?? run.startedAt, tz)} · ${notified}${modelMeta}${summary ? `\n  摘要：${summary}` : ''}`;
}

export function requiredScheduleId(args: Record<string, unknown>): string | undefined {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  return id || undefined;
}

export function parseSince(raw: unknown): number | undefined | 'invalid' {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}
