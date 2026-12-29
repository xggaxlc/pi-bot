import { getEnvironment, loadEnvironments } from '../../domain/environments.js';
import {
  THINKING_LEVELS,
  type BotConfig,
  type ModelRef,
  type PluginOverride,
  type ThinkingLevel,
} from '../../domain/types.js';
import type { PluginServices } from '../../runtime/services.js';
import type { PlatformPluginsPatch, Validation } from './types.js';

export function formatModelRef(ref?: ModelRef): string {
  return ref ? `${ref.provider}/${ref.modelId}` : '跟随全局默认';
}

/** `bots.get` / `bots.create` 等文案里的 ACP 绑定：有则展示 agentId / model / thinkingLevel，无则写「无」。 */
export function formatAcpBinding(
  agentId: string | undefined,
  acpModel: string | undefined,
  acpThinkingLevel: string | undefined,
): string {
  if (!agentId) return '无';
  const extras = [
    acpModel ? `模型 \`${acpModel}\`` : undefined,
    acpThinkingLevel ? `档位 \`${acpThinkingLevel}\`` : undefined,
  ].filter((item): item is string => item !== undefined);
  return extras.length > 0 ? `\`${agentId}\`（${extras.join('，')}）` : `\`${agentId}\``;
}

export function resolveModelRef(services: PluginServices, raw: string): Validation<ModelRef | undefined> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  // 仅从已配置的模型目录（models.list）解析，避免写入未配置厂商的内置目录模型导致运行时鉴权报错（G-14）。
  // Match full `provider/id` before bare `id`, same precedence as `ModelManager.resolve()` (#1220).
  const models = services.listModels();
  const hit =
    models.find((m) => `${m.provider}/${m.id}` === trimmed) ??
    models.find((m) => m.id === trimmed);
  if (!hit) {
    return { ok: false, error: `未找到已配置的模型「${trimmed}」，请先使用 models.list 查看可用模型。` };
  }
  return { ok: true, value: { provider: hit.provider, modelId: hit.id } };
}

export function resolveFallbackModelInput(services: PluginServices, raw: string): Validation<string | undefined> {
  const resolved = resolveModelRef(services, raw);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    value: resolved.value ? `${resolved.value.provider}/${resolved.value.modelId}` : undefined,
  };
}

export function resolveThinkingLevelInput(raw: string): Validation<ThinkingLevel | undefined> {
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

export function resolveDefaultEnvInput(raw: string): Validation<string | undefined> {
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

export function resolveMaxDepthInput(raw: number): Validation<number | undefined> {
  if (raw === 0) return { ok: true, value: undefined };
  if (!Number.isInteger(raw) || raw < 1 || raw > 10) {
    return { ok: false, error: 'maxDepth 必须是 1 到 10 之间的整数（传 0 可清除覆盖恢复默认）。' };
  }
  return { ok: true, value: raw };
}

export function normalizePluginIdList(raw: unknown, field: 'add' | 'remove'): Validation<string[]> {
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

export function resolvePluginsInput(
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

export function resolveGroupInput(services: PluginServices, raw: string): Validation<string | null> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!services.store.getGroup(trimmed)) {
    return { ok: false, error: `分组「${trimmed}」不存在。请先使用 groups.list 查看可用分组或 groups.create 创建。` };
  }
  return { ok: true, value: trimmed };
}

/** 对模型返回的安全 Bot 摘要：刻意不暴露 security / overrides 等权限控制字段。 */
export function botSummary(bot: BotConfig, services: PluginServices, callerBotId?: string) {
  return {
    id: bot.id,
    name: bot.name,
    title: bot.title,
    isSelf: callerBotId === bot.id,
    group: bot.group ?? null,
    cwd: services.store.resolveCwd(bot),
    model: bot.model ?? null,
    fallbackModel: bot.fallbackModel ?? null,
    thinkingLevel: bot.thinkingLevel ?? null,
    acpAgentId: bot.acpAgentId ?? null,
    acpModel: bot.acpModel ?? null,
    acpThinkingLevel: bot.acpThinkingLevel ?? null,
    defaultEnv: bot.defaultEnv ?? null,
    maxDepth: bot.maxDepth ?? null,
    plugins: bot.plugins ?? null,
    pinned: bot.pinned === true,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}
