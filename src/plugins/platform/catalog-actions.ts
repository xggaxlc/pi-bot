import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import { type ActionContext, type PlatformToolArgs, toolOk } from './types.js';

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
