import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { getEnvironment, loadEnvironments } from '../domain/environments.js';
import {
  THINKING_LEVELS,
  type BotConfig,
  type ModelRef,
  type PluginOverride,
  type ThinkingLevel,
} from '../domain/types.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { createUsageHook } from './usage.js';

interface PlatformPluginsPatch {
  add?: unknown;
  remove?: unknown;
}

interface PlatformToolArgs {
  action?: string;
  id?: string;
  name?: string;
  title?: string;
  template?: string;
  soul?: string;
  group?: string;
  workspace?: string;
  model?: string;
  fallbackModel?: string;
  thinkingLevel?: string;
  defaultEnv?: string;
  maxDepth?: number;
  plugins?: PlatformPluginsPatch;
  pinned?: boolean;
  path?: string;
  description?: string;
  copyMemory?: boolean;
  copySkills?: boolean;
}

interface ActionContext {
  services: PluginServices;
  callerBotId?: string;
  hasConversationId: boolean;
  conversationId?: string | null;
  taskId?: string | null;
}

type Validation<T> = { ok: true; value: T } | { ok: false; error: string };
type ActionHandler = (args: PlatformToolArgs, ctx: ActionContext) => Promise<ToolExecutionResult<any>>;

function toolOk(text: string, details?: Record<string, unknown>): ToolExecutionResult<any> {
  return {
    output: [{ type: 'text' as const, text }],
    ...(details ? { details } : {}),
  };
}

function recordPlatformAudit(
  ctx: ActionContext,
  entry: {
    action: string;
    target: string;
    result?: string;
    detail?: string;
  },
): void {
  try {
    const actor = ctx.callerBotId ?? 'unknown';
    const result = entry.result ?? 'success';
    const detail = entry.detail
      ? `actor=${actor} action=${entry.action} target=${entry.target} result=${result} ${entry.detail}`
      : `actor=${actor} action=${entry.action} target=${entry.target} result=${result}`;

    ctx.services.db?.audit?.({
      botId: actor,
      conversationId: ctx.conversationId ?? null,
      taskId: ctx.taskId ?? null,
      tool: 'platform',
      capability: 'platform.write',
      decision: 'allow',
      detail,
    });
  } catch {
    // 审计日志写入异常不阻断业务逻辑
  }
}

function toolError(text: string): ToolExecutionResult<any> {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
  };
}

async function resolveCallerBotId(services: PluginServices, conversationId: unknown): Promise<string | undefined> {
  if (conversationId === undefined || conversationId === null) return undefined;
  const cid = String(conversationId).trim();
  if (!cid) return undefined;
  const cached = services.botIdOf?.(cid);
  if (cached) return cached;
  try {
    const { bot } = await services.whoIs(cid);
    return bot.id;
  } catch {
    return undefined;
  }
}

function formatModelRef(ref?: ModelRef): string {
  return ref ? `${ref.provider}/${ref.modelId}` : '跟随全局默认';
}

function resolveModelRef(services: PluginServices, raw: string): Validation<ModelRef | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  // 仅从已配置的模型目录（models.list）解析，避免写入未配置厂商的内置目录模型导致运行时鉴权报错（G-14）。
  const hit = services.listModels().find((m) => `${m.provider}/${m.id}` === trimmed || m.id === trimmed);
  if (!hit) {
    return { ok: false, error: `未找到已配置的模型「${trimmed}」，请先使用 models.list 查看可用模型。` };
  }
  return { ok: true, value: { provider: hit.provider, modelId: hit.id } };
}

function resolveFallbackModelInput(services: PluginServices, raw: string): Validation<string | undefined> {
  const resolved = resolveModelRef(services, raw);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    value: resolved.value ? `${resolved.value.provider}/${resolved.value.modelId}` : undefined,
  };
}

function resolveThinkingLevelInput(raw: string): Validation<ThinkingLevel | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!THINKING_LEVELS.includes(trimmed as ThinkingLevel)) {
    return {
      ok: false,
      error: `thinkingLevel「${trimmed}」不合法，可选值为：${THINKING_LEVELS.join(' / ')}。`,
    };
  }
  return { ok: true, value: trimmed as ThinkingLevel };
}

function resolveDefaultEnvInput(raw: string): Validation<string | undefined> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'local') return { ok: true, value: undefined };
  const env = getEnvironment(trimmed);
  if (!env) {
    const candidates = Object.keys(loadEnvironments());
    const hint = candidates.length > 0 ? `可用环境：local, ${candidates.join(', ')}` : '当前未配置远程环境（仅支持 local）';
    return { ok: false, error: `运行环境「${trimmed}」不存在。${hint}。` };
  }
  if (env.enabled === false) {
    return { ok: false, error: `运行环境「${trimmed}」已停用，无法设为默认运行环境。` };
  }
  return { ok: true, value: env.id };
}

function resolveMaxDepthInput(raw: number): Validation<number | undefined> {
  if (raw === 0) return { ok: true, value: undefined };
  if (!Number.isInteger(raw) || raw < 1 || raw > 10) {
    return { ok: false, error: 'maxDepth 必须是 1 到 10 之间的整数（传 0 可清除覆盖恢复默认）。' };
  }
  return { ok: true, value: raw };
}

function normalizePluginIdList(raw: unknown, field: 'add' | 'remove'): Validation<string[]> {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: `plugins.${field} 必须是字符串数组。` };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `plugins.${field} 里的每一项都必须是字符串。` };
    }
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return { ok: true, value: out };
}

function resolvePluginsInput(
  services: PluginServices,
  raw: PlatformPluginsPatch,
  existing?: PluginOverride,
): Validation<PluginOverride | undefined> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'plugins 必须是包含 add 或 remove 的对象。' };
  }
  const hasAdd = raw.add !== undefined;
  const hasRemove = raw.remove !== undefined;
  const addRes = normalizePluginIdList(raw.add, 'add');
  if (!addRes.ok) return addRes;
  const removeRes = normalizePluginIdList(raw.remove, 'remove');
  if (!removeRes.ok) return removeRes;

  const explicitOverlap = addRes.value.find((id) => removeRes.value.includes(id));
  if (explicitOverlap) {
    return { ok: false, error: `插件「${explicitOverlap}」不能同时出现在 add 和 remove 中。` };
  }

  // 局部更新语义：未传的一侧保留原值（传 [] 才清空），并从保留侧移除这次显式切到对立侧的插件 id。
  let finalAdd = hasAdd
    ? addRes.value
    : (existing?.add ?? []).filter((id) => !removeRes.value.includes(id));
  let finalRemove = hasRemove
    ? removeRes.value
    : (existing?.remove ?? []).filter((id) => !addRes.value.includes(id));

  const known = services.knownPlugins?.() ?? [];
  if (known.length > 0) {
    const knownMap = new Map(known.map((item) => [item.id, item]));
    const allIds = known.map((item) => item.id).join(', ');
    for (const id of [...finalAdd, ...finalRemove]) {
      if (!knownMap.has(id)) {
        return { ok: false, error: `未知插件「${id}」。可用插件：${allIds}。` };
      }
    }
    for (const id of finalRemove) {
      if (knownMap.get(id)?.alwaysOn) {
        return { ok: false, error: `系统必选插件「${id}」不能关闭。` };
      }
    }
  }

  finalAdd = [...new Set(finalAdd)];
  finalRemove = [...new Set(finalRemove)];

  const next: PluginOverride = {
    ...(existing?.config ? { config: existing.config } : {}),
    ...(finalAdd.length > 0 ? { add: finalAdd } : {}),
    ...(finalRemove.length > 0 ? { remove: finalRemove } : {}),
  };
  if (!next.add && !next.remove && !next.config) return { ok: true, value: undefined };
  return { ok: true, value: next };
}

function resolveGroupInput(services: PluginServices, raw: string): Validation<string | null> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!services.store.getGroup(trimmed)) {
    return { ok: false, error: `分组「${trimmed}」不存在。请先使用 groups.list 查看可用分组或 groups.create 创建。` };
  }
  return { ok: true, value: trimmed };
}

function resolveWorkspaceInput(
  services: PluginServices,
  raw: string,
  current?: string | null,
): Validation<string | null> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  try {
    return {
      ok: true,
      value: services.store.resolveWorkspaceRef(trimmed, current !== undefined ? { current } : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 对模型返回的安全 Bot 摘要：刻意不暴露 security / approvalMode / overrides 等权限控制字段。 */
function botSummary(bot: BotConfig, services: PluginServices, callerBotId?: string) {
  const workspace = bot.workspace ? services.store.getWorkspace(bot.workspace) : undefined;
  return {
    id: bot.id,
    name: bot.name,
    title: bot.title,
    isSelf: callerBotId === bot.id,
    group: bot.group ?? null,
    workspace: bot.workspace ?? null,
    workspaceName: workspace?.name ?? null,
    cwd: services.store.resolveCwd(bot),
    model: bot.model ?? null,
    fallbackModel: bot.fallbackModel ?? null,
    thinkingLevel: bot.thinkingLevel ?? null,
    defaultEnv: bot.defaultEnv ?? null,
    maxDepth: bot.maxDepth ?? null,
    plugins: bot.plugins ?? null,
    pinned: bot.pinned === true,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

async function handleBotsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleBotsGet(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleBotsCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const name = (args.name ?? '').trim().slice(0, 80);
  if (!name) return toolError('创建 Bot 失败：参数 name 不能为空。');

  let group: string | null | undefined;
  if (args.group !== undefined) {
    const res = resolveGroupInput(ctx.services, args.group);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    group = res.value;
  }

  let workspace: string | null | undefined;
  if (args.workspace !== undefined) {
    const res = resolveWorkspaceInput(ctx.services, args.workspace);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    workspace = res.value;
  }

  let model: ModelRef | undefined;
  if (args.model !== undefined) {
    const res = resolveModelRef(ctx.services, args.model);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    model = res.value;
  }

  let fallbackModel: string | undefined;
  if (args.fallbackModel !== undefined) {
    const res = resolveFallbackModelInput(ctx.services, args.fallbackModel);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    fallbackModel = res.value;
  }

  let thinkingLevel: ThinkingLevel | undefined;
  if (args.thinkingLevel !== undefined) {
    const res = resolveThinkingLevelInput(args.thinkingLevel);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    thinkingLevel = res.value;
  }

  let defaultEnv: string | undefined;
  if (args.defaultEnv !== undefined) {
    const res = resolveDefaultEnvInput(args.defaultEnv);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    defaultEnv = res.value;
  }

  let maxDepth: number | undefined;
  if (args.maxDepth !== undefined) {
    const res = resolveMaxDepthInput(args.maxDepth);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    maxDepth = res.value;
  }

  let plugins: PluginOverride | undefined;
  if (args.plugins !== undefined) {
    const res = resolvePluginsInput(ctx.services, args.plugins);
    if (!res.ok) return toolError(`创建 Bot 失败：${res.error}`);
    plugins = res.value;
  }

  const template = args.template?.trim() || undefined;
  const id = args.id?.trim() || undefined;
  const title = args.title !== undefined ? args.title.trim().slice(0, 80) : undefined;

  let bot: BotConfig;
  try {
    if (template) {
      if (!ctx.services.store.getTemplate(template)) {
        return toolError(`创建 Bot 失败：模板「${template}」不存在。请先用 templates.list 查看可用模板。`);
      }
      bot = ctx.services.store.createBotFromTemplate(template, {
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
        inheritSecurity: false,
      });
    } else {
      bot = ctx.services.store.createBot({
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
      });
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

async function handleBotsUpdate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

  if (args.group !== undefined) {
    const res = resolveGroupInput(ctx.services, args.group);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.group = res.value;
    patchKeys.push('group');
  }

  if (args.workspace !== undefined) {
    const res = resolveWorkspaceInput(ctx.services, args.workspace, existing.workspace);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.workspace = res.value;
    patchKeys.push('workspace');
  }

  if (args.model !== undefined) {
    const res = resolveModelRef(ctx.services, args.model);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.model = res.value;
    patchKeys.push('model');
  }

  if (args.fallbackModel !== undefined) {
    const res = resolveFallbackModelInput(ctx.services, args.fallbackModel);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.fallbackModel = res.value;
    patchKeys.push('fallbackModel');
  }

  if (args.thinkingLevel !== undefined) {
    const res = resolveThinkingLevelInput(args.thinkingLevel);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.thinkingLevel = res.value;
    patchKeys.push('thinkingLevel');
  }

  if (args.defaultEnv !== undefined) {
    const res = resolveDefaultEnvInput(args.defaultEnv);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.defaultEnv = res.value;
    patchKeys.push('defaultEnv');
  }

  if (args.maxDepth !== undefined) {
    const res = resolveMaxDepthInput(args.maxDepth);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.maxDepth = res.value;
    patchKeys.push('maxDepth');
  }

  if (args.plugins !== undefined) {
    const res = resolvePluginsInput(ctx.services, args.plugins, existing.plugins);
    if (!res.ok) return toolError(`更新 Bot 失败：${res.error}`);
    next.plugins = res.value;
    patchKeys.push('plugins');
  }

  if (args.pinned !== undefined) {
    next.pinned = args.pinned === true ? true : undefined;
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

async function handleBotsDelete(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleBotsClone(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleGroupsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
  const groups = ctx.services.store.listGroups();
  if (groups.length === 0) {
    return toolOk('当前暂无任何分组。可使用 groups.create 创建新分组。', { count: 0, groups: [] });
  }
  return toolOk(
    `当前共有 ${groups.length} 个分组：\n\n` + groups.map((g) => `- **${g.name}** (\`${g.id}\`)${g.pinned ? ' [置顶]' : ''}`).join('\n'),
    { count: groups.length, groups },
  );
}

async function handleGroupsCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleGroupsUpdate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleGroupsDelete(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleWorkspacesList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleWorkspacesCreate(args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleTemplatesList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

async function handleModelsList(_args: PlatformToolArgs, ctx: ActionContext): Promise<ToolExecutionResult<any>> {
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

const ACTION_HANDLERS: Record<string, ActionHandler> = {
  'bots.list': handleBotsList,
  'bots.get': handleBotsGet,
  'bots.create': handleBotsCreate,
  'bots.update': handleBotsUpdate,
  'bots.delete': handleBotsDelete,
  'bots.clone': handleBotsClone,
  'groups.list': handleGroupsList,
  'groups.create': handleGroupsCreate,
  'groups.update': handleGroupsUpdate,
  'groups.delete': handleGroupsDelete,
  'workspaces.list': handleWorkspacesList,
  'workspaces.create': handleWorkspacesCreate,
  'templates.list': handleTemplatesList,
  'models.list': handleModelsList,
};

export function createPlatformPlugin(services: PluginServices) {
  const platformTool = defineTool({
    name: 'platform',
    deferred: true,
    // 规格 §2.4 定的 76 字：动作清单挪进 `action` 的参数描述。
    description: renderPrompt('tools/platform'),
    parameters: obj({
      action: str({
        description:
          'bots.list / bots.get / bots.create / bots.update / bots.delete（移入回收站，禁删自身） / bots.clone / groups.list / groups.create / groups.update / groups.delete / workspaces.list / workspaces.create / templates.list / models.list。',
      }),
      id: opt(str({ description: '目标 Bot 或分组的 id；bots.create 时可选指定，bots.get/update/delete/clone 与 groups.update/delete 必填。' })),
      name: opt(str({ description: 'Bot、分组或工作目录名称；bots.create、bots.clone、groups.create、workspaces.create 必填。' })),
      title: opt(str({ description: 'Bot 职位或头衔说明；bots.update 传空串可清空。' })),
      template: opt(str({ description: '模板 id，来自 templates.list，供 bots.create 使用。' })),
      soul: opt(str({ description: 'Bot 的人设正文 (SOUL.md)。' })),
      group: opt(str({ description: '分组 id，必须是已有分组；bots.update 传空串可移出分组。' })),
      workspace: opt(str({ description: '工作目录 id 或已有登记路径；bots.update 传空串可恢复独立主目录。' })),
      model: opt(str({ description: '主模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可恢复跟随全局默认。' })),
      fallbackModel: opt(str({ description: '备用模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可清空。' })),
      thinkingLevel: opt(str({ description: '思考深度（off/minimal/low/medium/high/xhigh/max）；bots.update 传空串可恢复默认。' })),
      defaultEnv: opt(str({ description: '默认运行环境 id（env_list 可查）或 local；bots.update 传空串或 local 可恢复本机。' })),
      maxDepth: opt(num({ description: '协作最大层级（1 到 10 整数）；bots.update 传 0 可清除覆盖恢复默认。' })),
      plugins: opt(
        obj(
          {
            add: opt(arr(str(), { description: '要为该 Bot 强制开启的插件 id 列表。' })),
            remove: opt(arr(str(), { description: '要为该 Bot 关闭的非系统必选插件 id 列表。' })),
          },
          { description: 'Bot 级插件开关覆盖（add/remove）。' },
        ),
      ),
      pinned: opt(bool({ description: '是否置顶（用于 bots.update / groups.update）。' })),
      path: opt(str({ description: '工作目录的本地绝对路径（workspaces.create 必填）。' })),
      description: opt(str({ description: '工作目录描述（workspaces.create 可选）。' })),
      copyMemory: opt(bool({ description: 'bots.clone 时是否复制长期记忆，默认 false。' })),
      copySkills: opt(bool({ description: 'bots.clone 时是否复制私有技能，默认 false。' })),
    }),
    execute: async (rawArgs, api): Promise<ToolExecutionResult<any>> => {
      const args = rawArgs as PlatformToolArgs;
      const action = (args.action ?? '').trim().toLowerCase();
      const handler = ACTION_HANDLERS[action];
      if (!handler) {
        return toolError(
          `未知操作 \`${args.action || '(空)'}\`。可用 actions:\n` +
            `- \`bots.list\` / \`bots.get\`: 查看智能体列表或单个详情 (id)\n` +
            `- \`bots.create\`: 创建智能体 (name, id?, template?, title?, soul?, group?, workspace?, model?, fallbackModel?, thinkingLevel?, defaultEnv?, maxDepth?, plugins?)\n` +
            `- \`bots.update\`: 更新智能体 (id, name?, title?, soul?, group?, workspace?, model?, fallbackModel?, thinkingLevel?, defaultEnv?, maxDepth?, plugins?, pinned?)\n` +
            `- \`bots.delete\`: 删除智能体到回收站 (id，不可删自身)\n` +
            `- \`bots.clone\`: 克隆智能体 (id, name, copyMemory?, copySkills?)\n` +
            `- \`groups.list\` / \`groups.create\` / \`groups.update\` / \`groups.delete\`: 管理分组\n` +
            `- \`workspaces.list\` / \`workspaces.create\`: 管理工作目录\n` +
            `- \`templates.list\` / \`models.list\`: 查看可用模板与模型目录`,
        );
      }

      const conversationId =
        api?.conversationId !== undefined && api?.conversationId !== null && String(api.conversationId).trim() !== ''
          ? String(api.conversationId).trim()
          : null;
      const taskId =
        api?.taskId !== undefined && api?.taskId !== null && String(api.taskId).trim() !== ''
          ? String(api.taskId).trim()
          : null;
      const hasConversationId = conversationId !== null;
      const callerBotId = await resolveCallerBotId(services, conversationId);
      return await handler(args, { services, callerBotId, hasConversationId, conversationId, taskId });
    },
  });

  return defineExtension({
    name: 'platform',
    tools: [platformTool],
    // G-7 用量采集（R-01 段 2）：`generation` 的 `afterRun`。挂在 `platform` 这个 alwaysOn 扩展上，是为了让**已经
    // 存在的会话**（agent 文档里只存扩展名）当天就带上它，见 `usage.ts` 文件头第 1 条。
    hooks: [createUsageHook(services)],
  });
}
