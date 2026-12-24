import { randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { AppThread } from '../../domain/docs.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { resolveSettings } from '../../domain/settings.js';
import { isLocalEnvId } from '../conversation-env.js';
import { formatSwarmCoordinatorTaskId, formatSwarmTaskId } from '../session-kind.js';
import { listAcpAgentsStatus } from '../acp-manager.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import {
  resolveAcpSubagentModel,
  resolveConfiguredSubagentModel,
  resolveSubagentModelAndThinking,
} from '../work-subagent-model.js';
import type { ThreadSummary } from '../threads.js';
import {
  DEFAULT_DEADLINE_MIN,
  DEFAULT_MAX_AUTO_WAKES,
  DEFAULT_MAX_BOARD_MESSAGES,
  DEFAULT_MAX_CHILDREN_PER_MEMBER,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_MEMBERS,
  SWARM_MAX_AUTO_WAKES_CAP,
  SWARM_MAX_BOARD_MESSAGES_CAP,
  SWARM_MAX_CHILDREN_PER_MEMBER_CAP,
  SWARM_MAX_CONCURRENT_CAP,
  SWARM_MAX_DEADLINE_MIN,
  SWARM_MAX_DEPTH_CAP,
  SWARM_MAX_IDLE_TIMEOUT_MIN,
  SWARM_MAX_MEMBERS_CAP,
  SWARM_TURN_IDLE_TIMEOUT_MS,
  type CreateSwarmInput,
  type SwarmServiceDeps,
} from './types.js';

export function resolveSwarmBudgets(botId: string, input: Partial<CreateSwarmInput> = {}) {
  const s = resolveSettings(botId).values;
  const maxMembers = clampPositiveInt(input.maxMembers, clampPositiveInt(s['swarm.maxMembers'], DEFAULT_MAX_MEMBERS, 1, SWARM_MAX_MEMBERS_CAP), 1, SWARM_MAX_MEMBERS_CAP);
  const maxConcurrent = clampPositiveInt(input.maxConcurrent, clampPositiveInt(s['swarm.maxConcurrent'], DEFAULT_MAX_CONCURRENT, 1, SWARM_MAX_CONCURRENT_CAP), 1, Math.min(SWARM_MAX_CONCURRENT_CAP, maxMembers));
  const maxBoardMessages = clampPositiveInt(input.maxBoardMessages, clampPositiveInt(s['swarm.maxBoardMessages'], DEFAULT_MAX_BOARD_MESSAGES, 10, SWARM_MAX_BOARD_MESSAGES_CAP), 10, SWARM_MAX_BOARD_MESSAGES_CAP);
  const maxAutoWakes = clampPositiveInt(input.maxAutoWakes, clampPositiveInt(s['swarm.maxAutoWakes'], DEFAULT_MAX_AUTO_WAKES, 4, SWARM_MAX_AUTO_WAKES_CAP), 4, SWARM_MAX_AUTO_WAKES_CAP);
  const maxDepth = clampPositiveInt(input.maxDepth, clampPositiveInt(s['swarm.maxDepth'], DEFAULT_MAX_DEPTH, 1, SWARM_MAX_DEPTH_CAP), 1, SWARM_MAX_DEPTH_CAP);
  const maxChildrenPerMember = clampPositiveInt(input.maxChildrenPerMember, clampPositiveInt(s['swarm.maxChildrenPerMember'], DEFAULT_MAX_CHILDREN_PER_MEMBER, 1, SWARM_MAX_CHILDREN_PER_MEMBER_CAP), 1, Math.min(SWARM_MAX_CHILDREN_PER_MEMBER_CAP, maxMembers));
  const deadlineMin = clampPositiveInt(input.deadlineMin, clampPositiveInt(s['swarm.deadlineMin'], DEFAULT_DEADLINE_MIN, 5, SWARM_MAX_DEADLINE_MIN), 5, SWARM_MAX_DEADLINE_MIN);
  return { maxMembers, maxConcurrent, maxBoardMessages, maxAutoWakes, maxDepth, maxChildrenPerMember, deadlineMin };
}

/**
 * Swarm 成员单轮的空闲超时（ms）：每次 wake 实时读 `swarm.idleTimeoutMin`（按 `swarm.botId` 解析全局 + 单 Bot 覆写），
 * 改设置后下一轮生效；`overrideMs` 是测试覆盖，含义同样是空闲超时 ms。
 */
export function resolveSwarmIdleTimeoutMs(botId: string, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return Math.max(1, Math.floor(overrideMs));
  }
  const minutes = Number(resolveSettings(botId).values['swarm.idleTimeoutMin']);
  if (!Number.isFinite(minutes) || minutes <= 0) return SWARM_TURN_IDLE_TIMEOUT_MS;
  return Math.max(1, Math.min(SWARM_MAX_IDLE_TIMEOUT_MIN, Math.floor(minutes))) * 60_000;
}

const bgCtx: Context = BACKGROUND_CONTEXT;

export function newSwarmId(): string {
  return `sw_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

export function clampPositiveInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function parseThinkingLevel(
  raw: string | undefined,
): { ok: true; value?: ThinkingLevel } | { ok: false; message: string } {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return { ok: true };
  if (!(THINKING_LEVELS as readonly string[]).includes(trimmed)) {
    return { ok: false, message: `无效的思考等级「${raw}」：可选 ${THINKING_LEVELS.join(' / ')}。` };
  }
  return { ok: true, value: trimmed as ThinkingLevel };
}

export const SWARM_MODEL_DESC_MANAGER =
  'add/model 可选：原生模型 provider/modelId 或唯一模型 id，或 ACP 模型 acp:<agentId>/<modelId>（ACP 成员 model 仅限同引擎内切换）。';

export const SWARM_MODEL_DESC_MEMBER =
  'add 可选：原生模型 provider/modelId 或唯一模型 id，或 ACP 模型 acp:<agentId>/<modelId>（省略 acpAgentId 且未探测时请显式传 acpAgentId 或 acp:<agentId>/<modelId>）。';

export const SWARM_ACP_AGENT_ID_DESC_MANAGER =
  'add 可选：外部 ACP 智能体 id，如 antigravity/codex/codebuddy；与 fork 互斥，可与 model/thinkingLevel 同传覆写。ACP Bot 省略且未指定原生 model 时默认继承主 Bot 的 ACP 引擎。';

export const SWARM_ACP_AGENT_ID_DESC_MEMBER =
  'add 可选：外部 ACP 智能体 id，如 antigravity/codex/codebuddy；与 fork 互斥，可与 model/thinkingLevel 同传覆写（仅限自己子树内派发，ACP Bot 省略且未指定原生 model 时默认继承主 Bot 的 ACP 引擎）。';

export function resolveNativeModel(
  models: SwarmServiceDeps['models'],
  raw: string,
): { ok: true; model: ModelRef } | { ok: false; message: string } {
  return resolveConfiguredSubagentModel(models, raw);
}

function validateEnabledAcpAgent(
  acpAgentId: string,
  customAcpPath?: string,
): { ok: true; acpAgentId: string } | { ok: false; message: string } {
  const agents = loadAcpConfig(customAcpPath).acpAgents ?? {};
  const available = Object.entries(agents)
    .filter(([, cfg]) => cfg.enabled !== false)
    .map(([id]) => id);
  const availableText = available.length > 0 ? available.join('、') : '（无）';
  // 只看自有键：`agents[acpAgentId]` 会让 `toString` / `constructor` 等原型链键取到 Object.prototype 上的函数。
  const entry = Object.hasOwn(agents, acpAgentId) ? agents[acpAgentId] : undefined;
  if (!entry) {
    return { ok: false, message: `未知的 ACP 智能体「${acpAgentId}」。可用：${availableText}。` };
  }
  if (entry.enabled === false) {
    return { ok: false, message: `ACP 智能体「${acpAgentId}」已停用，请在「设置 → ACP 智能体」中启用后再添加。可用：${availableText}。` };
  }
  return { ok: true, acpAgentId };
}

/**
 * `addMembers` 的 `acpAgentId` 解析与校验：
 * - 显式传入 `acpAgentId`：要求本机环境（local）、不能与 `fork` 同传、必须是 acp.json 里的**自有**键且启用；可与 `model` / `thinkingLevel` 同传覆写。
 * - 省略 `acpAgentId` 且所属 Bot 绑定了 ACP 引擎：
 *   - 远程环境或带 `fork` 时保持原生成员语义（ACP 仅在本机跑且暂不支持 fork）。
 *   - 未指定 `model` 时默认继承主 Bot 的 ACP 引擎（仅传 `thinkingLevel` 也继承）。
 *   - 指定 `model` 时：`acp:...` 前缀走主 Bot ACP 引擎（跨引擎前缀由后续 `resolveAcpSubagentModel` 拦截）；
 *     匹配原生模型目录时按显式原生模型走；否则若命中主 Bot ACP 可用模型则继承主 Bot ACP 引擎。
 */
export function resolveMemberAcpAgent(input: {
  acpAgentId?: unknown;
  botAcpAgentId?: string;
  envId?: string;
  model?: string;
  thinkingLevel?: string;
  fork?: string;
  models?: SwarmServiceDeps['models'];
  customAcpPath?: string;
}): { ok: true; acpAgentId?: string } | { ok: false; message: string } {
  const explicitAcpId = typeof input.acpAgentId === 'string' ? input.acpAgentId.trim() : '';
  const envId = (input.envId ?? '').trim();
  const fork = (input.fork ?? '').trim();
  const rawModel = (input.model ?? '').trim();

  if (explicitAcpId) {
    // ACP 引擎（src/runtime/acp/**）没有 env 概念：外部智能体只会在本机运行，不能接入远程 Swarm。
    if (!isLocalEnvId(envId)) {
      return {
        ok: false,
        message:
          `ACP 智能体成员只支持本机环境（local）的 Swarm：当前 Swarm 在远程环境「${envId}」上，外部智能体只会在本机运行。` +
          '远程环境请改用原生模型成员（传 model 指定模型）。',
      };
    }
    if (fork) {
      return { ok: false, message: '暂不支持 fork ACP 智能体成员（acpAgentId 与 fork 互斥）。' };
    }
    return validateEnabledAcpAgent(explicitAcpId, input.customAcpPath);
  }

  const botAcpId = (input.botAcpAgentId ?? '').trim();
  if (!botAcpId || !isLocalEnvId(envId) || fork) {
    return { ok: true };
  }
  if (!rawModel || rawModel.toLowerCase().startsWith('acp:')) {
    return validateEnabledAcpAgent(botAcpId, input.customAcpPath);
  }

  const nativeMatch = resolveConfiguredSubagentModel(input.models, rawModel);
  if (nativeMatch.ok) {
    return { ok: true };
  }

  const acpModels = listAcpAgentsStatus(input.customAcpPath).find((a) => a.id === botAcpId)?.models ?? [];
  if (acpModels.length > 0) {
    const acpMatch = resolveAcpSubagentModel(botAcpId, rawModel, acpModels);
    if (acpMatch.ok) {
      return validateEnabledAcpAgent(botAcpId, input.customAcpPath);
    }
    return {
      ok: false,
      message: `模型「${rawModel}」既不在原生模型目录中，也不在主 Bot ACP 智能体「${botAcpId}」的可用列表中。${acpMatch.message}`,
    };
  }
  return {
    ok: false,
    message:
      `模型「${rawModel}」不在原生模型目录中，且主 Bot 的 ACP 智能体「${botAcpId}」尚未探测到可用模型列表；` +
      `请先探测该智能体可用模型，或显式传 acpAgentId="${botAcpId}" / model="acp:${botAcpId}/${rawModel}"。`,
  };
}

/**
 * 非工具路径（HTTP / API）给 ACP Bot 开 Swarm 时没有原生协调者回合可跑：ACP DM 不消费 durable input queue，
 * 直接 `conversation.submit({type:'input'})` 会绕过 ACP 队列。要求走主对话工具/快捷指令路径
 * （工具 create 传 `skipKickoff: true`，由 ACP 协调者自己接管）。
 */
export function acpCoordinatorKickoffError(bot: BotConfig, skipKickoff?: boolean): string | undefined {
  if (!bot.acpAgentId?.trim() || skipKickoff) return undefined;
  return 'ACP Bot 的 Swarm 请在主对话用 /skill:swarm 或 swarm 工具创建（ACP 协调者不走原生 kickoff）。';
}

export function resolveMemberModelAndThinking(
  models: SwarmServiceDeps['models'],
  bot: BotConfig,
  rawModel?: string,
  rawThinking?: string,
  acpAgentId?: string,
  options?: {
    inheritedModel?: ModelRef;
    inheritedModelName?: string;
    inheritedThinking?: ThinkingLevel;
    customAcpPath?: string;
  },
):
  | {
      ok: true;
      model?: ModelRef;
      modelName?: string;
      thinkingLevel?: ThinkingLevel;
      sessionModel?: ModelRef;
      sessionModelName?: string;
      sessionThinkingLevel?: ThinkingLevel;
      clearSessionThinkingLevel?: boolean;
    }
  | { ok: false; message: string } {
  const targetAcpId = acpAgentId?.trim();
  if (targetAcpId) {
    // 同引擎继承主 Bot 的 acpModel/acpThinkingLevel；跨引擎（或宿主是原生 Bot）清空以免模型 ID 不匹配。
    const sameEngine = targetAcpId === (bot.acpAgentId?.trim() ?? '');
    const botForResolve = sameEngine
      ? { ...bot, acpAgentId: targetAcpId }
      : { ...bot, acpAgentId: targetAcpId, acpModel: undefined, acpThinkingLevel: undefined };
    const resolved = resolveSubagentModelAndThinking({
      models,
      bot: botForResolve,
      rawModel,
      rawThinking,
      inheritedModel: options?.inheritedModel,
      inheritedModelName: options?.inheritedModelName,
      inheritedThinking: options?.inheritedThinking,
      customAcpPath: options?.customAcpPath,
    });
    if (!resolved.ok) return resolved;
    const rowModel =
      resolved.model && resolved.model.modelId && resolved.model.modelId !== 'default'
        ? resolved.model
        : undefined;
    return {
      ok: true,
      ...(rowModel ? { model: rowModel } : {}),
      ...(rowModel && resolved.modelName ? { modelName: resolved.modelName } : {}),
      ...(resolved.thinkingLevel !== undefined ? { thinkingLevel: resolved.thinkingLevel } : {}),
      ...(resolved.sessionModel ? { sessionModel: resolved.sessionModel } : {}),
      ...(resolved.sessionModel && resolved.sessionModelName ? { sessionModelName: resolved.sessionModelName } : {}),
      ...(resolved.sessionThinkingLevel !== undefined ? { sessionThinkingLevel: resolved.sessionThinkingLevel } : {}),
      ...(resolved.clearSessionThinkingLevel ? { clearSessionThinkingLevel: true } : {}),
    };
  }
  const thinkingParsed = parseThinkingLevel(rawThinking);
  if (!thinkingParsed.ok) return thinkingParsed;
  const trimmedModel = (rawModel ?? '').trim();
  let explicitModel: ModelRef | undefined;
  if (trimmedModel) {
    const resolved = resolveNativeModel(models, trimmedModel);
    if (!resolved.ok) return resolved;
    explicitModel = resolved.model;
  }
  const effectiveModel = explicitModel ?? bot.model ?? models?.defaultModelRef();
  const supported = models
    ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref)
    : () => [...THINKING_LEVELS];
  const clamp = models
    ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
    : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;
  const thinkingLevel = effectiveThinkingLevel(bot, effectiveModel, supported, clamp, thinkingParsed.value);
  return {
    ok: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    thinkingLevel,
  };
}

export function formatSwarmAvailableModels(
  models: SwarmServiceDeps['models'],
  bot: BotConfig,
  customAcpPath?: string,
): { ok: true; text: string } | { ok: false; message: string } {
  const sections: string[] = [];
  const botAcpId = bot.acpAgentId?.trim();
  if (botAcpId) {
    const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === botAcpId);
    const acpModels = acpStatus?.models ?? [];
    if (acpModels.length > 0) {
      const acpLines = acpModels.map((m) => {
        const levels = (m.thinkingLevels ?? []).map((l) => l.id).filter(Boolean);
        const suffix = levels.length > 0 ? `（支持思考等级：${levels.join('/')}）` : m.thinkingLevels?.length === 0 ? '（不支持思考等级）' : '';
        const display = m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id;
        return `- acp:${botAcpId}/${display}${suffix}`;
      });
      sections.push(`主 Bot ACP 模型（${botAcpId}，${acpModels.length} 个）：\n${acpLines.join('\n')}`);
    } else {
      sections.push(`主 Bot ACP 模型（${botAcpId}）：尚未探测到可用模型列表。`);
    }
  }
  if (!models) {
    if (sections.length > 0) return { ok: true, text: sections.join('\n\n') };
    return { ok: false, message: '模型目录未就绪。' };
  }
  const catalog = models.list();
  if (catalog.length === 0) {
    sections.push('当前没有已配置的可用原生模型。');
  } else {
    const lines = catalog.map((m) => {
      const levels = models.supportedThinkingLevels({ provider: m.provider, modelId: m.id });
      return `- ${m.provider}/${m.id}（支持思考等级：${levels.join('/')}）`;
    });
    sections.push(`可用原生模型（${catalog.length} 个）：\n${lines.join('\n')}`);
  }
  return { ok: true, text: sections.join('\n\n') };
}

export async function resolveAndApplyMemberSwitchModel(params: {
  deps: Pick<SwarmServiceDeps, 'models' | 'harness' | 'threads'>;
  bot: BotConfig;
  member: { conversationId: string; acpAgentId?: string };
  model?: string;
  thinkingLevel?: string;
  customAcpPath?: string;
}): Promise<
  | {
      ok: true;
      memberAcpId: string;
      modelProvider: string;
      modelId: string;
      thinkingLevel: string;
      label: string;
    }
  | { ok: false; message: string }
> {
  const memberAcpId = params.member.acpAgentId?.trim() ?? '';
  let inheritedModel: ModelRef | undefined;
  let inheritedModelName: string | undefined;
  let inheritedThinking: ThinkingLevel | undefined;
  if (memberAcpId) {
    const validAgent = validateEnabledAcpAgent(memberAcpId, params.customAcpPath);
    if (!validAgent.ok) return validAgent;

    const trimmedModel = (params.model ?? '').trim();
    if (trimmedModel && !trimmedModel.toLowerCase().startsWith('acp:')) {
      const acpModels = listAcpAgentsStatus(params.customAcpPath).find((a) => a.id === memberAcpId)?.models ?? [];
      if (acpModels.length === 0) {
        const nativeMatch = resolveConfiguredSubagentModel(params.deps.models, trimmedModel);
        if (nativeMatch.ok) {
          return {
            ok: false,
            message:
              `ACP 成员「${memberAcpId}」不支持跨引擎切换到原生模型「${trimmedModel}」；` +
              `如确实是该智能体的模型名，请先探测可用模型列表，或显式传 acp:${memberAcpId}/${trimmedModel}。`,
          };
        }
      }
    }

    // 以线程文档里的显式覆写为继承基准，避免把历史快照固化为永久覆写；读取失败直接报错，防 swarm_members 与 app.thread 脑裂。
    let threadDoc: { model?: { provider?: string; modelId?: string }; modelName?: string; thinkingLevel?: string } | undefined;
    try {
      threadDoc = await params.deps
        .harness()
        .snapshot(AppThread, conversationIdOf(params.member.conversationId), bgCtx);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `读取成员会话状态失败，已中止模型切换以避免状态不一致：${detail}` };
    }
    if (threadDoc?.model?.provider === `acp:${memberAcpId}` && threadDoc.model.modelId) {
      inheritedModel = { provider: threadDoc.model.provider, modelId: threadDoc.model.modelId };
      inheritedModelName =
        typeof threadDoc.modelName === 'string' && threadDoc.modelName.trim() ? threadDoc.modelName.trim() : undefined;
    }
    if (threadDoc?.thinkingLevel && (!threadDoc.model?.provider || threadDoc.model.provider === `acp:${memberAcpId}`)) {
      inheritedThinking = threadDoc.thinkingLevel as ThinkingLevel;
    }
  }
  const modelRes = resolveMemberModelAndThinking(
    params.deps.models,
    params.bot,
    params.model,
    params.thinkingLevel,
    memberAcpId || undefined,
    memberAcpId
      ? { inheritedModel, inheritedModelName, inheritedThinking, customAcpPath: params.customAcpPath }
      : undefined,
  );
  if (!modelRes.ok) return modelRes;
  const written = await params.deps.threads().setThreadAgentOverrides(params.member.conversationId, {
    model: memberAcpId ? modelRes.sessionModel : modelRes.model,
    ...(memberAcpId && modelRes.sessionModelName ? { modelName: modelRes.sessionModelName } : {}),
    thinkingLevel: memberAcpId ? modelRes.sessionThinkingLevel : modelRes.thinkingLevel,
    ...(memberAcpId && modelRes.clearSessionThinkingLevel ? { clearThinkingLevel: true } : {}),
  });
  const modelProvider = memberAcpId
    ? (modelRes.model?.provider ?? '')
    : (written.model?.provider ?? modelRes.model?.provider ?? '');
  const modelId = memberAcpId
    ? (modelRes.model?.modelId ?? '')
    : (written.model?.modelId ?? modelRes.model?.modelId ?? '');
  const thinkingLevel =
    memberAcpId && modelRes.clearSessionThinkingLevel
      ? ''
      : (written.thinkingLevel ?? modelRes.thinkingLevel ?? '');
  const label = memberAcpId
    ? `ACP:${memberAcpId}${modelId ? `/${modelId}` : ''}`
    : `${modelProvider ? `${modelProvider}/` : ''}${modelId || 'default'}`;
  return { ok: true, memberAcpId, modelProvider, modelId, thinkingLevel, label };
}

export async function latestEntryIdOf(conversation: Conversation): Promise<EntryId | undefined> {
  const page = await conversation.entries({ order: 'descending' }, 1, undefined, bgCtx);
  return page.items[0]?.id;
}

export async function openMemberConversation(params: {
  deps: Pick<SwarmServiceDeps, 'harness' | 'threads'>;
  bot: BotConfig;
  swarmId: string;
  memberName: string;
  title: string;
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  env?: string;
  depth?: number;
  parentName?: string;
  forkSourceConversationId?: string;
}): Promise<string> {
  const taskId = formatSwarmTaskId(params.swarmId, params.memberName);
  const threads = params.deps.threads();
  const harness = params.deps.harness();
  let written: ThreadSummary | undefined;

  if (params.forkSourceConversationId) {
    const sourceConv = await harness.conversation(conversationIdOf(params.forkSourceConversationId), bgCtx);
    if (!sourceConv) throw new Error(`找不到要 fork 的来源会话：${params.forkSourceConversationId}`);
    const tipId = await latestEntryIdOf(sourceConv);
    if (!tipId) throw new Error(`来源会话尚无消息记录，无法 fork：${params.forkSourceConversationId}`);
    const forked = await sourceConv.fork(
      tipId,
      {
        ownership: { kind: 'ownerless' },
        init: async (tx, id) => {
          written = await threads.applyThread(tx, id, {
            botId: params.bot.id,
            kind: 'task',
            taskId,
            title: params.title,
            depth: params.depth ?? 1,
            ...(params.parentName !== undefined ? { parentName: params.parentName } : {}),
            model: params.model,
            modelName: params.modelName,
            thinkingLevel: params.thinkingLevel,
            ...(params.env ? { env: params.env } : {}),
          });
        },
      },
      bgCtx,
    );
    if (written) threads.recordThread(written);
    return conversationKey(forked.id);
  }

  const created = await harness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, id) => {
        written = await threads.applyThread(tx, id, {
          botId: params.bot.id,
          kind: 'task',
          taskId,
          title: params.title,
          depth: params.depth ?? 1,
          ...(params.parentName !== undefined ? { parentName: params.parentName } : {}),
          model: params.model,
          modelName: params.modelName,
          thinkingLevel: params.thinkingLevel,
          ...(params.env ? { env: params.env } : {}),
        });
      },
    },
    bgCtx,
  );
  if (written) threads.recordThread(written);
  return conversationKey(created.id);
}

/** 打开 Swarm 协调者的独立工作会话（`kind: 'task'`、`taskId: 'swc:<swarmId>'`，不设 model/thinkingLevel 继承 Bot 默认值）。 */
export async function openSwarmCoordinatorConversation(params: {
  deps: Pick<SwarmServiceDeps, 'harness' | 'threads'>;
  bot: BotConfig;
  swarm: { id: string; title: string };
  env?: string;
}): Promise<string> {
  const taskId = formatSwarmCoordinatorTaskId(params.swarm.id);
  const threads = params.deps.threads();
  const harness = params.deps.harness();
  let written: ThreadSummary | undefined;
  const created = await harness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, id) => {
        written = await threads.applyThread(tx, id, {
          botId: params.bot.id,
          kind: 'task',
          taskId,
          title: `Swarm 协调者：${params.swarm.title}`,
          depth: 0,
          ...(params.env ? { env: params.env } : {}),
        });
      },
    },
    bgCtx,
  );
  if (written) threads.recordThread(written);
  return conversationKey(created.id);
}
