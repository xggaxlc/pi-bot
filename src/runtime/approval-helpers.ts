import path from 'node:path';
import { PATHS } from '../config.js';
import type { ApprovalRequest, ApprovalSource } from '../contracts/work.js';
import type { BotDb } from '../db.js';
import { getEnvironment } from '../domain/environments.js';
import { expandToolPath, isPathInside, resolveCanonicalPath } from '../domain/path-normalize.js';
import { ALWAYS_ASK, type BackgroundApprovalPolicy, type Capability } from '../domain/security.js';
import { precheckPromote } from '../domain/skill-promote.js';
import { isLocalEnvId, resolveConversationEnvId } from './conversation-env.js';
import { isAssignmentSession, isRoutineWorkerSession, isSubagentSession, isSwarmMemberSession } from './session-kind.js';

/**
 * What the security policy says about one tool call. `refused` is set when a read-only precheck or policy
 * already knows the call cannot proceed: it is a `deny` with no approval card, and `refused` is the error text
 * the model gets instead of 「策略禁止」.
 */
export type Decision = { decision: 'allow' | 'ask' | 'deny'; capability: string; reason: string; refused?: string };

export type ApprovalSessionKind = 'dm' | 'subagent' | 'assignment' | 'routine' | 'swarm';

export function approvalSessionKindOf(thread?: { taskId?: string } | null): ApprovalSessionKind {
  if (isRoutineWorkerSession(thread)) return 'routine';
  if (isSwarmMemberSession(thread)) return 'swarm';
  if (isSubagentSession(thread)) return 'subagent';
  if (isAssignmentSession(thread)) return 'assignment';
  return 'dm';
}

/** 将 `swarm` 管理工具的写动作（绑定仓库/建 worktree/force kill）归入 `platform.write`，其余放行。 */
export function classifySwarmCapability(
  args: Record<string, unknown>,
  activeSwarm?: { envId: string; repoPath: string },
  remoteId?: string,
): { capability: Capability | undefined; reason: string } {
  const action = String(args.action ?? '').trim().toLowerCase();
  const envId = String(args.envId ?? '').trim() || activeSwarm?.envId || remoteId || 'local';
  const repoPath = String(args.repoPath ?? '').trim() || activeSwarm?.repoPath || '';
  if (action === 'create' && String(args.repoPath ?? '').trim()) {
    return {
      capability: 'platform.write',
      reason: `Swarm 绑定仓库操作：create（env=${envId}，repo=${String(args.repoPath).trim()}）`,
    };
  }
  if (action === 'add' && String(args.workspace ?? '').trim().toLowerCase() === 'worktree') {
    const target = String(args.name ?? '').trim();
    const detail = [target ? `成员 ${target}` : '', `env=${envId}`, repoPath ? `repo=${repoPath}` : ''].filter(Boolean).join('，');
    return { capability: 'platform.write', reason: `Swarm 创建 worktree：add（${detail}）` };
  }
  if (action === 'kill' && args.force === true) {
    const target = String(args.name ?? '').trim();
    const detail = [target ? `成员 ${target}` : '', `env=${envId}`, repoPath ? `repo=${repoPath}` : ''].filter(Boolean).join('，');
    return { capability: 'platform.write', reason: `Swarm 强制终止并移除 worktree（--force）：kill（${detail}）` };
  }
  return { capability: undefined, reason: '' };
}

export function approvalSessionKindLabel(kind: ApprovalSessionKind): string {
  switch (kind) {
    case 'subagent':
      return '分身';
    case 'assignment':
      return '任务';
    case 'routine':
      return '定时任务';
    case 'swarm':
      return 'Swarm 成员';
    default:
      return '主对话';
  }
}

/**
 * 后台会话（分身 / 工单 / Swarm 成员 / 定时任务）审批策略（仅作用于非 `ALWAYS_ASK` 的 `'ask'` 决策，硬性 `'deny'` 永不放行；Swarm 成员复用该策略，默认 `auto_allow` 生效）：
 * - `auto_allow`（默认）：在策略 `deny` 边界内自动放行 `'ask'`，避免后台无人值守挂起或超时；
 * - `ask`：分身/任务保持 `'ask'` 并带来源弹窗；定时任务因无人值守，fail-fast 返回 `'deny'`；
 * - `deny`：后台会话一律自动拒绝需审批操作。
 */
export function applyBackgroundApprovalPolicy(input: {
  decision: Decision;
  sessionKind: ApprovalSessionKind;
  backgroundApproval: BackgroundApprovalPolicy;
}): { decision: Decision; autoAllowed?: boolean } {
  if (input.sessionKind === 'dm' || input.decision.decision !== 'ask') {
    return { decision: input.decision };
  }
  const { decision, sessionKind, backgroundApproval } = input;
  const isAlwaysAsk = ALWAYS_ASK.has(decision.capability as Capability);
  if (sessionKind === 'routine') {
    const refused = `定时任务无人值守，无法等待人工审批（${decision.capability}）。`;
    return {
      decision: {
        ...decision,
        decision: 'deny',
        reason: refused,
        refused,
      },
    };
  }
  if (backgroundApproval === 'auto_allow') {
    if (isAlwaysAsk) {
      return { decision };
    }
    return {
      decision: {
        ...decision,
        decision: 'allow',
      },
      autoAllowed: true,
    };
  }
  if (backgroundApproval === 'deny') {
    const refused = `后台会话安全策略禁止执行需审批操作（${decision.capability}）：${decision.reason}`;
    return {
      decision: {
        ...decision,
        decision: 'deny',
        reason: refused,
        refused,
      },
    };
  }
  return { decision };
}

/**
 * Derive human-readable origin metadata for an approval card so the UI can show whether it came from
 * a subagent, a cross-bot assignment, a routine run, or the main DM.
 */
export type ApprovalSourceDb = Pick<
  BotDb,
  'subagentByConversation' | 'taskByConversation' | 'scheduledRunByWorkerConversation' | 'getScheduledTask'
> &
  Partial<Pick<BotDb, 'swarmMemberByConversation' | 'getSwarm'>>;

export function resolveApprovalSource(
  db: ApprovalSourceDb,
  conversationId: string,
): ApprovalSource {
  const swarmMember = db.swarmMemberByConversation?.(conversationId);
  if (swarmMember) {
    const swarmTitle = db.getSwarm?.(swarmMember.swarmId)?.title?.trim();
    return {
      kind: 'swarm',
      id: `${swarmMember.swarmId}:${swarmMember.name}`,
      title: swarmTitle ? `${swarmTitle} · ${swarmMember.name}` : swarmMember.name,
    };
  }
  const subagent = db.subagentByConversation(conversationId);
  if (subagent) {
    return {
      kind: 'subagent',
      id: subagent.id,
      ...(subagent.title ? { title: subagent.title } : {}),
    };
  }
  const task = db.taskByConversation(conversationId);
  if (task) {
    return {
      kind: 'assignment',
      id: task.id,
      ...(task.title ? { title: task.title } : {}),
    };
  }
  const run = db.scheduledRunByWorkerConversation(conversationId);
  if (run) {
    const schedule = db.getScheduledTask(run.scheduleId);
    return {
      kind: 'routine',
      id: run.id,
      ...(schedule?.title ? { title: schedule.title } : {}),
    };
  }
  return { kind: 'dm' };
}

export function enrichApproval(
  db: ApprovalSourceDb,
  approval: ApprovalRequest,
): ApprovalRequest {
  if (approval.source) return approval;
  const source = resolveApprovalSource(db, approval.conversationId);
  return source.kind === 'dm' ? approval : { ...approval, source };
}

/** A conversation's non-local machine, resolved for the approval prompt. `cwd` is unknown when the id names nothing. */
export interface RemoteApprovalScope {
  readonly id: string;
  readonly cwd?: string;
}

/** The scope of one call when the conversation runs on another machine; `undefined` on this server. */
export function remoteApprovalScope(
  threadEnv: string | undefined,
  botDefaultEnv: string | undefined,
  threadCwd?: string,
): RemoteApprovalScope | undefined {
  const envId = resolveConversationEnvId(threadEnv, botDefaultEnv);
  if (isLocalEnvId(envId)) return undefined;
  const override = typeof threadCwd === 'string' && threadCwd.trim() ? threadCwd.trim() : undefined;
  // An id that names nothing keeps the tag but has no root: containment then reads as "outside", which asks the user
  // instead of approving against the wrong directory. The call itself fails in `buildConversationEnv` either way.
  return { id: envId, cwd: override ?? getEnvironment(envId)?.cwd };
}

/** The read-only precheck of an `ALWAYS_ASK` tool; the error text when the call can only fail, else `undefined`. */
export function precheckAlwaysAsk(botId: string, tool: string, args: Record<string, unknown>): string | undefined {
  if (tool !== 'skill_promote') return undefined;
  const checked = precheckPromote({
    botId,
    name: typeof args.name === 'string' ? args.name : '',
    overwrite: args.overwrite === true,
  });
  return checked.ok === false ? checked.message : undefined;
}

/**
 * D219: the verdict for an `ALWAYS_ASK` capability, which `effectiveRules` already made `ask` or (explicit) `deny`.
 * An explicit `deny` refuses without a card. Before an `ask`, the call's read-only precheck runs, so a call that could
 * only fail (bad name, no such private skill, symlink, same-named shared skill without `overwrite`, …) is refused
 * now instead of after the user clicked 「批准」.
 */
export function settleAlwaysAsk(
  db: Pick<BotDb, 'audit'>,
  botId: string,
  input: { conversationId: string; taskId: string; tool: string; args: Record<string, unknown> },
  capability: Capability,
  reason: string,
  ruled: 'allow' | 'ask' | 'deny',
  sessionKind: ApprovalSessionKind = 'dm',
): Decision {
  const row = { botId, conversationId: input.conversationId, taskId: input.taskId, tool: input.tool, capability };
  if (ruled === 'deny') {
    db.audit({ ...row, decision: 'deny', detail: reason });
    return { decision: 'deny', capability, reason: reason || capability };
  }
  if (sessionKind === 'routine') {
    const refused = `定时任务无人值守，无法等待人工审批（${capability}）。`;
    db.audit({ ...row, decision: 'deny', detail: refused });
    return { decision: 'deny', capability, reason: refused, refused };
  }
  const refused = precheckAlwaysAsk(botId, input.tool, input.args);
  if (refused) {
    db.audit({ ...row, decision: 'deny', detail: `预检未通过（未弹审批）：${refused}` });
    return { decision: 'deny', capability, reason: refused, refused };
  }
  db.audit({ ...row, decision: 'ask', detail: reason });
  return { decision: 'ask', capability, reason: reason || capability };
}

export function formatApprovalResumePrompt(batch: ApprovalRequest[]): string {
  if (batch.length === 1) {
    const a = batch[0];
    if (a.status === 'allowed') {
      return `用户已批准工具调用审批（编号：${a.id}，工具：${a.tool}，能力：${a.capability}${
        a.remember ? '，并已记住同类操作始终允许' : ''
      }）。如该操作仍需执行，请直接使用相同参数重新调用 ${a.tool} 继续当前任务；若已完成或不再需要则直接继续，无需单独向用户回复“已收到审批”。`;
    }
    return `用户已拒绝工具调用审批（编号：${a.id}，工具：${a.tool}，能力：${a.capability}）。请尊重用户决定，不要再尝试执行该操作；可直接调整方案继续当前任务，仅在需要说明或无法继续时再回复用户。`;
  }
  const lines = batch.map((a) => {
    const verdict = a.status === 'allowed' ? (a.remember ? '已批准（并记住始终允许）' : '已批准') : '已拒绝';
    return `- 编号：${a.id}，工具：${a.tool}，能力：${a.capability}，结果：${verdict}`;
  });
  return `用户已处理挂起的工具调用审批：\n${lines.join('\n')}\n对已批准且仍需执行的调用，请直接使用相同参数重新调用工具继续当前任务；对已拒绝的调用不要再尝试执行，无需单独向用户回复“已收到审批”。`;
}

/**
 * 「这个路径是不是凭据目录」的硬规则：`<data>/secrets/` 与 `<data>/auth.<token>` 永不可读写。
 * 判定统一走 `domain/path-normalize.ts`（`realpathSync.native` 展开 8.3 短名 + 大小写归一 + `path.relative`），
 * 所以长名、短名、大写、正斜杠、长路径前缀指向的同一个文件收敛到同一个答案。导出供测试直接验证（审查 T2）。
 */
export function isProtectedSecretsTarget(cwd: string, rawPath: string): boolean {
  const secretsRoot = path.resolve(PATHS.secrets);
  const resolvedSecrets = resolveCanonicalPath(secretsRoot);
  const authPasswordFile = path.resolve(PATHS.data, 'auth.password');
  const resolvedAuthPassword = resolveCanonicalPath(authPasswordFile);
  const candidates = [rawPath, rawPath.trim()];
  for (const candidate of candidates) {
    const target = expandToolPath(cwd, candidate);
    if (isPathInside(secretsRoot, target) || isPathInside(authPasswordFile, target)) {
      return true;
    }
    const resolvedTarget = resolveCanonicalPath(target);
    if (
      isPathInside(resolvedSecrets, resolvedTarget) ||
      isPathInside(resolvedAuthPassword, resolvedTarget)
    ) {
      return true;
    }
  }
  return false;
}
