import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { ApprovalRequest } from '../../contracts/work.js';
import type { SwarmMemberView, SwarmMemberWorktreeStatus } from '../../contracts/swarm.js';
import type { SwarmRow } from '../../db/swarms.js';
import { getSwarmRow, listSwarmMemberRows } from '../../db/swarms.js';
import { buildConversationEnv, isLocalEnvId, resolveConversationEnvId } from '../conversation-env.js';
import type { SwarmServiceDeps } from './types.js';
import {
  assertWritableWorkspaceTarget,
  createOrReuseMemberWorktree,
  inspectMemberWorktree,
  removeMemberWorktree,
  type MemberWorktreeCreated,
} from './worktree.js';

export function resolveEffectiveSwarmEnvId(
  explicitEnvId: string | undefined,
  coordinatorThreadEnv: string | undefined,
  botDefaultEnv: string | undefined,
): string {
  const explicit = (explicitEnvId ?? '').trim();
  if (explicit) return explicit;
  return resolveConversationEnvId(coordinatorThreadEnv, botDefaultEnv);
}

export function resolveSwarmExecutionEnv(
  deps: SwarmServiceDeps,
  envId: string,
  cwd: string,
): { ok: true; env: ExecutionEnv } | { ok: false; message: string } {
  const remoteCwd = isLocalEnvId(envId) ? undefined : cwd;
  if (deps.getExecutionEnv) {
    try {
      return { ok: true, env: deps.getExecutionEnv(envId, cwd, remoteCwd) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!isLocalEnvId(envId) && !deps.environmentsPool) {
    return { ok: false, message: `远程环境池未就绪，无法访问环境「${envId}」。` };
  }
  try {
    const env = buildConversationEnv(envId, cwd, {
      pool: deps.environmentsPool!,
      remoteCwd,
    });
    return { ok: true, env };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function prepareMemberWorktree(params: {
  deps: SwarmServiceDeps;
  swarm: SwarmRow;
  memberName: string;
}): Promise<{ ok: true; worktree: MemberWorktreeCreated } | { ok: false; message: string }> {
  const repoPath = params.swarm.repoPath.trim();
  if (!repoPath) {
    return {
      ok: false,
      message: '当前Swarm未配置仓库路径（repoPath），无法创建 worktree 隔离目录。请在启动Swarm时指定仓库路径。',
    };
  }
  const writable = assertWritableWorkspaceTarget(params.swarm.envId, repoPath);
  if (!writable.ok) return writable;
  const envRes = resolveSwarmExecutionEnv(params.deps, params.swarm.envId, writable.normalizedPath);
  if (!envRes.ok) return envRes;
  return await createOrReuseMemberWorktree({
    env: envRes.env,
    envId: params.swarm.envId,
    repoPath: writable.normalizedPath,
    swarmId: params.swarm.id,
    memberName: params.memberName,
  });
}

export async function guardAndRemoveMemberWorktree(params: {
  deps: SwarmServiceDeps;
  swarm: SwarmRow;
  member: SwarmMemberView;
  force?: boolean;
}): Promise<
  | { ok: true; note?: string }
  | { ok: false; blockedByChanges: boolean; worktreeStatus: SwarmMemberWorktreeStatus; message: string }
> {
  if (params.member.workspaceMode !== 'worktree' || !params.member.workspacePath.trim()) {
    return { ok: true };
  }
  const envRes = resolveSwarmExecutionEnv(params.deps, params.swarm.envId, params.member.workspacePath);
  if (!envRes.ok) {
    if (params.force) {
      return { ok: true, note: `无法连接工作区环境（已强制终止，目录未清理）：${envRes.message}` };
    }
    return {
      ok: false,
      blockedByChanges: false,
      worktreeStatus: {
        memberName: params.member.name,
        workspacePath: params.member.workspacePath,
        workspaceBranch: params.member.workspaceBranch,
        baseCommit: params.member.baseCommit,
        exists: true,
        dirty: false,
        dirtyFiles: [],
        ahead: 0,
        error: envRes.message,
      },
      message: `无法检查成员「${params.member.name}」的 worktree 状态：${envRes.message}`,
    };
  }
  const res = await removeMemberWorktree({
    env: envRes.env,
    envId: params.swarm.envId,
    repoPath: params.swarm.repoPath,
    member: params.member,
    force: params.force,
  });
  if (!res.ok) {
    return {
      ok: false,
      blockedByChanges: res.blockedByChanges,
      worktreeStatus: res.status,
      message: res.message,
    };
  }
  if (res.removed && res.branchPreserved) {
    const label = res.status.ahead > 0 ? '保留含未合并提交的分支' : '保留分支';
    return { ok: true, note: `已移除 worktree，${label} ${res.status.workspaceBranch}` };
  }
  return { ok: true };
}

/** Note: `approvals` is kept for API compatibility; the UI now reads live approvals directly. */
export async function inspectSwarmChanges(
  deps: SwarmServiceDeps,
  swarmId: string,
): Promise<{ changes: SwarmMemberWorktreeStatus[]; approvals: ApprovalRequest[] } | undefined> {
  const swarm = getSwarmRow(deps.db.db, swarmId);
  if (!swarm) return undefined;
  const members = listSwarmMemberRows(deps.db.db, swarmId);
  const memberConversationIds = members.map((m) => m.conversationId);
  const approvals = deps.listPendingApprovals ? deps.listPendingApprovals(memberConversationIds) : [];

  const changes: SwarmMemberWorktreeStatus[] = [];
  for (const member of members) {
    if (member.state === 'killed' || member.workspaceMode !== 'worktree' || !member.workspacePath.trim()) {
      continue;
    }
    const envRes = resolveSwarmExecutionEnv(deps, swarm.envId, member.workspacePath);
    if (!envRes.ok) {
      changes.push({
        memberName: member.name,
        workspacePath: member.workspacePath,
        workspaceBranch: member.workspaceBranch,
        baseCommit: member.baseCommit,
        exists: true,
        dirty: false,
        dirtyFiles: [],
        ahead: 0,
        error: envRes.message,
      });
      continue;
    }
    changes.push(await inspectMemberWorktree({ env: envRes.env, member }));
  }

  return { changes, approvals };
}
