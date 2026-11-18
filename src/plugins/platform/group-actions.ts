import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import {
  type ActionContext,
  type PlatformToolArgs,
  recordPlatformAudit,
  toolError,
  toolOk,
} from './types.js';

export async function handleGroupsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const groups = ctx.services.store.listGroups();
  if (groups.length === 0) {
    return toolOk('当前暂无任何分组。可使用 groups.create 创建新分组。', { count: 0, groups: [] });
  }
  return toolOk(
    `当前共有 ${groups.length} 个分组：\n\n` + groups.map((g) => `- **${g.name}** (\`${g.id}\`)${g.pinned ? ' [置顶]' : ''}`).join('\n'),
    { count: groups.length, groups },
  );
}

export async function handleGroupsCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const name = (args.name ?? '').trim();
  if (!name) return toolError('创建分组失败：参数 name 不能为空。');

  try {
    const group = ctx.services.store.createGroup(name);
    recordPlatformAudit(ctx, { action: 'groups.create', target: group.id, result: 'success', detail: `name=${group.name}` });
    return toolOk(`已成功创建分组「${group.name}」（ID: \`${group.id}\`）。`, { group });
  } catch (error) {
    return toolError(`创建分组失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleGroupsUpdate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('更新分组失败：参数 id 不能为空。');
  if (args.name === undefined && args.pinned === undefined) {
    return toolError('更新分组失败：请提供 name 或 pinned。');
  }
  try {
    const patch: { name?: string; pinned?: boolean } = {};
    if (args.name !== undefined) patch.name = args.name;
    if (args.pinned !== undefined) patch.pinned = args.pinned === true;
    const group = ctx.services.store.updateGroup(id, patch);
    recordPlatformAudit(ctx, { action: 'groups.update', target: id, result: 'success' });
    return toolOk(`已更新分组「${group.name}」（ID: \`${group.id}\`）${group.pinned ? ' [置顶]' : ''}。`, { group });
  } catch (error) {
    return toolError(`更新分组失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleGroupsDelete(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('删除分组失败：参数 id 不能为空。');
  try {
    const kept = ctx.services.store.deleteGroup(id);
    recordPlatformAudit(ctx, { action: 'groups.delete', target: id, result: 'success', detail: `retainedBots=${kept}` });
    return toolOk(`已删除分组 \`${id}\`，原分组内的 ${kept} 个智能体已转为未分组（Bot 本身未删除）。`, {
      id,
      kept,
    });
  } catch (error) {
    return toolError(`删除分组失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
