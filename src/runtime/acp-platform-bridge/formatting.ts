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
