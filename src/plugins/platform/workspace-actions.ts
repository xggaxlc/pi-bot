import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import {
  type ActionContext,
  type PlatformToolArgs,
  recordPlatformAudit,
  toolError,
  toolOk,
} from './types.js';

export async function handleWorkspacesList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const workspaces = ctx.services.store.listWorkspaces();
  if (workspaces.length === 0) {
    return toolOk('当前暂无已登记的工作目录。可使用 workspaces.create 添加。', { count: 0, workspaces: [] });
  }
  const lines = workspaces.map(
    (ws) => `- **${ws.name}** (\`${ws.id}\`) → \`${ws.path}\`${ws.description ? ` — ${ws.description}` : ''}`,
  );
  return toolOk(`当前共有 ${workspaces.length} 个工作目录：\n\n${lines.join('\n')}`, {
    count: workspaces.length,
    workspaces,
  });
}

export async function handleWorkspacesCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const name = (args.name ?? '').trim();
  const dirPath = (args.path ?? '').trim();
  if (!name || !dirPath) {
    return toolError('创建工作目录失败：参数 name 和 path 不能为空。');
  }
  try {
    const workspace = ctx.services.store.createWorkspace({
      name,
      path: dirPath,
      description: args.description,
    });
    recordPlatformAudit(ctx, { action: 'workspaces.create', target: workspace.id, result: 'success', detail: `path=${workspace.path.slice(0, 160)}` });
    return toolOk(`已登记工作目录「${workspace.name}」（ID: \`${workspace.id}\`，路径: \`${workspace.path}\`）。`, {
      workspace,
    });
  } catch (error) {
    return toolError(`创建工作目录失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleTemplatesList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const templates = ctx.services.store.listTemplates();
  if (templates.length === 0) {
    return toolOk('当前没有可用的 Bot 模板。', { count: 0, templates: [] });
  }
  const lines = templates.map(
    (tpl) =>
      `- **${tpl.name}** (\`${tpl.id}\`)${tpl.title ? ` — ${tpl.title}` : ''}${tpl.description ? `：${tpl.description}` : ''}`,
  );
  return toolOk(`可用 Bot 模板（共 ${templates.length} 个）：\n\n${lines.join('\n')}`, {
    count: templates.length,
    templates,
  });
}

export async function handleModelsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const defaultModel = ctx.services.defaultModelRef();
  const models = ctx.services.listModels();
  const defaultStr = defaultModel ? `\`${defaultModel.provider}/${defaultModel.modelId}\`` : '未指定（自动回退）';

  const lines = [
    `全局默认模型: ${defaultStr}`,
    `可用模型目录（共 ${models.length} 个）：`,
    ...models.slice(0, 50).map((m) => {
      const reasoning = m.reasoning ? ' [思考/Reasoning]' : '';
      const levels = m.thinkingLevels?.length ? ` [思考等级: ${m.thinkingLevels.join('/')}]` : '';
      const ctxWindow = m.contextWindow ? ` (窗口: ${Math.round(m.contextWindow / 1000)}k)` : '';
      return `- \`${m.provider}/${m.id}\` — ${m.name}${reasoning}${levels}${ctxWindow}`;
    }),
  ];
  if (models.length > 50) {
    lines.push(`... 以及另外 ${models.length - 50} 个可用模型。`);
  }

  return toolOk(lines.join('\n'), { defaultModel, count: models.length, models });
}
