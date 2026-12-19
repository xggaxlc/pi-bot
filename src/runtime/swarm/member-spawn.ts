import { randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { formatSwarmTaskId } from '../session-kind.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import type { ThreadSummary } from '../threads.js';
import type { SwarmServiceDeps } from './types.js';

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

export function resolveMemberModelAndThinking(
  models: SwarmServiceDeps['models'],
  bot: BotConfig,
  rawModel?: string,
  rawThinking?: string,
): { ok: true; model?: ModelRef; thinkingLevel?: ThinkingLevel } | { ok: false; message: string } {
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
        });
      },
    },
    bgCtx,
  );
  if (written) threads.recordThread(written);
  return conversationKey(created.id);
}
