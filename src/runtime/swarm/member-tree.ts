import type { DatabaseSync } from 'node:sqlite';
import type { SwarmMemberView } from '../../contracts/swarm.js';
import { getSwarmRow, listSwarmMemberRows } from '../../db/swarms.js';
import { DEFAULT_MAX_CHILDREN_PER_MEMBER, DEFAULT_MAX_DEPTH } from './types.js';

/** Cycle-safe BFS returning all descendants of `rootName` (top-down order). */
export function collectDescendantNames(
  members: readonly Pick<SwarmMemberView, 'name' | 'parentName'>[],
  rootName: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const m of members) {
    const parent = (m.parentName ?? '').trim().toLowerCase();
    if (!parent) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(m.name);
    else childrenByParent.set(parent, [m.name]);
  }
  const root = rootName.trim().toLowerCase();
  const visited = new Set<string>([root]);
  const out: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

/** 校验成员 fork 来源（协调者与成员共用）：拒绝不存在、已终止、ACP 成员，以及成员越权跨子树 fork。 */
export function validateMemberForkSource(
  rows: readonly SwarmMemberView[],
  parentName: string,
  forkTarget: string,
): { ok: true; source: SwarmMemberView } | { ok: false; message: string } {
  if (parentName && forkTarget === 'coordinator') {
    return { ok: false, message: '成员无权 fork 主对话协调者（coordinator）的会话上下文。' };
  }
  const src = rows.find((m) => m.name === forkTarget);
  if (!src) return { ok: false, message: `fork 来源「${forkTarget}」不存在。` };
  if (parentName) {
    const allowedForkSources = new Set([parentName, ...collectDescendantNames(rows, parentName)]);
    if (!allowedForkSources.has(forkTarget)) {
      return {
        ok: false,
        message: `无权 fork 成员「${forkTarget}」：成员仅允许 fork 自己或自己子树内的存活成员。`,
      };
    }
  }
  if (src.state === 'killed') {
    return { ok: false, message: `fork 来源「${forkTarget}」已被终止，不能继承其会话上下文。` };
  }
  if (src.acpAgentId?.trim()) {
    return { ok: false, message: `fork 来源「${forkTarget}」是 ACP 智能体成员，没有可继承的原生会话上下文。` };
  }
  return { ok: true, source: src };
}

/** Re-read swarm state, parent liveness, hierarchy/room budgets and fork source before/after every addMembers await. */
export function inspectMemberInsertState(input: {
  db: DatabaseSync;
  swarmId: string;
  memberName: string;
  parentName: string;
  forkTarget: string;
  createdMembers: readonly SwarmMemberView[];
}): { ok: true; childDepth: number; boardSeq: number } | { ok: false; message: string } {
  const { db, swarmId, memberName, parentName, forkTarget, createdMembers } = input;
  const current = getSwarmRow(db, swarmId);
  const createdNote = createdMembers.length > 0 ? `（此前已创建：${createdMembers.map((m) => m.name).join('、')}）` : '';
  if (!current || current.status !== 'active') {
    const statusLabel = current?.status ?? 'missing';
    const resumeHint = current?.status === 'paused' ? '请先恢复运行（resume）后再添加成员。' : '';
    return {
      ok: false,
      message: `Swarm当前状态为 ${statusLabel}，已取消写入成员「${memberName}」${createdNote}。${resumeHint}`,
    };
  }
  const rows = listSwarmMemberRows(db, swarmId);
  const alive = rows.filter((m) => m.state !== 'killed');
  let insertDepth = 1;
  if (parentName) {
    const parent = rows.find((m) => m.name === parentName);
    if (!parent || parent.state === 'killed') {
      return {
        ok: false,
        message: `父成员「${parentName}」不存在或已被终止，已取消写入下级成员「${memberName}」。`,
      };
    }
    const maxDepth = current.maxDepth ?? DEFAULT_MAX_DEPTH;
    const maxChildren = current.maxChildrenPerMember ?? DEFAULT_MAX_CHILDREN_PER_MEMBER;
    const parentDepth = Math.max(1, parent.depth ?? 1);
    insertDepth = parentDepth + 1;
    if (insertDepth > maxDepth) {
      return {
        ok: false,
        message: `已达 Swarm 最大分裂层级 ${maxDepth}（当前成员「${parent.name}」位于第 ${parentDepth} 层，已取消写入「${memberName}」）。`,
      };
    }
    const directChildren = alive.filter(
      (m) => (m.parentName ?? '').trim().toLowerCase() === parent.name,
    ).length;
    if (directChildren >= maxChildren) {
      return {
        ok: false,
        message: `超出单成员下级上限 ${maxChildren}（当前「${parent.name}」已有 ${directChildren} 个存活下级，已取消写入「${memberName}」）。`,
      };
    }
  }
  if (forkTarget && forkTarget !== 'coordinator') {
    const forkCheck = validateMemberForkSource(rows, parentName, forkTarget);
    if (!forkCheck.ok) return forkCheck;
  }
  if (alive.length >= current.maxMembers) {
    return {
      ok: false,
      message: `超出成员上限 ${current.maxMembers}（当前存活 ${alive.length}，已取消写入「${memberName}」）。`,
    };
  }
  if (rows.some((m) => m.name === memberName)) {
    return { ok: false, message: `成员「${memberName}」已存在，已取消重复写入。` };
  }
  return { ok: true, childDepth: insertDepth, boardSeq: current.boardSeq };
}
