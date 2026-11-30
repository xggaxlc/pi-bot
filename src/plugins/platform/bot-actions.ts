import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import type { BotConfig, ModelRef, PluginOverride, ThinkingLevel } from '../../domain/types.js';
import {
  type ActionContext,
  type PlatformToolArgs,
  recordPlatformAudit,
  toolError,
  toolOk,
} from './types.js';
import {
  botSummary,
  formatModelRef,
  resolveDefaultEnvInput,
  resolveFallbackModelInput,
  resolveGroupInput,
  resolveMaxDepthInput,
  resolveModelRef,
  resolvePluginsInput,
  resolveThinkingLevelInput,
  resolveWorkspaceInput,
} from './validators.js';

interface ResolvedBotFields {
  group?: string | null;
  workspace?: string | null;
  model?: ModelRef;
  fallbackModel?: string;
  thinkingLevel?: ThinkingLevel;
  defaultEnv?: string;
  maxDepth?: number;
  plugins?: PluginOverride;
  presentKeys: Set<string>;
}

function resolveBotFields(
  args: PlatformToolArgs,
  ctx: ActionContext,
  errorPrefix: string,
  existing?: BotConfig,
): { ok: true; value: ResolvedBotFields } | { ok: false; result: ToolExecutionResult<any> } {
  const value: ResolvedBotFields = { presentKeys: new Set<string>() };

  if (args.group !== undefined) {
    const res = resolveGroupInput(ctx.services, args.group);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.group = res.value;
    value.presentKeys.add('group');
  }
  if (args.workspace !== undefined) {
    const res = resolveWorkspaceInput(ctx.services, args.workspace, existing?.workspace);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.workspace = res.value;
    value.presentKeys.add('workspace');
  }
  if (args.model !== undefined) {
    const res = resolveModelRef(ctx.services, args.model);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.model = res.value;
    value.presentKeys.add('model');
  }
  if (args.fallbackModel !== undefined) {
    const res = resolveFallbackModelInput(ctx.services, args.fallbackModel);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.fallbackModel = res.value;
    value.presentKeys.add('fallbackModel');
  }
  if (args.thinkingLevel !== undefined) {
    const res = resolveThinkingLevelInput(args.thinkingLevel);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.thinkingLevel = res.value;
    value.presentKeys.add('thinkingLevel');
  }
  if (args.defaultEnv !== undefined) {
    const res = resolveDefaultEnvInput(args.defaultEnv);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.defaultEnv = res.value;
    value.presentKeys.add('defaultEnv');
  }
  if (args.maxDepth !== undefined) {
    const res = resolveMaxDepthInput(args.maxDepth);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.maxDepth = res.value;
    value.presentKeys.add('maxDepth');
  }
  if (args.plugins !== undefined) {
    const res = resolvePluginsInput(ctx.services, args.plugins, existing?.plugins);
    if (!res.ok) return { ok: false, result: toolError(`${errorPrefix}：${res.error}`) };
    value.plugins = res.value;
    value.presentKeys.add('plugins');
  }

  return { ok: true, value };
}

export async function handleBotsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const bots = ctx.services.store.listBots();
  if (bots.length === 0) {
    return toolOk('当前没有任何智能体。', { count: 0, bots: [] });
  }
  const summaries = bots.map((bot) => botSummary(bot, ctx.services, ctx.callerBotId));
  const lines = summaries.map((b) => {
    const selfTag = b.isSelf ? '（当前）' : '';
    const titleTag = b.title ? ` — ${b.title}` : '';
    const groupTag = b.group ? `分组 \`${b.group}\`` : '未分组';
    const modelTag = formatModelRef(b.model ?? undefined);
    const wsTag = b.workspace ? `工作目录 \`${b.workspace}\`${b.workspaceName ? `(${b.workspaceName})` : ''}` : '独立主目录';
    const envTag = b.defaultEnv ? `环境 \`${b.defaultEnv}\`` : '本机';
    return `- **${b.name}** (\`${b.id}\`)${selfTag}${titleTag} | ${groupTag} | 模型: \`${modelTag}\` | ${wsTag} | ${envTag}`;
  });
  return toolOk(`当前共有 ${bots.length} 个智能体：\n\n${lines.join('\n')}`, {
    count: bots.length,
    bots: summaries,
  });
}

export async function handleBotsGet(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('查询 Bot 失败：参数 id 不能为空。');

  const bot = ctx.services.store.getBot(id);
  if (!bot) return toolError(`查询 Bot 失败：未找到 ID 为「${id}」的智能体。`);

  const summary = botSummary(bot, ctx.services, ctx.callerBotId);
  const soul = ctx.services.store.readSoul(id);
  const lines = [
    `智能体 **${bot.name}** (\`${bot.id}\`)${summary.isSelf ? '（当前）' : ''}`,
    `- 职位/头衔：${bot.title || '（无）'}`,
    `- 分组：${bot.group ? `\`${bot.group}\`` : '无（未分组）'}`,
    `- 模型：\`${formatModelRef(bot.model)}\``,
    `- 备用模型：${bot.fallbackModel ? `\`${bot.fallbackModel}\`` : '未设置'}`,
    `- 思考深度：${bot.thinkingLevel ?? '默认'}`,
    `- 工作目录：${summary.workspace ? `\`${summary.workspace}\` (${summary.cwd})` : `独立主目录 (${summary.cwd})`}`,
    `- 默认运行环境：${bot.defaultEnv ? `\`${bot.defaultEnv}\`` : 'local（本机）'}`,
    `- 协作最大层级：${bot.maxDepth ?? '跟随全局默认'}`,
    `- 插件覆盖：${bot.plugins ? JSON.stringify(bot.plugins) : '无（跟随全局）'}`,
    `- 置顶：${bot.pinned ? '是' : '否'}`,
    '',
    '### 人设 (SOUL.md)',
    soul.trim() || '（空）',
  ];
  return toolOk(lines.join('\n'), { bot: { ...summary, soul } });
}

export async function handleBotsCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const name = (args.name ?? '').trim().slice(0, 80);
  if (!name) return toolError('创建 Bot 失败：参数 name 不能为空。');

  const resolved = resolveBotFields(args, ctx, '创建 Bot 失败');
  if (!resolved.ok) return resolved.result;
  const { group, workspace, model, fallbackModel, thinkingLevel, defaultEnv, maxDepth, plugins } = resolved.value;

  const template = args.template?.trim() || undefined;
  const id = args.id?.trim() || undefined;
  const title = args.title !== undefined ? args.title.trim().slice(0, 80) : undefined;

  let bot: BotConfig;
  try {
    const baseInput = {
      name,
      id,
      title,
      group: group ?? null,
      workspace: workspace ?? null,
      soul: args.soul,
      model,
      fallbackModel,
      thinkingLevel,
      plugins,
      defaultEnv,
      maxDepth,
    };
    if (template) {
      if (!ctx.services.store.getTemplate(template)) {
        return toolError(`创建 Bot 失败：模板「${template}」不存在。请先用 templates.list 查看可用模板。`);
      }
      bot = ctx.services.store.createBotFromTemplate(template, { ...baseInput, inheritSecurity: false });
    } else {
      bot = ctx.services.store.createBot(baseInput);
    }
  } catch (error) {
    return toolError(`创建 Bot 失败：${error instanceof Error ? error.message : String(error)}`);
  }

  recordPlatformAudit(ctx, { action: 'bots.create', target: bot.id, result: 'success', detail: `name=${bot.name}` });
  return toolOk(
    `已成功创建智能体「${bot.name}」（ID: \`${bot.id}\`）：\n` +
      `- 分组：${bot.group ? `\`${bot.group}\`` : '无（未分组）'}\n` +
      `- 模板：${template ? `\`${template}\`` : '自定义'}\n` +
      `- 模型：\`${formatModelRef(bot.model)}\`\n` +
      `- 工作目录：${bot.workspace ? `\`${bot.workspace}\`` : '独立主目录'}\n` +
      `- 人设：${args.soul !== undefined ? '已自定义人设 (SOUL.md)' : template ? '继承模板人设' : '默认助理人设'}`,
    { bot: botSummary(bot, ctx.services, ctx.callerBotId) },
  );
}

export async function handleBotsUpdate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('更新 Bot 失败：参数 id 不能为空。');

  const existing = ctx.services.store.getBot(id);
  if (!existing) return toolError(`更新 Bot 失败：未找到 ID 为「${id}」的智能体。`);

  const patchKeys: string[] = [];
  const next: BotConfig = { ...existing };

  if (args.name !== undefined) {
    const trimmed = args.name.trim().slice(0, 80);
    if (!trimmed) return toolError('更新 Bot 失败：参数 name 不能为空。');
    next.name = trimmed;
    patchKeys.push('name');
  }

  if (args.title !== undefined) {
    next.title = args.title.trim().slice(0, 80);
    patchKeys.push('title');
  }

  const resolved = resolveBotFields(args, ctx, '更新 Bot 失败', existing);
  if (!resolved.ok) return resolved.result;
  const f = resolved.value;

  if (f.presentKeys.has('group')) {
    if ((f.group ?? null) !== (existing.group ?? null)) {
      next.sortOrder = undefined;
    }
    next.group = f.group;
    patchKeys.push('group');
  }
  if (f.presentKeys.has('workspace')) {
    next.workspace = f.workspace;
    patchKeys.push('workspace');
  }
  if (f.presentKeys.has('model')) {
    next.model = f.model;
    patchKeys.push('model');
  }
  if (f.presentKeys.has('fallbackModel')) {
    next.fallbackModel = f.fallbackModel;
    patchKeys.push('fallbackModel');
  }
  if (f.presentKeys.has('thinkingLevel')) {
    next.thinkingLevel = f.thinkingLevel;
    patchKeys.push('thinkingLevel');
  }
  if (f.presentKeys.has('defaultEnv')) {
    next.defaultEnv = f.defaultEnv;
    patchKeys.push('defaultEnv');
  }
  if (f.presentKeys.has('maxDepth')) {
    next.maxDepth = f.maxDepth;
    patchKeys.push('maxDepth');
  }
  if (f.presentKeys.has('plugins')) {
    next.plugins = f.plugins;
    patchKeys.push('plugins');
  }

  if (args.pinned !== undefined) {
    next.pinned = args.pinned === true ? true : undefined;
    if (next.pinned === undefined) next.pinnedOrder = undefined;
    patchKeys.push('pinned');
  }

  if (args.soul !== undefined) {
    patchKeys.push('soul');
  }

  if (patchKeys.length === 0) {
    return toolError(
      '更新 Bot 失败：请至少提供一个要修改的字段（name、title、soul、group、workspace、model、fallbackModel、thinkingLevel、defaultEnv、maxDepth、plugins、pinned）。',
    );
  }

  const onlyGroupOrPin = patchKeys.every((key) => key === 'group' || key === 'pinned');
  let updated: BotConfig;
  try {
    updated = ctx.services.store.saveBot(next);
    if (args.soul !== undefined) {
      ctx.services.store.writeSoul(id, args.soul);
    }
    if (!onlyGroupOrPin) {
      await ctx.services.refreshBotThreads(id);
    }
  } catch (error) {
    return toolError(`更新 Bot 失败：${error instanceof Error ? error.message : String(error)}`);
  }

  recordPlatformAudit(ctx, { action: 'bots.update', target: id, result: 'success', detail: `updatedFields=${patchKeys.join(',')}` });
  return toolOk(
    `已更新智能体「${updated.name}」（ID: \`${updated.id}\`）${onlyGroupOrPin ? '' : '并触发热重载'}：\n` +
      `- 分组：${updated.group ? `\`${updated.group}\`` : '无（未分组）'}\n` +
      `- 模型：\`${formatModelRef(updated.model)}\`\n` +
      `- 思考深度：${updated.thinkingLevel ?? '默认'}\n` +
      `- 工作目录：${updated.workspace ? `\`${updated.workspace}\`` : '独立主目录'}\n` +
      `- 人设：${args.soul !== undefined ? '已更新 SOUL.md' : '未修改'}`,
    { bot: botSummary(updated, ctx.services, ctx.callerBotId), updatedFields: patchKeys },
  );
}

export async function handleBotsDelete(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('删除 Bot 失败：参数 id 不能为空。');

  if (!ctx.callerBotId) {
    return toolError('删除 Bot 失败：无法确认当前对话所属智能体，拒绝执行删除。可在界面中直接删除，或让其他智能体执行。');
  }
  if (ctx.callerBotId === id) {
    return toolError(`删除 Bot 失败：不能删除当前正在执行对话的智能体（\`${id}\`）。请让其他智能体或在界面中执行删除。`);
  }

  const existing = ctx.services.store.getBot(id);
  if (!existing) return toolError(`删除 Bot 失败：未找到 ID 为「${id}」的智能体。`);

  if (!ctx.services.deleteBot) {
    return toolError('删除 Bot 失败：当前运行时未提供删除编排服务。');
  }

  try {
    const result = await ctx.services.deleteBot(id);
    if (!result.ok) return toolError(`删除 Bot 失败：${result.message}`);
    recordPlatformAudit(ctx, {
      action: 'bots.delete',
      target: id,
      result: 'success',
      detail: `settledTasks=${result.settledTasks} deletedSchedules=${result.deletedSchedules}`,
    });
    return toolOk(
      `已删除智能体「${existing.name}」（ID: \`${id}\`）：\n` +
        `- 已结算在途任务：${result.settledTasks} 项\n` +
        `- 已清理定时任务：${result.deletedSchedules} 项\n` +
        `- 目录已移入回收站（保留 7 天，可恢复；对话记录已保留）`,
      {
        id,
        name: existing.name,
        settledTasks: result.settledTasks,
        deletedSchedules: result.deletedSchedules,
      },
    );
  } catch (error) {
    return toolError(`删除 Bot 失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function handleBotsClone(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const id = (args.id ?? '').trim();
  if (!id) return toolError('克隆 Bot 失败：参数 id（源 Bot ID）不能为空。');
  const name = (args.name ?? '').trim().slice(0, 80);
  if (!name) return toolError('克隆 Bot 失败：参数 name（新 Bot 名称）不能为空。');

  try {
    const cloned = ctx.services.store.cloneBot(id, {
      name,
      copyMemory: Boolean(args.copyMemory),
      copySkills: Boolean(args.copySkills),
      inheritSecurity: false,
    });
    recordPlatformAudit(ctx, {
      action: 'bots.clone',
      target: cloned.id,
      result: 'success',
      detail: `sourceBotId=${id} name=${cloned.name}`,
    });
    return toolOk(
      `已成功从 \`${id}\` 克隆创建智能体「${cloned.name}」（ID: \`${cloned.id}\`）：\n` +
        `- 复制记忆：${args.copyMemory ? '是' : '否'}\n` +
        `- 复制技能：${args.copySkills ? '是' : '否'}`,
      { bot: botSummary(cloned, ctx.services, ctx.callerBotId) },
    );
  } catch (error) {
    return toolError(`克隆 Bot 失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
