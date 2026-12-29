import {
  scheduledDeliveryOf,
  type BotConfig,
  type ScheduledContext,
} from '../../../domain/types.js';
import type { RoutineCompletion } from '../../routine-outcome.js';
import type { PluginServices } from '../../services.js';
import {
  deliverText,
  formatRoutineModelText,
  formatRunLine,
  formatScheduleLine,
  formatTs,
  requiredScheduleId,
} from '../formatting.js';
import type { BridgeToolResult } from '../types.js';

export function runRoutineListTool(services: PluginServices, bot: BotConfig): BridgeToolResult {
  const list = services.listScheduledTasks(bot.id);
  if (list.length === 0) {
    return { text: `当前 Bot（${bot.name}）还没有任何定时任务。` };
  }
  return {
    text: `当前 Bot（${bot.name}）共有 ${list.length} 个定时任务：\n\n${list.map(formatScheduleLine).join('\n\n')}`,
  };
}

function parseBridgeModelArg(
  raw: unknown,
  allowNull: boolean,
): { ok: true; value: string | { provider: string; modelId: string } | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, message: '参数 model 类型无效，请传入模型 ID 字符串或 { provider, modelId } 对象。' };
  }
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const { provider, modelId } = raw as { provider?: unknown; modelId?: unknown };
    if (typeof provider === 'string' && typeof modelId === 'string') {
      return { ok: true, value: { provider, modelId } };
    }
  }
  return {
    ok: false,
    message: allowNull
      ? '参数 model 类型无效，请传入模型 ID 字符串、{ provider, modelId } 对象或 null/空串。'
      : '参数 model 类型无效，请传入模型 ID 字符串或 { provider, modelId } 对象。',
  };
}

function parseBridgeThinkingArg(
  raw: unknown,
  allowNull: boolean,
): { ok: true; value: string | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) {
    return allowNull
      ? { ok: true, value: null }
      : { ok: false, message: '参数 thinkingLevel 必须为字符串。' };
  }
  if (typeof raw === 'string') return { ok: true, value: raw };
  return {
    ok: false,
    message: allowNull ? '参数 thinkingLevel 必须为字符串或 null。' : '参数 thinkingLevel 必须为字符串。',
  };
}

export async function runRoutineCreateTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const context = args.context === 'fresh' || args.context === 'continue' ? (args.context as ScheduledContext) : undefined;
  const deliver = scheduledDeliveryOf(typeof args.deliver === 'string' ? args.deliver : undefined);
  const parsedModel = parseBridgeModelArg(args.model, false);
  if (!parsedModel.ok) return { text: `创建定时任务失败：${parsedModel.message}`, isError: true };
  const parsedThinking = parseBridgeThinkingArg(args.thinkingLevel, false);
  if (!parsedThinking.ok) return { text: `创建定时任务失败：${parsedThinking.message}`, isError: true };
  const model = parsedModel.value;
  const thinkingLevel = parsedThinking.value;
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
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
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
      `- 送达：${deliverText(s.deliver)}\n` +
      `- 模型：${formatRoutineModelText(s)}`,
  };
}

export async function runRoutineUpdateTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const id = requiredScheduleId(args);
  if (!id) {
    return { text: '这个工具需要提供定时任务 id（可先用 routine_list 查看当前 Bot 的定时任务）。', isError: true };
  }
  const deliver = scheduledDeliveryOf(typeof args.deliver === 'string' ? args.deliver : undefined);
  const parsedModel = parseBridgeModelArg(args.model, true);
  if (!parsedModel.ok) return { text: `更新失败：${parsedModel.message}`, isError: true };
  const parsedThinking = parseBridgeThinkingArg(args.thinkingLevel, true);
  if (!parsedThinking.ok) return { text: `更新失败：${parsedThinking.message}`, isError: true };
  const model = parsedModel.value;
  const thinkingLevel = parsedThinking.value;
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
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    },
    bot.id,
  );
  if (res.ok === false) {
    return { text: `更新失败：${res.message}`, isError: true };
  }
  const s = res.schedule;
  return {
    text: `已更新定时任务「${s.title}」（\`${s.id}\`）：${s.scheduleSummary}，状态：${s.enabled ? '启用中' : '已暂停'}，下次执行：${formatTs(s.nextRunAt, s.timezone)}，送达：${deliverText(s.deliver)}，模型：${formatRoutineModelText(s)}。`,
  };
}

export async function runRoutinePauseTool(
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

export async function runRoutineResumeTool(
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

export async function runRoutineDeleteTool(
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

export async function runRoutineRunNowTool(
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

export async function runRoutineCancelRunTool(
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

export function runRoutineHistoryTool(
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

export function runRoutineCompleteTool(
  conversationId: string,
  args: Record<string, unknown>,
  onRoutineComplete?: (conversationId: string, completion: RoutineCompletion) => void,
): BridgeToolResult {
  if (typeof args.notify !== 'boolean') {
    return { text: 'notify 必须是 true 或 false。', isError: true };
  }
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!summary) {
    return { text: 'summary 不能为空：写一两句结论。', isError: true };
  }
  onRoutineComplete?.(conversationId, { notify: args.notify, summary });
  return {
    text: args.notify
      ? '已记录：这次会送到主对话，由主对话处理。本轮到此结束，不要再输出正文。'
      : '已记录：这次不找人，结论只进执行记录。本轮到此结束，不要再输出正文。',
  };
}
