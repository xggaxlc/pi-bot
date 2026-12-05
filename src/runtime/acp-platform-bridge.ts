import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT, awaitWithContext, withAbortSignal } from '@earendil-works/chord/context';
import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { CAPACITY_REPLACE_ONLY_PCT } from '../contracts/memory.js';
import { PATHS } from '../config.js';
import { loadAcpConfig } from '../domain/acp-config.js';
import {
  scheduledDeliveryOf,
  type BotConfig,
  type ScheduledContext,
  type ScheduledDelivery,
  type ScheduledTask,
  type ScheduledTaskRun,
} from '../domain/types.js';
import { renderUsage, type MemoryOp, type MemoryScope } from '../memory/store.js';
import { wrapExternal } from '../security/external-content.js';
import { executeRemoteBash, formatEnvListText, resolveRemoteEnvironment } from '../plugins/remote-tools.js';
import { renderPrompt } from '../prompts/render.js';
import { createLogger } from '../log.js';
import type { AcpTurnActivityControl } from './acp-manager.js';
import type { RoutineCompletion } from './routine-outcome.js';
import type { PluginServices } from './services.js';
import {
  ASSIGNMENT_ASSIGN_REFUSAL,
  ASSIGNMENT_MESSAGE_TASK_REFUSAL,
  ASSIGNMENT_SEND_MESSAGE_REFUSAL,
  ASSIGNMENT_SPAWN_REFUSAL,
  SUBAGENT_ASSIGN_REFUSAL,
  SUBAGENT_MESSAGE_TASK_REFUSAL,
  SUBAGENT_SEND_MESSAGE_REFUSAL,
  SUBAGENT_SPAWN_REFUSAL,
} from './session-kind.js';

const log = createLogger('acp-platform-bridge');
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BRIDGE_SESSIONS = 512;
const SCOPES = new Set<MemoryScope>(['user', 'bot']);
/**
 * 桥 token 的有效期与轮换点（P2）：老 token 一直用到它自己的 `expiresAt`，新 token 从下一轮起生效。
 * 会话是热的（`session/load` 会重新下发 mcpServers），但智能体也可能保留旧子进程，所以轮换点留半天余量。
 */
const BRIDGE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** 审批卡等多久；超时按拒绝处理并撤回卡片（fail-closed，绝不“先跑后批”）。 */
const ACP_APPROVAL_WAIT_MS = 5 * 60 * 1000;
const ACP_APPROVAL_POLL_MS = 250;
/** 外部 ACP 客户端单次 MCP 调用通常有 3 分钟超时；桥接等待最多 120 秒，超窗自动转托管返 jobId。 */
const DEFAULT_REMOTE_SYNC_WAIT_MS = 120 * 1000;
const REMOTE_JOB_TAIL_CHARS = 4096;
const COMPLETED_REMOTE_JOB_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETED_REMOTE_JOBS_PER_CONV = 20;

const ROUTINE_WORKER_REFUSAL =
  '不能在定时任务执行会话内部新建、修改、触发或删除定时任务（防止递归衍生）。把建议怎么调整写进 routine_complete 的 summary（notify: true），交给主对话决定。';
const ROUTINE_ASSIGN_REFUSAL_TEXT =
  '定时任务的执行会话里不能派任务。执行类的活在这一轮做完能做的；做不完的、要修的、需要别的 Bot 接手的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const ROUTINE_MESSAGE_TASK_REFUSAL_TEXT =
  '定时任务的执行会话里不能给已有任务补话，也不能让停住的任务继续。这一轮做完能做的；要追加要求或要它接着跑的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const ROUTINE_SEND_MESSAGE_REFUSAL_TEXT =
  '定时任务的执行会话里不能给其他 Bot 发消息。把需要处理的结论写进 routine_complete 的 summary（notify: true），交给主对话决定。';
const ROUTINE_SPAWN_REFUSAL_TEXT =
  '定时任务的执行会话里不能开分身。执行类的活在这一轮做完能做的；做不完的、要修的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const NON_ROUTINE_COMPLETE_REFUSAL = 'routine_complete 只能在定时任务的执行会话里用。';

export interface AcpPlatformBridgeOptions {
  onRoutineComplete?: (conversationId: string, completion: RoutineCompletion) => void;
  /** 审批卡等多久（测试用；默认 `ACP_APPROVAL_WAIT_MS`）。 */
  approvalWaitMs?: number;
  /** `remote_bash` 单次 MCP 同步等待上限（毫秒；默认 120s，超窗转后台返 jobId）。 */
  remoteSyncWaitMs?: number;
  /** `acp.json` 的自定义路径（测试 / `PI_ACP_CONFIG_PATH`）；与 `AcpDirectChatRunner` 用同一份配置。 */
  acpConfigPath?: string;
  /** 桥 token 有效期（测试用；默认 `BRIDGE_TOKEN_TTL_MS`，轮换点是它的一半）。 */
  tokenTtlMs?: number;
}

export type AcpBridgeSessionKind = 'dm' | 'assignment' | 'subagent' | 'routine';

export interface AcpBridgeSessionContext {
  botId: string;
  conversationId: string;
  sessionKind: AcpBridgeSessionKind;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface BridgeToolResult {
  text: string;
  isError?: boolean;
}

const COMMON_TOOL_NAMES = new Set([
  'memory',
  'memory_files',
  'memory_search',
  'send_file',
  'env_list',
  'remote_bash',
  'list_bots',
  'list_tasks',
  'routine_list',
  'routine_history',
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
]);

/** 工单 / 分身会话唯一的对外出口（D260）；主对话也能用，写进当前对话本身。 */
const WORKER_ONLY_TOOL_NAMES = new Set([
  'report_to_user',
]);

const ROUTINE_ONLY_TOOL_NAMES = new Set([
  'routine_complete',
]);

const ROUTINE_WRITE_TOOL_NAMES = new Set([
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
]);

function allowedToolsForKind(sessionKind: AcpBridgeSessionKind): ReadonlySet<string> {
  const allowed = new Set<string>(COMMON_TOOL_NAMES);
  if (sessionKind === 'dm') {
    for (const name of DM_ONLY_TOOL_NAMES) allowed.add(name);
    // 主对话也允许 `report_to_user`（P2）：它写进当前对话，不进工作卡，和工单/分身里的那条同义。
    for (const name of WORKER_ONLY_TOOL_NAMES) allowed.add(name);
  }
  if (sessionKind === 'assignment' || sessionKind === 'subagent') {
    for (const name of WORKER_ONLY_TOOL_NAMES) allowed.add(name);
  }
  if (sessionKind === 'routine') {
    for (const name of ROUTINE_ONLY_TOOL_NAMES) allowed.add(name);
  }
  return allowed;
}

function delayWithSignals(ms: number, ...signals: Array<AbortSignal | undefined>): Promise<void> {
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

type HostedRemoteJobPhase = 'waiting_approval' | 'running' | 'completed' | 'cancelled';

interface HostedRemoteBashJob {
  readonly id: string;
  readonly conversationId: string;
  readonly botId: string;
  readonly machine: string;
  readonly command: string;
  readonly createdAt: number;
  readonly abortController: AbortController;
  phase: HostedRemoteJobPhase;
  finishedAt?: number;
  liveTail: string;
  finalResult?: BridgeToolResult;
  donePromise: Promise<BridgeToolResult>;
  readonly waiters: Set<() => void>;
}

function appendBoundedTail(current: string, chunk: string): string {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length > REMOTE_JOB_TAIL_CHARS ? combined.slice(-REMOTE_JOB_TAIL_CHARS) : combined;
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

function deliverText(deliver: ScheduledDelivery): string {
  if (deliver === 'if_needed') return '有问题才通知（没事不打扰；有事送卡片并叫醒你跟进）';
  if (deliver === 'wake') return '送卡片并叫醒你跟进';
  return '只送卡片';
}

function formatScheduleLine(task: ScheduledTask): string {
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
  return [
    `- **${task.title}** (\`${task.id}\`) [${state}]`,
    `  计划：${task.scheduleSummary} · ${rawSpec} · 送达：${deliverText(task.deliver)}`,
    `  下次触发：${nextStr} ｜ 上次执行：${lastStr}（累计 ${task.runCount} 次）`,
    `  指令摘要：${task.prompt.replace(/\s+/g, ' ').slice(0, 120)}${task.prompt.length > 120 ? '…' : ''}`,
  ].join('\n');
}

function formatRunLine(run: ScheduledTaskRun, tz?: string): string {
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
  return `- \`${run.id}\` [${statusText}] (${run.trigger === 'manual' ? '手动' : '计划'}) 开始：${formatTs(run.scheduledAt ?? run.startedAt, tz)} · ${notified}${summary ? `\n  摘要：${summary}` : ''}`;
}

function requiredScheduleId(args: Record<string, unknown>): string | undefined {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  return id || undefined;
}

function parseSince(raw: unknown): number | undefined | 'invalid' {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 'invalid';
}

function formatMemoryDescription(): string {
  const guide = renderPrompt('memory/guide', { memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT } }).trim();
  const base = renderPrompt('tools/memory').trim();
  return `${base}\n\n${guide}`;
}

function buildToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'memory',
      description: formatMemoryDescription(),
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'view 列条目；add 新增；replace 替换；remove 删除。' },
          scope: { type: 'string', description: 'user 全部 Bot 共享，bot 只自己可见；默认 bot。' },
          content: { type: 'string', description: '要写进去的事实，一条一个，短而具体。' },
          oldText: { type: 'string', description: 'replace / remove 用来定位旧条目的片段，必须在条目里唯一。' },
        },
        required: ['action'],
      },
    },
    {
      name: 'memory_files',
      description: renderPrompt('tools/memory_files').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'view 读；create 新建；str_replace 替换；insert 插入；delete 删除；rename 改名。' },
          scope: { type: 'string', description: 'user 或 bot，默认 bot。' },
          path: { type: 'string', description: '主题文件名，如 topics/pi-bot-web.md。' },
          oldText: { type: 'string', description: 'str_replace 要替换掉的原文。' },
          newText: { type: 'string', description: 'str_replace / insert 写入的新文本。' },
          insertLine: { type: 'string', description: 'insert：新内容插在这一行之后。' },
          newPath: { type: 'string', description: 'rename 的新文件名。' },
          fileText: { type: 'string', description: 'create 的正文。' },
        },
        required: ['command', 'path'],
      },
    },
    {
      name: 'memory_search',
      description: renderPrompt('tools/memory_search').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的内容，自然语言问题也行。' },
          scope: { type: 'string', description: 'all / conversations / memory，默认 all。' },
          limit: { type: 'string', description: '最多几条，默认 8。' },
          since: { type: 'string', description: '只看这之后更新的：ISO 日期或毫秒时间戳。' },
        },
        required: ['query'],
      },
    },
    {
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
    },
    {
      name: 'env_list',
      description: renderPrompt('tools/env_list').trim(),
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'remote_bash',
      description: [
        renderPrompt('tools/remote_bash').trim(),
        '为避开外部会话 3 分钟单次 MCP 超时，桥接层单次最多同步等待 120 秒；若审批或命令执行未完成，会自动转后台托管并返回 jobId。',
        '传 jobId 并配合 action="wait"（继续等待）、"status"（查看最新输出尾部）或 "cancel"（取消并终止远端进程组）。',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          machine: {
            type: 'string',
            description: '新建执行时必填：远程机器的 ID 或名称（如 jp-arm、mac），放在参数最前。',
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
    },
    {
      name: 'list_bots',
      description: renderPrompt('tools/list_bots').trim(),
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'list_tasks',
      description: renderPrompt('tools/list_tasks').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'queued / running / completed / failed / cancelled / timeout；省略列全部。' },
          botId: { type: 'string', description: '要查哪个 Bot 的任务 id；省略就是你自己。' },
        },
      },
    },
    {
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
    },
    {
      name: 'assign_task',
      description: renderPrompt('tools/assign_task').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
          title: { type: 'string', description: '一句话标题。' },
          spec: { type: 'string', description: '自包含的任务说明书：需求、验收标准、相关文件路径；对方看不到当前会话。' },
          priority: { type: 'string', description: 'low / normal / high，默认 normal。' },
        },
        required: ['to', 'title', 'spec'],
      },
    },
    {
      name: 'message_task',
      description: renderPrompt('tools/message_task').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id。' },
          text: { type: 'string', description: '要追加的话，可以借此改需求。' },
          mode: { type: 'string', description: 'steer / followUp / interrupt，默认 steer。' },
        },
        required: ['taskId', 'text'],
      },
    },
    {
      name: 'cancel_task',
      description: renderPrompt('tools/cancel_task').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id。' },
          reason: { type: 'string', description: '可选，撤销的原因。' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'report_to_user',
      description: renderPrompt('tools/report_to_user').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '进展或阻塞说明正文，最多 500 字。' },
          kind: { type: 'string', description: 'progress（默认）/ result / decision / blocked / plan_change。' },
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
    },
    {
      name: 'spawn_subagent',
      description: renderPrompt('tools/spawn_subagent').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          spec: { type: 'string', description: '自包含的任务说明或追加要求：目标、现状、相关文件；分身看不到当前会话。' },
          title: { type: 'string', description: '一句话标题，显示在工作卡上。' },
          done: { type: 'string', description: '做完的判据，写给分身看。' },
          continueId: {
            type: 'string',
            description: '向运行中分身追加说明（插话），或把已结束（完成/失败/超时/取消）的分身在原分身会话里重新拉起接着做下一轮；填该分身最新一轮的 runId（sa…），优先续用而非重开。',
          },
          model: { type: 'string', description: '可选（外部 ACP 分身默认继承当前 Bot，不支持覆写）。' },
          thinkingLevel: { type: 'string', description: '可选（外部 ACP 分身默认继承当前 Bot，不支持覆写）。' },
        },
        required: ['spec'],
      },
    },
    {
      name: 'cancel_subagent',
      description: renderPrompt('tools/cancel_subagent').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: '分身 id，spawn_subagent 返回的 sa… 那一串。' },
          reason: { type: 'string', description: '可选，停掉的原因。' },
        },
        required: ['runId'],
      },
    },
    {
      name: 'routine_list',
      description: renderPrompt('tools/routine_list').trim(),
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'routine_create',
      description: renderPrompt('tools/routine_create').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '定时任务的标题，一句话说明要做什么' },
          prompt: { type: 'string', description: '每次触发时发给执行会话的完整指令' },
          kind: { type: 'string', description: 'cron / every / at / watch；不传时按给的时间字段推断' },
          cronExpr: { type: 'string', description: 'kind=cron：5 段 cron 表达式，如 "0 9 * * 1-5"' },
          every: { type: 'string', description: 'kind=every / watch：固定间隔，如 "30m"、"2h"' },
          at: { type: 'string', description: 'kind=at：一次性触发时间，ISO 时间或 "in 30m"' },
          timezone: { type: 'string', description: 'IANA 时区，默认取平台设置的时区' },
          enabled: { type: 'boolean', description: '创建后是否立即启用，默认启用' },
          deleteAfterRun: { type: 'boolean', description: 'kind=at：跑完自动删除这个定时任务' },
          context: { type: 'string', description: '运行上下文：fresh（默认，每次新会话）/ continue（复用上一次的执行会话）' },
          deliver: {
            type: 'string',
            description: '送达方式：if_needed（默认，有问题才通知：没事主对话零消息，有事送卡片并叫醒你跟进）/ wake（每次有结果都送卡片并叫醒）/ card（只送卡片，不叫醒）',
          },
        },
        required: ['title', 'prompt'],
      },
    },
    {
      name: 'routine_update',
      description: renderPrompt('tools/routine_update').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
          title: { type: 'string', description: '新的标题' },
          prompt: { type: 'string', description: '新的触发指令' },
          kind: { type: 'string', description: '新的调度类型：cron / every / at / watch' },
          cronExpr: { type: 'string', description: 'kind=cron：新的 5 段 cron 表达式' },
          every: { type: 'string', description: 'kind=every / watch：新的固定间隔，如 "30m"' },
          at: { type: 'string', description: 'kind=at：新的一次性触发时间' },
          timezone: { type: 'string', description: '新的 IANA 时区' },
          enabled: { type: 'boolean', description: 'true 启用 / false 暂停' },
          deleteAfterRun: { type: 'boolean', description: 'kind=at：跑完是否自动删除' },
          deliver: { type: 'string', description: '送达方式：if_needed / wake / card' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_pause',
      description: renderPrompt('tools/routine_pause').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_resume',
      description: renderPrompt('tools/routine_resume').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_delete',
      description: renderPrompt('tools/routine_delete').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_run_now',
      description: renderPrompt('tools/routine_run_now').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_cancel_run',
      description: renderPrompt('tools/routine_cancel_run').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_history',
      description: renderPrompt('tools/routine_history').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '定时任务 id（routine_list 可以查）' },
        },
        required: ['id'],
      },
    },
    {
      name: 'routine_complete',
      description: renderPrompt('tools/routine_complete').trim(),
      inputSchema: {
        type: 'object',
        properties: {
          notify: {
            type: 'boolean',
            description: 'true = 有需要用户知道或处理的问题，送到主对话由主对话处理；false = 没事，不找人。',
          },
          summary: {
            type: 'string',
            description: '一两句结论，写进执行记录；notify 为 true 时也是送到主对话的正文。',
          },
        },
        required: ['notify', 'summary'],
      },
    },
  ];
}

function safeEqualToken(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

interface BridgeSession {
  token: string;
  context: AcpBridgeSessionContext;
  issuedAt: number;
  expiresAt: number;
}

interface BridgeToken {
  context: AcpBridgeSessionContext;
  expiresAt: number;
}

export class AcpPlatformBridge {
  private readonly stdioScriptPath = fileURLToPath(new URL('./acp-mcp-stdio.mjs', import.meta.url));
  private readonly allTools = buildToolDefinitions();
  private readonly sessionsByConversation = new Map<string, BridgeSession>();
  private readonly tokensByValue = new Map<string, BridgeToken>();
  /** 正在进行的那一轮的中止信号：等审批时跟着一起收（否则用户点了停止，卡片还挂着等到超时）。 */
  private readonly turnAborts = new Map<string, AbortSignal>();
  private readonly turnAbortListeners = new Map<string, { signal: AbortSignal; listener: () => void }>();
  /** 桥接层托管的远程命令（按 conversationId 严格隔离）。 */
  private readonly remoteJobs = new Map<string, HostedRemoteBashJob>();
  /** 当前活跃轮次的空闲超时控制器：桥接调用或等待审批期间暂停外部 CLI 空闲倒计时。 */
  private readonly turnActivity = new Map<string, AcpTurnActivityControl>();
  private server: http.Server | undefined;
  private startPromise: Promise<string> | undefined;

  constructor(
    private readonly getServices: () => PluginServices | undefined,
    private readonly options: AcpPlatformBridgeOptions = {},
  ) {}

  private get tokenTtlMs(): number {
    return Math.max(50, this.options.tokenTtlMs ?? BRIDGE_TOKEN_TTL_MS);
  }

  private get tokenRotateAfterMs(): number {
    return this.tokenTtlMs / 2;
  }

  private get remoteSyncWaitMs(): number {
    return Math.max(10, this.options.remoteSyncWaitMs ?? DEFAULT_REMOTE_SYNC_WAIT_MS);
  }

  private ensureListening(): Promise<string> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.once('error', (err) => {
        if (this.server === server) this.server = undefined;
        this.startPromise = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        server.unref?.();
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          this.startPromise = undefined;
          reject(new Error('Failed to bind ACP platform MCP bridge'));
          return;
        }
        this.server = server;
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    return this.startPromise;
  }

  async getOrCreateSessionServer(context: AcpBridgeSessionContext): Promise<McpServerStdio> {
    const baseUrl = await this.ensureListening();
    const existing = this.sessionsByConversation.get(context.conversationId);
    if (existing && Date.now() - existing.issuedAt < this.tokenRotateAfterMs) {
      this.sessionsByConversation.delete(context.conversationId);
      existing.context = { ...context };
      this.sessionsByConversation.set(context.conversationId, existing);
      // 只刷新上下文，不动 `expiresAt`：老 token 照旧到期，不因热会话续命。
      this.tokensByValue.set(existing.token, { context: existing.context, expiresAt: existing.expiresAt });
      return this.sessionServerSpec(baseUrl, existing.token);
    }

    const session = this.issueToken(context, existing);
    while (this.sessionsByConversation.size > MAX_BRIDGE_SESSIONS) {
      const oldest = this.sessionsByConversation.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.sessionsByConversation.get(oldest);
      this.sessionsByConversation.delete(oldest);
      if (evicted) this.tokensByValue.delete(evicted.token);
    }

    return this.sessionServerSpec(baseUrl, session.token);
  }

  /**
   * 发一枚新 token。被轮换的旧 token 保留到它自己的 `expiresAt`：热会话里可能还有 MCP 子进程拿着它。
   */
  private issueToken(context: AcpBridgeSessionContext, previous?: BridgeSession): BridgeSession {
    const now = Date.now();
    const token = crypto.randomBytes(32).toString('hex');
    const session: BridgeSession = {
      token,
      context: { ...context },
      issuedAt: now,
      expiresAt: now + this.tokenTtlMs,
    };
    if (previous) {
      this.tokensByValue.set(previous.token, {
        context: previous.context,
        expiresAt: Math.min(previous.expiresAt, now + this.tokenTtlMs),
      });
    }
    this.tokensByValue.set(token, { context: session.context, expiresAt: session.expiresAt });
    this.sessionsByConversation.set(context.conversationId, session);
    return session;
  }

  private sessionServerSpec(baseUrl: string, token: string): McpServerStdio {
    return {
      name: 'pibot-platform',
      command: process.execPath,
      args: [this.stdioScriptPath],
      env: [
        { name: 'PI_BOT_ACP_MCP_URL', value: baseUrl },
        { name: 'PI_BOT_ACP_MCP_TOKEN', value: token },
      ],
    };
  }

  /**
   * 把这一轮的中止信号登记进来：等审批时用它收尾（`cancel_subagent` / 停止按钮 / 重置会话都会 abort）。
   * 同一会话同时只有一轮在跑，所以一个槽位就够。
   */
  trackTurnAbort(conversationId: string, signal: AbortSignal): void {
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev) {
      prev.signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    this.turnAborts.set(conversationId, signal);
    const listener = () => {
      this.cancelJobsForConversation(conversationId);
    };
    if (signal.aborted) {
      listener();
    } else {
      signal.addEventListener('abort', listener, { once: true });
      this.turnAbortListeners.set(conversationId, { signal, listener });
    }
  }

  clearTurnAbort(conversationId: string, signal: AbortSignal): void {
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev && prev.signal === signal) {
      signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    if (this.turnAborts.get(conversationId) === signal) this.turnAborts.delete(conversationId);
  }

  /** Register idle-timeout controls for an active turn so bridge execution pauses the CLI idle clock. */
  trackTurnActivity(conversationId: string, control: AcpTurnActivityControl): () => void {
    this.turnActivity.set(conversationId, control);
    return () => {
      if (this.turnActivity.get(conversationId) === control) {
        this.turnActivity.delete(conversationId);
      }
    };
  }

  revokeConversation(conversationId: string): void {
    const existing = this.sessionsByConversation.get(conversationId);
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev) {
      prev.signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    this.turnAborts.delete(conversationId);
    this.cancelJobsForConversation(conversationId);
    for (const [jobId, job] of this.remoteJobs.entries()) {
      if (job.conversationId === conversationId && job.finalResult) {
        this.remoteJobs.delete(jobId);
      }
    }
    this.turnActivity.delete(conversationId);
    if (!existing) return;
    this.sessionsByConversation.delete(conversationId);
    this.tokensByValue.delete(existing.token);
  }

  async dispose(): Promise<void> {
    for (const { signal, listener } of this.turnAbortListeners.values()) {
      signal.removeEventListener('abort', listener);
    }
    this.turnAbortListeners.clear();
    this.sessionsByConversation.clear();
    this.tokensByValue.clear();
    this.turnAborts.clear();
    for (const job of this.remoteJobs.values()) {
      if (!job.finalResult) {
        this.abortRemoteJob(this.getServices(), job);
      }
    }
    this.remoteJobs.clear();
    this.turnActivity.clear();
    this.startPromise = undefined;
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private authenticate(req: http.IncomingMessage): AcpBridgeSessionContext | undefined {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return undefined;
    const supplied = auth.slice('Bearer '.length).trim();
    if (!supplied) return undefined;
    const now = Date.now();
    for (const [expectedToken, entry] of this.tokensByValue.entries()) {
      if (entry.expiresAt <= now) {
        this.tokensByValue.delete(expectedToken);
        continue;
      }
      if (safeEqualToken(supplied, expectedToken)) {
        return entry.context;
      }
    }
    return undefined;
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    const context = this.authenticate(req);
    if (!context) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      const body = await readJsonBody(req);
      const urlPath = (req.url || '').split('?')[0];
      if (urlPath === '/tools/list') {
        this.turnActivity.get(context.conversationId)?.touch();
        const allowed = allowedToolsForKind(context.sessionKind);
        writeJson(res, 200, {
          tools: this.allTools.filter((tool) => allowed.has(tool.name)),
        });
        return;
      }
      if (urlPath === '/tools/call') {
        const toolName = typeof body.name === 'string' ? body.name : '';
        const args =
          body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        const activity = this.turnActivity.get(context.conversationId);
        activity?.beginHold();
        try {
          const result = await this.executeTool(context, toolName, args);
          writeJson(res, 200, result);
        } finally {
          activity?.endHold();
        }
        return;
      }
      writeJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      log.warn('ACP MCP bridge request failed:', error);
      writeJson(res, status, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async executeTool(
    context: AcpBridgeSessionContext,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const services = this.getServices();
    if (!services) {
      return { text: 'Error: 平台服务尚未就绪', isError: true };
    }
    const bot = services.store.getBot(context.botId);
    if (!bot) {
      return { text: `Error: Bot ${context.botId} 不存在`, isError: true };
    }

    const allowed = allowedToolsForKind(context.sessionKind);
    if (!allowed.has(toolName)) {
      if (toolName === 'assign_task') {
        return {
          text:
            context.sessionKind === 'subagent'
              ? SUBAGENT_ASSIGN_REFUSAL
              : context.sessionKind === 'routine'
                ? ROUTINE_ASSIGN_REFUSAL_TEXT
                : ASSIGNMENT_ASSIGN_REFUSAL,
          isError: true,
        };
      }
      if (toolName === 'message_task') {
        return {
          text:
            context.sessionKind === 'subagent'
              ? SUBAGENT_MESSAGE_TASK_REFUSAL
              : context.sessionKind === 'routine'
                ? ROUTINE_MESSAGE_TASK_REFUSAL_TEXT
                : ASSIGNMENT_MESSAGE_TASK_REFUSAL,
          isError: true,
        };
      }
      if (toolName === 'send_message') {
        return {
          text:
            context.sessionKind === 'subagent'
              ? SUBAGENT_SEND_MESSAGE_REFUSAL
              : context.sessionKind === 'routine'
                ? ROUTINE_SEND_MESSAGE_REFUSAL_TEXT
                : ASSIGNMENT_SEND_MESSAGE_REFUSAL,
          isError: true,
        };
      }
      if (toolName === 'spawn_subagent') {
        return {
          text:
            context.sessionKind === 'subagent'
              ? SUBAGENT_SPAWN_REFUSAL
              : context.sessionKind === 'routine'
                ? ROUTINE_SPAWN_REFUSAL_TEXT
                : ASSIGNMENT_SPAWN_REFUSAL,
          isError: true,
        };
      }
      if (ROUTINE_WRITE_TOOL_NAMES.has(toolName)) {
        return {
          text:
            context.sessionKind === 'routine'
              ? ROUTINE_WORKER_REFUSAL
              : '当前会话不能修改或触发定时任务，请在主对话中操作。',
          isError: true,
        };
      }
      if (toolName === 'routine_complete') {
        return {
          text: NON_ROUTINE_COMPLETE_REFUSAL,
          isError: true,
        };
      }
      return {
        text: `Error: 当前会话（${context.sessionKind}）不支持调用工具 ${toolName}`,
        isError: true,
      };
    }

    switch (toolName) {
      case 'memory':
        return await this.runMemoryTool(services, bot, context.conversationId, args);
      case 'memory_files':
        return this.runMemoryFilesTool(services, bot, context.conversationId, args);
      case 'memory_search':
        return await this.runMemorySearchTool(services, context.conversationId, args);
      case 'send_file':
        return await this.runSendFileTool(services, bot, context.conversationId, args);
      case 'env_list':
        return { text: formatEnvListText() };
      case 'remote_bash':
        return await this.runRemoteBashTool(services, context, args);
      case 'list_bots':
        return this.runListBotsTool(services, bot.id);
      case 'list_tasks':
        return this.runListTasksTool(services, bot.id, args);
      case 'send_message':
        return await this.runSendMessageTool(services, bot.id, context.conversationId, args);
      case 'assign_task':
        return await this.runAssignTaskTool(services, context.conversationId, args);
      case 'message_task':
        return await this.runMessageTaskTool(services, bot.id, context.conversationId, args);
      case 'cancel_task':
        return await this.runCancelTaskTool(services, bot.id, args);
      case 'report_to_user':
        return await this.runReportToUserTool(services, bot.id, context.conversationId, args);
      case 'spawn_subagent':
        return await this.runSpawnSubagentTool(services, context.conversationId, args);
      case 'cancel_subagent':
        return await this.runCancelSubagentTool(services, bot.id, args);
      case 'routine_list':
        return this.runRoutineListTool(services, bot);
      case 'routine_create':
        return await this.runRoutineCreateTool(services, bot, args);
      case 'routine_update':
        return await this.runRoutineUpdateTool(services, bot, args);
      case 'routine_pause':
        return await this.runRoutinePauseTool(services, bot, args);
      case 'routine_resume':
        return await this.runRoutineResumeTool(services, bot, args);
      case 'routine_delete':
        return await this.runRoutineDeleteTool(services, bot, args);
      case 'routine_run_now':
        return await this.runRoutineRunNowTool(services, bot, args);
      case 'routine_cancel_run':
        return await this.runRoutineCancelRunTool(services, bot, args);
      case 'routine_history':
        return this.runRoutineHistoryTool(services, bot, args);
      case 'routine_complete':
        return this.runRoutineCompleteTool(context.conversationId, args);
      default:
        return { text: `Error: 未知工具 ${toolName}`, isError: true };
    }
  }

  private async runMemoryTool(
    services: PluginServices,
    bot: BotConfig,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const scope = (typeof args.scope === 'string' && args.scope ? args.scope : 'bot') as MemoryScope;
    if (!SCOPES.has(scope)) {
      return { text: `Error: 未知作用域 ${scope}（user | bot）`, isError: true };
    }
    const action = (typeof args.action === 'string' && args.action ? args.action : 'view').toLowerCase();
    const oldText = typeof args.oldText === 'string' ? args.oldText : '';
    const content = typeof args.content === 'string' ? args.content : '';
    let op: MemoryOp;
    if (action === 'view') op = { action: 'view' };
    else if (action === 'add') op = { action: 'add', content };
    else if (action === 'replace') op = { action: 'replace', oldText, content };
    else if (action === 'remove') op = { action: 'remove', oldText };
    else {
      return { text: `Error: 未知 action ${action}（view | add | replace | remove）`, isError: true };
    }

    const result = services.memory.apply(scope, op, bot, {
      botId: bot.id,
      conversationId,
      source: 'tool',
      userText:
        action === 'add' || action === 'replace'
          ? await services.lastUserMessage(conversationId)
          : undefined,
    });
    return {
      text: `${result.ok ? '' : '✗ '}${result.message}\n\n${renderUsage(result.view)}`,
      isError: !result.ok,
    };
  }

  private runMemoryFilesTool(
    services: PluginServices,
    bot: BotConfig,
    conversationId: string,
    args: Record<string, unknown>,
  ): BridgeToolResult {
    const scope = (typeof args.scope === 'string' && args.scope ? args.scope : 'bot') as MemoryScope;
    if (!SCOPES.has(scope)) {
      return { text: `Error: 未知作用域 ${scope}（user | bot）`, isError: true };
    }
    const actor = { botId: bot.id, conversationId, source: 'tool' as const };
    const name = typeof args.path === 'string' ? args.path : '';
    const command = (typeof args.command === 'string' && args.command ? args.command : 'view').toLowerCase();
    if (!name) return { text: 'Error: path 必填', isError: true };

    if (command === 'view') {
      const text = services.memory.readTopic(scope, name, bot);
      return { text: text || `(${name} 不存在或为空)` };
    }
    if (command === 'create') {
      if (services.memory.readTopic(scope, name, bot)) {
        return { text: `Error: ${name} 已存在，请用 str_replace 或 insert`, isError: true };
      }
      const result = services.memory.writeTopic(scope, name, typeof args.fileText === 'string' ? args.fileText : '', bot, actor);
      return { text: result.message, isError: !result.ok };
    }
    if (command === 'str_replace') {
      const current = services.memory.readTopic(scope, name, bot);
      const from = typeof args.oldText === 'string' ? args.oldText : '';
      const to = typeof args.newText === 'string' ? args.newText : '';
      if (!current.includes(from)) {
        return {
          text: `Error: ${name} 中没有找到要替换的片段（先用 command="view" 核对原文，确认 oldText 精确匹配）`,
          isError: true,
        };
      }
      const result = services.memory.writeTopic(scope, name, current.replace(from, to), bot, actor);
      return { text: result.message, isError: !result.ok };
    }
    if (command === 'insert') {
      const current = services.memory.readTopic(scope, name, bot);
      const lines = current.split('\n');
      const at = Math.max(0, Math.min(Number(args.insertLine ?? '0') || 0, lines.length));
      lines.splice(at, 0, typeof args.newText === 'string' ? args.newText : '');
      const result = services.memory.writeTopic(scope, name, lines.join('\n'), bot, actor);
      return { text: result.message, isError: !result.ok };
    }
    if (command === 'delete') {
      const result = services.memory.deleteTopic(scope, name, bot, actor);
      return { text: result.message, isError: !result.ok };
    }
    if (command === 'rename') {
      const current = services.memory.readTopic(scope, name, bot);
      const next = typeof args.newPath === 'string' ? args.newPath : '';
      if (!next) return { text: 'Error: newPath 必填', isError: true };
      const written = services.memory.writeTopic(scope, next, current, bot, actor);
      if (!written.ok) return { text: written.message, isError: true };
      const removed = services.memory.deleteTopic(scope, name, bot, actor);
      return {
        text: `已重命名为 ${next}${removed.ok ? '' : `（旧文件删除失败：${removed.message}）`}`,
      };
    }
    return { text: `Error: 未知 command ${command}`, isError: true };
  }

  private async runMemorySearchTool(
    services: PluginServices,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const scope = args.scope === 'conversations' || args.scope === 'memory' ? args.scope : 'all';
    const since = parseSince(args.since);
    if (since === 'invalid') {
      return {
        text: `Error: 无法解析 since「${String(args.since)}」，请用 ISO 日期（2025-01-31）或毫秒时间戳。`,
        isError: true,
      };
    }
    const text = await services.searchMemory({
      conversationId,
      query: typeof args.query === 'string' ? args.query : '',
      scope,
      limit: Number(args.limit ?? '8') || 8,
      since,
      via: 'tool',
    });
    return { text };
  }

  private async runSendFileTool(
    services: PluginServices,
    bot: BotConfig,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.sendFile({
      botId: bot.id,
      conversationId,
      rawPath: typeof args.path === 'string' ? args.path.trim() : '',
      caption: typeof args.caption === 'string' ? args.caption : undefined,
      // 相对路径跟着外部智能体的 cwd 走（它刚写下的文件就在那儿），否则按工作区。
      ...(this.acpSendFileRoot(bot) ? { root: this.acpSendFileRoot(bot)! } : {}),
    });
    return { text: result.message, isError: !result.ok };
  }

  /**
   * `send_file` 相对路径的根（P2）：`acpAgents[<id>].cwd` 与智能体自己的 cwd 一致；没配就用工作区。
   *
   * 配到平台数据目录里就退回工作区：那里的 cwd 只可能是本 Bot 自己的工作区（direct-chat 那一层已经拦掉了别的），
   * 两个值本来就一样；真配成 `secrets/`、`bots/`、`runtime.db` 所在目录的，也不该因为一句“投递文件”被读到底。
   */
  private acpSendFileRoot(bot: BotConfig): string | undefined {
    const agentId = bot.acpAgentId?.trim();
    if (!agentId) return undefined;
    const configured = loadAcpConfig(this.options.acpConfigPath).acpAgents?.[agentId]?.cwd?.trim();
    if (!configured) return undefined;
    const resolved = path.resolve(configured);
    const dataRoot = path.resolve(PATHS.data);
    const withSep = dataRoot.endsWith(path.sep) ? dataRoot : `${dataRoot}${path.sep}`;
    if (resolved === dataRoot || resolved.startsWith(withSep)) {
      log.warn('ACP cwd points inside the platform data directory; send_file falls back to the bot workspace');
      return undefined;
    }
    return resolved;
  }

  /**
   * `remote_bash` 走平台同一条评价链（`evaluateCall`）：`allow` 直接跑，`deny` 拒，`ask` 弹审批卡并等回执。
   *
   * 原生工具里这一步由 `plugins/security.ts` 的 `beforeTool` 钩子完成；桥里的调用来自外部 ACP 智能体，不走那条钩子，
   * 所以在这里手接一遍：同一个 `evaluateCall`（全局策略 + Bot 覆盖 + 风险分类器）、同一个审批队列。
   * 审批回传：`deferApproval` 建卡后轮询库里那行（UI 用 `POST /api/approvals/:id` 落定），超过等待窗口就按拒绝处理
   * 并撤回卡片——宁可不跑，也不留一条“先跑着、再审”的旁路。
   */
  private async runRemoteBashTool(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
    if (jobId) {
      const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'wait';
      return await this.handleRemoteBashJobAction(services, context, jobId, action);
    }

    const machine = typeof args.machine === 'string' ? args.machine.trim() : '';
    const command = typeof args.command === 'string' ? args.command : '';
    if (!machine) {
      return { text: 'Error: machine 必填（请先用 env_list 查看可用远程机器 ID）', isError: true };
    }
    if (!command.trim()) {
      return { text: 'Error: command 必填', isError: true };
    }
    if (
      args.timeout !== undefined &&
      (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0)
    ) {
      return { text: `timeout 需要是正的秒数，收到 ${args.timeout}`, isError: true };
    }
    // 先确认机器存在且未停用：审批卡不该为一条注定失败的调用弹给用户。
    try {
      resolveRemoteEnvironment(machine);
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }

    const verdict = await services.evaluateCall({
      conversationId: context.conversationId,
      taskId: '',
      tool: 'remote_bash',
      args,
    });
    if (verdict.decision === 'deny') {
      return {
        text: verdict.refused ?? `策略禁止该操作（${verdict.capability}）：${verdict.reason}`,
        isError: true,
      };
    }

    const job = this.launchRemoteBashJob(services, context, machine, command, verdict, args);
    return await this.awaitRemoteBashWindow(job);
  }

  private launchRemoteBashJob(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    machine: string,
    command: string,
    verdict: { decision: string; capability: string; reason: string },
    args: Record<string, unknown>,
  ): HostedRemoteBashJob {
    this.pruneRemoteJobs(context.conversationId);
    const id = `rj_${crypto.randomBytes(6).toString('hex')}`;
    const abortController = new AbortController();
    let resolveDone!: (result: BridgeToolResult) => void;
    const donePromise = new Promise<BridgeToolResult>((resolve) => {
      resolveDone = resolve;
    });

    const job: HostedRemoteBashJob = {
      id,
      conversationId: context.conversationId,
      botId: context.botId,
      machine,
      command,
      createdAt: Date.now(),
      abortController,
      phase: verdict.decision === 'ask' ? 'waiting_approval' : 'running',
      liveTail: '',
      donePromise,
      waiters: new Set(),
    };
    this.remoteJobs.set(id, job);

    const finish = (phase: 'completed' | 'cancelled', result: BridgeToolResult) => {
      if (job.finalResult) return;
      job.phase = phase;
      job.finishedAt = Date.now();
      job.finalResult = result;
      for (const wake of job.waiters) wake();
      job.waiters.clear();
      resolveDone(result);
      this.pruneRemoteJobs(context.conversationId);
    };

    void (async () => {
      try {
        if (verdict.decision === 'ask') {
          const gate = await this.awaitRemoteApproval(
            services,
            context,
            verdict,
            args,
            abortController.signal,
          );
          if (gate.status !== 'approved') {
            finish(abortController.signal.aborted ? 'cancelled' : 'completed', {
              text: gate.message,
              isError: true,
            });
            return;
          }
        }

        if (abortController.signal.aborted) {
          finish('cancelled', { text: '远程命令已取消，未执行。', isError: true });
          return;
        }

        job.phase = 'running';
        const execCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);
        const execPromise = executeRemoteBash({
          services,
          conversationId: context.conversationId,
          machine,
          command,
          timeout: args.timeout as number | undefined,
          ctx: execCtx,
          onOutput: (chunk) => {
            job.liveTail = appendBoundedTail(job.liveTail, chunk);
          },
        });
        execPromise.catch(() => {});

        const res = await awaitWithContext(execPromise, execCtx);
        if (abortController.signal.aborted) {
          finish('cancelled', {
            text: `后台远程任务 ${job.id} 已取消，已尝试终止远端进程组。`,
            isError: true,
          });
          return;
        }

        // 执行后留一行审计：与原生工具同一个 capability，额外记下发到哪台机器、放行方式。
        services.db.audit({
          botId: context.botId,
          conversationId: context.conversationId,
          tool: 'remote_bash',
          capability: verdict.capability,
          decision: 'allow',
          detail: `${verdict.decision === 'ask' ? '审批后执行' : '策略放行'}：[ssh:${machine}] ${command.slice(0, 120)}`,
        });
        finish('completed', res);
      } catch (error) {
        if (abortController.signal.aborted) {
          finish('cancelled', {
            text: `后台远程任务 ${job.id} 已取消，已尝试终止远端进程组。`,
            isError: true,
          });
          return;
        }
        finish('completed', {
          text: error instanceof Error ? error.message : String(error),
          isError: true,
        });
      }
    })();

    return job;
  }

  private async handleRemoteBashJobAction(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    jobId: string,
    action: string,
  ): Promise<BridgeToolResult> {
    this.pruneRemoteJobs(context.conversationId);
    const job = this.remoteJobs.get(jobId);
    if (!job || job.conversationId !== context.conversationId) {
      return {
        text: `Error: 未找到属于当前会话的后台远程任务 "${jobId}"（可能已完成过久被清理或会话已重置）。`,
        isError: true,
      };
    }

    if (action === 'status') {
      return job.finalResult ?? this.formatRemoteJobProgress(job);
    }
    if (action === 'wait') {
      return await this.awaitRemoteBashWindow(job);
    }
    if (action === 'cancel') {
      if (job.finalResult) {
        return {
          text: `后台远程任务 ${job.id} 已结束（状态: ${job.phase}），无需再取消。\n\n${job.finalResult.text}`,
          ...(job.finalResult.isError ? { isError: true } : {}),
        };
      }
      this.abortRemoteJob(services, job);
      await Promise.race([job.donePromise, delayWithSignals(300)]);
      return {
        text: `已取消后台远程任务 ${job.id}（已通知终止远端进程组并撤回未审批卡片）。`,
      };
    }
    return {
      text: `Error: 不支持的 action="${action}"（仅支持 wait / status / cancel）。`,
      isError: true,
    };
  }

  private async awaitRemoteBashWindow(job: HostedRemoteBashJob): Promise<BridgeToolResult> {
    if (job.finalResult) return job.finalResult;
    const waitMs = this.remoteSyncWaitMs;
    const turnSignal = this.turnAborts.get(job.conversationId);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(done);
        turnSignal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      job.waiters.add(done);
      if (job.finalResult || turnSignal?.aborted) {
        done();
        return;
      }
      turnSignal?.addEventListener('abort', done, { once: true });
    });
    if (turnSignal?.aborted || job.abortController.signal.aborted) {
      await Promise.race([job.donePromise, delayWithSignals(100)]);
      return job.finalResult ?? { text: `后台远程任务 ${job.id} 已中止。`, isError: true };
    }
    return job.finalResult ?? this.formatRemoteJobProgress(job);
  }

  private formatRemoteJobProgress(job: HostedRemoteBashJob): BridgeToolResult {
    const elapsedSec = Math.max(1, Math.round((Date.now() - job.createdAt) / 1000));
    const syncSec = Math.max(1, Math.round(this.remoteSyncWaitMs / 1000));
    if (job.phase === 'waiting_approval') {
      return {
        text: [
          '[remote_bash 后台托管中]',
          `- jobId: ${job.id}`,
          `- 状态: waiting_approval（等待用户审批，已等待约 ${elapsedSec} 秒）`,
          `- 机器: ${job.machine}`,
          `- 说明: 为避免触发外部会话 3 分钟单次 MCP 超时（当前单次等待上限 ${syncSec} 秒），审批卡仍在后台有效等待中；请调用 remote_bash({ jobId: "${job.id}", action: "wait" }) 继续等待用户确认并拿到执行结果，或用 action: "cancel" 取消。`,
        ].join('\n'),
      };
    }
    const lines = [
      '[remote_bash 后台托管中]',
      `- jobId: ${job.id}`,
      `- 状态: running（远端命令仍在执行，已持续约 ${elapsedSec} 秒）`,
      `- 机器: ${job.machine}`,
      `- 说明: 为避免触发外部会话 3 分钟单次 MCP 超时（当前单次等待上限 ${syncSec} 秒），远端命令保持在进程组托管运行未中断；如需拿到完整输出，请调用 remote_bash({ jobId: "${job.id}", action: "wait" }) 接力等待下一个窗口，或用 action: "status" / "cancel"。`,
    ];
    if (job.liveTail) {
      lines.push(
        '',
        wrapExternal(job.liveTail, {
          source: 'remote_bash',
          attrs: { machine: job.machine, command: job.command },
        }),
      );
    }
    return { text: lines.join('\n') };
  }

  private abortRemoteJob(services: PluginServices | undefined, job: HostedRemoteBashJob): void {
    if (job.finalResult) return;
    const wasWaitingApproval = job.phase === 'waiting_approval';
    if (!job.abortController.signal.aborted) {
      job.abortController.abort();
    }
    if (wasWaitingApproval && services) {
      this.releaseApprovals(services, job.conversationId);
    }
  }

  private cancelJobsForConversation(conversationId: string): void {
    const services = this.getServices();
    for (const job of this.remoteJobs.values()) {
      if (job.conversationId === conversationId && !job.finalResult) {
        this.abortRemoteJob(services, job);
      }
    }
  }

  private pruneRemoteJobs(conversationId: string): void {
    const now = Date.now();
    const completedForConv: HostedRemoteBashJob[] = [];
    for (const [jobId, job] of this.remoteJobs.entries()) {
      if (!job.finalResult || job.finishedAt === undefined) continue;
      if (now - job.finishedAt > COMPLETED_REMOTE_JOB_TTL_MS) {
        this.remoteJobs.delete(jobId);
        continue;
      }
      if (job.conversationId === conversationId) {
        completedForConv.push(job);
      }
    }
    if (completedForConv.length > MAX_COMPLETED_REMOTE_JOBS_PER_CONV) {
      completedForConv.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      const excess = completedForConv.length - MAX_COMPLETED_REMOTE_JOBS_PER_CONV;
      for (let i = 0; i < excess; i += 1) {
        this.remoteJobs.delete(completedForConv[i]!.id);
      }
    }
  }

  /** 审批卡创建 + 等回执；每一条失败路径都是“不执行”。 */
  private async awaitRemoteApproval(
    services: PluginServices,
    context: AcpBridgeSessionContext,
    verdict: { capability: string; reason: string },
    args: Record<string, unknown>,
    jobAbortSignal?: AbortSignal,
  ): Promise<{ status: 'approved' } | { status: 'refused'; message: string }> {
    const request = {
      conversationId: context.conversationId,
      taskId: '',
      tool: 'remote_bash',
      capability: verdict.capability,
      args,
      reason: verdict.reason,
    };
    const deferred = services.deferApproval
      ? await services.deferApproval(request)
      : (await services.requestApproval(request))
        ? ({ status: 'approved' } as const)
        : undefined;
    if (!deferred) {
      return {
        status: 'refused',
        message:
          '策略要求这条远程命令先经人确认，但当前会话没有可回传的审批通道，命令没有执行。请在主对话里由用户决定（或先把安全策略调松）。',
      };
    }
    if (deferred.status === 'approved') return { status: 'approved' };

    const approval = deferred.approval;
    const decision = await this.waitForApproval(
      services,
      context.conversationId,
      approval.id,
      jobAbortSignal,
    );
    if (decision === 'allowed') return { status: 'approved' };
    if (decision === 'denied') {
      return {
        status: 'refused',
        message: `用户拒绝了这次远程命令（${approval.capability}），命令没有执行。不要重试同一条命令，把要做什么写进回复里问用户。`,
      };
    }
    if (decision === 'aborted') {
      return { status: 'refused', message: '本轮已中止，等待审批的远程命令没有执行。' };
    }
    const minutes = Math.max(1, Math.round((this.options.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS) / 60_000));
    return {
      status: 'refused',
      message: `等待用户审批超过 ${minutes} 分钟，远程命令没有执行；审批卡已撤回。要跑就重新发起，等用户在场时确认。`,
    };
  }

  private async waitForApproval(
    services: PluginServices,
    conversationId: string,
    approvalId: string,
    jobAbortSignal?: AbortSignal,
  ): Promise<'allowed' | 'denied' | 'aborted' | 'timeout'> {
    const waitMs = Math.max(1, this.options.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const signal = this.turnAborts.get(conversationId);
      if (signal?.aborted || jobAbortSignal?.aborted) {
        this.releaseApprovals(services, conversationId);
        return 'aborted';
      }
      const row = services.db.getApproval(approvalId);
      if (!row) return 'denied';
      if (row.status === 'allowed') return 'allowed';
      if (row.status === 'denied' || row.status === 'expired') return 'denied';
      if (Date.now() >= deadline) {
        this.releaseApprovals(services, conversationId);
        return 'timeout';
      }
      await delayWithSignals(ACP_APPROVAL_POLL_MS, signal, jobAbortSignal);
    }
  }

  /** 撤回这个会话里还挂着的审批卡（超时 / 中止）：之后再点“批准”是 409，而不是一条没人等的放行。 */
  private releaseApprovals(services: PluginServices, conversationId: string): void {
    try {
      const released = services.db.releasePendingApprovalsForConversation(conversationId);
      for (const row of released) {
        services.events.publish({ type: 'approval_resolved', data: { id: row.id, status: row.status } });
      }
    } catch (error) {
      log.warn(`releasing pending approvals of ${conversationId} failed:`, error);
    }
  }

  private runListBotsTool(services: PluginServices, currentBotId: string): BridgeToolResult {
    const bots = services.store.listBots();
    if (bots.length === 0) return { text: '(没有其他 Bot)' };
    const lines = bots.map((b) => {
      const tags = [
        b.id === currentBotId ? '当前' : '',
        b.acpAgentId ? `ACP:${b.acpAgentId}` : '',
      ].filter(Boolean);
      const tagStr = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
      return `- ${b.id}（${b.name}${b.title ? ` · ${b.title}` : ''}）${tagStr}`;
    });
    return { text: lines.join('\n') };
  }

  private runListTasksTool(
    services: PluginServices,
    botId: string,
    args: Record<string, unknown>,
  ): BridgeToolResult {
    if (args.scope !== undefined) {
      return {
        text: 'scope 参数已移除：要查别人的任务请用 botId 显式指定 Bot id；省略 botId 只列自己的。',
        isError: true,
      };
    }
    const targetBotId = (typeof args.botId === 'string' ? args.botId.trim() : '') || botId;
    const tasks = services.listTasks({
      botId: targetBotId,
      status: (typeof args.status === 'string' && args.status ? args.status : undefined) as never,
    });
    if (tasks.length === 0) return { text: '(没有任务)' };
    const text = tasks
      .slice(0, 30)
      .map(
        (task) =>
          `#${task.id} [${task.status}] ${task.title}\n  ${task.fromBotId} → ${task.toBotId} · ${new Date(task.createdAt).toLocaleString()}${
            task.progress ? `\n  进度: ${task.progress}` : ''
          }${task.error ? `\n  错误: ${task.error}` : ''}`,
      )
      .join('\n');
    return { text };
  }

  private async runSendMessageTool(
    services: PluginServices,
    fromBotId: string,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.sendBotMessage({
      fromBotId,
      toBotId: typeof args.to === 'string' ? args.to.trim() : '',
      text: typeof args.text === 'string' ? args.text.trim() : '',
      mode: args.mode === 'steer' ? 'steer' : 'followUp',
      fromConversationId: conversationId,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runAssignTaskTool(
    services: PluginServices,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.assignTask({
      fromConversationId: conversationId,
      toBotId: typeof args.to === 'string' ? args.to.trim() : '',
      title: typeof args.title === 'string' ? args.title.trim() : '',
      spec: typeof args.spec === 'string' ? args.spec.trim() : '',
      priority: args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal',
      fromTool: true,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runMessageTaskTool(
    services: PluginServices,
    fromBotId: string,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const mode = args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'steer';
    const result = await services.messageTask({
      taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
      text: typeof args.text === 'string' ? args.text.trim() : '',
      mode,
      fromBotId,
      fromConversationId: conversationId,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runCancelTaskTool(
    services: PluginServices,
    fromBotId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.cancelTask({
      taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
      reason: typeof args.reason === 'string' ? args.reason.trim() : '',
      fromBotId,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runReportToUserTool(
    services: PluginServices,
    fromBotId: string,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.reportToUser({
      fromBotId,
      conversationId,
      text: typeof args.text === 'string' ? args.text : '',
      kind: (typeof args.kind === 'string' && args.kind ? args.kind : 'progress') as never,
      options: Array.isArray(args.options) ? (args.options as never) : undefined,
      multiSelect: typeof args.multiSelect === 'boolean' ? args.multiSelect : undefined,
      questions: Array.isArray(args.questions) ? (args.questions as never) : undefined,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runSpawnSubagentTool(
    services: PluginServices,
    conversationId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.spawnSubagent({
      conversationId,
      spec: typeof args.spec === 'string' ? args.spec.trim() : '',
      title: typeof args.title === 'string' ? args.title : undefined,
      done: typeof args.done === 'string' ? args.done : undefined,
      continueId: typeof args.continueId === 'string' ? args.continueId : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
      thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
    });
    return { text: result.message, isError: !result.ok };
  }

  private async runCancelSubagentTool(
    services: PluginServices,
    fromBotId: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await services.cancelSubagent({
      runId: typeof args.runId === 'string' ? args.runId.trim() : '',
      reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined,
      fromBotId,
    });
    return { text: result.message, isError: !result.ok };
  }

  private runRoutineListTool(services: PluginServices, bot: BotConfig): BridgeToolResult {
    const list = services.listScheduledTasks(bot.id);
    if (list.length === 0) {
      return { text: `当前 Bot（${bot.name}）还没有任何定时任务。` };
    }
    return {
      text: `当前 Bot（${bot.name}）共有 ${list.length} 个定时任务：\n\n${list.map(formatScheduleLine).join('\n\n')}`,
    };
  }

  private async runRoutineCreateTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const context = args.context === 'fresh' || args.context === 'continue' ? (args.context as ScheduledContext) : undefined;
    const deliver = scheduledDeliveryOf(typeof args.deliver === 'string' ? args.deliver : undefined);
    const res = await services.createScheduledTask({
      botId: bot.id,
      title: typeof args.title === 'string' ? args.title : '',
      prompt: typeof args.prompt === 'string' ? args.prompt : '',
      kind: typeof args.kind === 'string' ? args.kind : undefined,
      cronExpr: typeof args.cronExpr === 'string' ? args.cronExpr : undefined,
      every: typeof args.every === 'string' ? args.every : undefined,
      at: typeof args.at === 'string' ? args.at : undefined,
      timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
      enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
      deleteAfterRun: typeof args.deleteAfterRun === 'boolean' ? args.deleteAfterRun : undefined,
      ...(context ? { context } : {}),
      ...(deliver ? { deliver } : {}),
      createdBy: 'bot',
    });
    if (res.ok === false) {
      return { text: `创建定时任务失败：${res.message}`, isError: true };
    }
    const s = res.schedule;
    return {
      text:
        `已创建定时任务「${s.title}」（ID: \`${s.id}\`）：\n` +
        `- 计划：${s.scheduleSummary}（时区：${s.timezone}）\n` +
        `- 状态：${s.enabled ? '已启用' : '已暂停'}\n` +
        `- 下次执行：${formatTs(s.nextRunAt, s.timezone)}\n` +
        `- 送达：${deliverText(s.deliver)}`,
    };
  }

  private async runRoutineUpdateTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const deliver = scheduledDeliveryOf(typeof args.deliver === 'string' ? args.deliver : undefined);
    const res = await services.updateScheduledTask(
      id,
      {
        title: typeof args.title === 'string' ? args.title : undefined,
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        kind: typeof args.kind === 'string' ? args.kind : undefined,
        cronExpr: typeof args.cronExpr === 'string' ? args.cronExpr : undefined,
        every: typeof args.every === 'string' ? args.every : undefined,
        at: typeof args.at === 'string' ? args.at : undefined,
        timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
        deleteAfterRun: typeof args.deleteAfterRun === 'boolean' ? args.deleteAfterRun : undefined,
        ...(deliver ? { deliver } : {}),
      },
      bot.id,
    );
    if (res.ok === false) {
      return { text: `更新失败：${res.message}`, isError: true };
    }
    const s = res.schedule;
    return {
      text: `已更新定时任务「${s.title}」（\`${s.id}\`）：${s.scheduleSummary}，状态：${s.enabled ? '启用中' : '已暂停'}，下次执行：${formatTs(s.nextRunAt, s.timezone)}，送达：${deliverText(s.deliver)}。`,
    };
  }

  private async runRoutinePauseTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const res = await services.pauseScheduledTask(id, bot.id);
    if (res.ok === false) return { text: res.message, isError: true };
    return { text: `已暂停定时任务「${res.schedule.title}」（\`${res.schedule.id}\`）。` };
  }

  private async runRoutineResumeTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const res = await services.resumeScheduledTask(id, bot.id);
    if (res.ok === false) return { text: res.message, isError: true };
    return {
      text: `已恢复定时任务「${res.schedule.title}」（\`${res.schedule.id}\`），下次执行：${formatTs(res.schedule.nextRunAt, res.schedule.timezone)}。`,
    };
  }

  private async runRoutineDeleteTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const res = await services.deleteScheduledTask(id, bot.id);
    return { text: res.message, isError: !res.ok };
  }

  private async runRoutineRunNowTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const res = await services.triggerScheduledTaskNow(id, bot.id);
    if (res.ok === false) return { text: res.message, isError: true };
    return {
      text: `已立即启动定时任务「${res.schedule.title}」（运行 ID: \`${res.run.id}\`）。正在独立后台会话中执行，完成后会自动发通知回到当前会话。`,
    };
  }

  private async runRoutineCancelRunTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const res = await services.cancelScheduledTaskRun(id, bot.id);
    return { text: res.message, isError: !res.ok };
  }

  private runRoutineHistoryTool(
    services: PluginServices,
    bot: BotConfig,
    args: Record<string, unknown>,
  ): BridgeToolResult {
    const id = requiredScheduleId(args);
    if (!id) {
      return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
    }
    const owned = services.listScheduledTasks(bot.id).find((item) => item.id === id);
    if (!owned) {
      return { text: `未找到属于当前 Bot 的定时任务 \`${id}\`。`, isError: true };
    }
    const runs = services.listScheduledTaskRuns(id, 10);
    if (runs.length === 0) {
      return { text: `定时任务「${owned.title}」（\`${id}\`）尚无执行记录。` };
    }
    return {
      text: `定时任务「${owned.title}」（\`${id}\`）最近 ${runs.length} 次执行记录：\n\n${runs.map((r) => formatRunLine(r, owned.timezone)).join('\n')}`,
    };
  }

  private runRoutineCompleteTool(
    conversationId: string,
    args: Record<string, unknown>,
  ): BridgeToolResult {
    if (typeof args.notify !== 'boolean') {
      return { text: 'notify 必须是 true 或 false。', isError: true };
    }
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      return { text: 'summary 不能为空：写一两句结论。', isError: true };
    }
    this.options.onRoutineComplete?.(conversationId, { notify: args.notify, summary });
    return {
      text: args.notify
        ? '已记录：这次会送到主对话，由主对话处理。本轮到此结束，不要再输出正文。'
        : '已记录：这次不找人，结论只进执行记录。本轮到此结束，不要再输出正文。',
    };
  }
}
