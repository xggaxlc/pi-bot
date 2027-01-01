import type { BotConfig } from '../../../domain/types.js';
import { createRoutineWorkerPlugin } from '../../../plugins/routine-worker.js';
import { createSchedulePlugin, formatScheduleLine } from '../../../plugins/schedule.js';
import type { RoutineCompletion } from '../../routines/outcome.js';
import type { PluginServices } from '../../services.js';
import { buildBridgeToolApi, executePluginTool, validateToolArgs } from '../plugin-adapter.js';
import type { BridgeToolResult } from '../types.js';

function servicesWithBotWhoIs(services: PluginServices, bot: BotConfig): PluginServices {
  return {
    ...services,
    whoIs: async () => ({
      bot,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
  } as PluginServices;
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

async function runScheduleTool(
  services: PluginServices,
  bot: BotConfig,
  toolName: string,
  args: Record<string, unknown>,
  conversationId = '',
  options: { modelThinkingPrevalidated?: boolean } = {},
): Promise<BridgeToolResult> {
  const plugin = createSchedulePlugin(servicesWithBotWhoIs(services, bot));
  // ACP `model` additionally allows `{ provider, modelId }` and `null` (update), validated above by
  // `parseBridgeModelArg` / `parseBridgeThinkingArg`; native schema declares `model` as string-only.
  // Validate all other fields against native schema, then pass the parsed values through.
  if (options.modelThinkingPrevalidated) {
    const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
    if (!tool) return { text: `Error: 未知工具 ${toolName}`, isError: true };
    const { model: _model, thinkingLevel: _thinkingLevel, ...rest } = args;
    const checked = validateToolArgs(tool, rest);
    if (!checked.ok) return checked.result;
  }
  return await executePluginTool({
    plugin,
    toolName,
    args,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
    validate: !options.modelThinkingPrevalidated,
  });
}

/** 保持同步签名（既有测试直调），复用原生 `schedule.ts` 的 `formatScheduleLine`。 */
export function runRoutineListTool(services: PluginServices, bot: BotConfig): BridgeToolResult {
  const list = services.listScheduledTasks(bot.id);
  if (list.length === 0) {
    return { text: `当前 Bot（${bot.name}）还没有任何定时任务。` };
  }
  return {
    text: `当前 Bot（${bot.name}）共有 ${list.length} 个定时任务：\n\n${list.map(formatScheduleLine).join('\n\n')}`,
  };
}

export async function runRoutineCreateTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const parsedModel = parseBridgeModelArg(args.model, false);
  if (!parsedModel.ok) return { text: `创建定时任务失败：${parsedModel.message}`, isError: true };
  const parsedThinking = parseBridgeThinkingArg(args.thinkingLevel, false);
  if (!parsedThinking.ok) return { text: `创建定时任务失败：${parsedThinking.message}`, isError: true };
  const normalized: Record<string, unknown> = {
    ...args,
    ...(parsedModel.value !== undefined ? { model: parsedModel.value } : {}),
    ...(parsedThinking.value !== undefined ? { thinkingLevel: parsedThinking.value } : {}),
  };
  return await runScheduleTool(services, bot, 'routine_create', normalized, '', {
    modelThinkingPrevalidated: true,
  });
}

export async function runRoutineUpdateTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const parsedModel = parseBridgeModelArg(args.model, true);
  if (!parsedModel.ok) return { text: `更新失败：${parsedModel.message}`, isError: true };
  const parsedThinking = parseBridgeThinkingArg(args.thinkingLevel, true);
  if (!parsedThinking.ok) return { text: `更新失败：${parsedThinking.message}`, isError: true };
  const normalized: Record<string, unknown> = {
    ...args,
    ...(parsedModel.value !== undefined ? { model: parsedModel.value } : {}),
    ...(parsedThinking.value !== undefined ? { thinkingLevel: parsedThinking.value } : {}),
  };
  return await runScheduleTool(services, bot, 'routine_update', normalized, '', {
    modelThinkingPrevalidated: true,
  });
}

export async function runRoutinePauseTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_pause', args);
}

export async function runRoutineResumeTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_resume', args);
}

export async function runRoutineDeleteTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_delete', args);
}

export async function runRoutineRunNowTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_run_now', args);
}

export async function runRoutineCancelRunTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_cancel_run', args);
}

export async function runRoutineHistoryTool(
  services: PluginServices,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runScheduleTool(services, bot, 'routine_history', args);
}

export async function runRoutineCompleteTool(
  conversationId: string,
  args: Record<string, unknown>,
  onRoutineComplete?: (conversationId: string, completion: RoutineCompletion) => void,
): Promise<BridgeToolResult> {
  return await executePluginTool({
    plugin: createRoutineWorkerPlugin(),
    toolName: 'routine_complete',
    args,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: 'acp', kind: 'task', taskId: 'sched:acp' },
    }),
    validate: true,
    mapResult: (raw, converted) => {
      const details = raw.details as { notify?: unknown; summary?: unknown } | undefined;
      if (!raw.isError && typeof details?.notify === 'boolean' && typeof details?.summary === 'string') {
        onRoutineComplete?.(conversationId, { notify: details.notify, summary: details.summary });
      }
      return converted;
    },
  });
}
