import { randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import type { SwarmMemberRole, SwarmMemberView, SwarmWorkspaceMode } from '../../contracts/swarm.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { resolveSettings } from '../../domain/settings.js';
import { isLocalEnvId } from '../conversation-env.js';
import { formatSwarmTaskId } from '../session-kind.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import type { ThreadSummary } from '../threads.js';
import {
  DEFAULT_DEADLINE_MIN,
  DEFAULT_MAX_AUTO_WAKES,
  DEFAULT_MAX_BOARD_MESSAGES,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_MEMBERS,
  SWARM_MAX_AUTO_WAKES_CAP,
  SWARM_MAX_BOARD_MESSAGES_CAP,
  SWARM_MAX_CONCURRENT_CAP,
  SWARM_MAX_DEADLINE_MIN,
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
  const deadlineMin = clampPositiveInt(input.deadlineMin, clampPositiveInt(s['swarm.deadlineMin'], DEFAULT_DEADLINE_MIN, 5, SWARM_MAX_DEADLINE_MIN), 5, SWARM_MAX_DEADLINE_MIN);
  return { maxMembers, maxConcurrent, maxBoardMessages, maxAutoWakes, deadlineMin };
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

export function resolveNativeModel(
  models: SwarmServiceDeps['models'],
  raw: string,
): { ok: true; model: ModelRef } | { ok: false; message: string } {
  if (!models) return { ok: false, message: `模型目录未就绪，无法指定模型「${raw}」。` };
  const catalog = models.list();
  const exact = catalog.find((m) => `${m.provider}/${m.id}` === raw);
  if (exact) return { ok: true, model: { provider: exact.provider, modelId: exact.id } };
  const byId = catalog.filter((m) => m.id === raw);
  if (byId.length === 1) return { ok: true, model: { provider: byId[0]!.provider, modelId: byId[0]!.id } };
  if (byId.length > 1) {
    return {
      ok: false,
      message: `模型「${raw}」在多个提供商下都存在（${byId.map((m) => `${m.provider}/${m.id}`).join('、')}），请改用 provider/modelId。`,
    };
  }
  const preview = catalog.slice(0, 6).map((m) => `${m.provider}/${m.id}`).join('、');
  return { ok: false, message: `模型「${raw}」不在已配置的可用模型目录中。可用：${preview || '（无）'}。` };
}

/**
 * `addMembers` 的 `acpAgentId` 校验：trim 后非空才算 ACP 成员；与 `model` / `thinkingLevel` 互斥；
 * v1 不允许 `fork` + ACP（没有可继承的原生会话）；外部智能体只在本机跑，只支持本机环境（local）的 Swarm；
 * 智能体必须是 acp.json 里的**自有**键且启用（`toString` / `constructor` 之类原型链键不算）。
 * 合法时返回 ACP 成员标记（`acpAgentId?: string`，原生成员时为 undefined），调用方跳过原生模型解析。
 */
export function resolveMemberAcpAgent(input: {
  acpAgentId?: unknown;
  envId?: string;
  model?: string;
  thinkingLevel?: string;
  fork?: string;
}): { ok: true; acpAgentId?: string } | { ok: false; message: string } {
  const acpAgentId = typeof input.acpAgentId === 'string' ? input.acpAgentId.trim() : '';
  if (!acpAgentId) return { ok: true };
  const envId = (input.envId ?? '').trim();
  // ACP 引擎（src/runtime/acp/**）没有 env 概念：远程 Swarm 里 inherit 会改本机工作区、worktree 拿到本机不存在的路径。
  if (!isLocalEnvId(envId)) {
    return {
      ok: false,
      message:
        `ACP 智能体成员只支持本机环境（local）的 Swarm：当前 Swarm 在远程环境「${envId}」上，外部智能体只会在本机运行。` +
        '远程环境请改用原生模型成员（传 model 指定模型）。',
    };
  }
  if ((input.model ?? '').trim() || (input.thinkingLevel ?? '').trim()) {
    return { ok: false, message: 'acpAgentId 与 model / thinkingLevel 互斥：ACP 智能体成员的模型由外部智能体决定，不能同时指定。' };
  }
  if ((input.fork ?? '').trim()) {
    return { ok: false, message: '暂不支持 fork ACP 智能体成员（acpAgentId 与 fork 互斥）。' };
  }
  const agents = loadAcpConfig().acpAgents ?? {};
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
 * 非工具路径（HTTP / API）给 ACP Bot 开 Swarm 时没有原生协调者回合可跑：ACP DM 不消费 durable input queue，
 * 直接 `conversation.submit({type:'input'})` 会绕过 ACP 队列。要求走主对话工具/快捷指令路径
 * （工具 create 传 `skipKickoff: true`，由 ACP 协调者自己接管）。
 */
export function acpCoordinatorKickoffError(bot: BotConfig, skipKickoff?: boolean): string | undefined {
  if (!bot.acpAgentId?.trim() || skipKickoff) return undefined;
  return 'ACP Bot 的 Swarm 请在主对话用 /skill:swarm 或 swarm 工具创建（ACP 协调者不走原生 kickoff）。';
}

/** `addMembers` 建会话/落库失败时传给 `guardAndRemoveMemberWorktree` 的最小成员视图（复用行字段默认值）。 */
export function swarmMemberCleanupTarget(input: {
  swarmId: string;
  name: string;
  botId: string;
  role: SwarmMemberRole;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  workspaceBranch: string;
  baseCommit: string;
  boardSeq: number;
  now: number;
}): SwarmMemberView {
  return {
    swarmId: input.swarmId,
    name: input.name,
    botId: input.botId,
    conversationId: '',
    role: input.role,
    state: 'waiting',
    workspaceMode: input.workspaceMode,
    workspacePath: input.workspacePath,
    workspaceBranch: input.workspaceBranch,
    baseCommit: input.baseCommit,
    lastDeliveredSeq: input.boardSeq,
    lastReadSeq: input.boardSeq,
    wakeCount: 0,
    error: '',
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function resolveMemberModelAndThinking(
  models: SwarmServiceDeps['models'],
  bot: BotConfig,
  rawModel?: string,
  rawThinking?: string,
  acpAgentId?: string,
): { ok: true; model?: ModelRef; thinkingLevel?: ThinkingLevel } | { ok: false; message: string } {
  // ACP 智能体成员：模型与思考等级由外部智能体决定，跳过原生模型解析（字段留空）。
  if (acpAgentId?.trim()) return { ok: true };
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
  thinkingLevel?: ThinkingLevel;
  env?: string;
  cwd?: string;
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
            depth: 1,
            model: params.model,
            thinkingLevel: params.thinkingLevel,
            ...(params.env ? { env: params.env } : {}),
            ...(params.cwd ? { cwd: params.cwd } : {}),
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
          depth: 1,
          model: params.model,
          thinkingLevel: params.thinkingLevel,
          ...(params.env ? { env: params.env } : {}),
          ...(params.cwd ? { cwd: params.cwd } : {}),
        });
      },
    },
    bgCtx,
  );
  if (written) threads.recordThread(written);
  return conversationKey(created.id);
}
