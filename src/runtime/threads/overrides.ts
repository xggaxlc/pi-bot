/** 覆写已有会话的模型与思考档，并按新模型重钳。 */

import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { ModelRef, ThinkingLevel } from '../../domain/types.js';
import { AppThread } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import { toThreadModelRef } from './types.js';
import type { ThreadServiceState } from './internal.js';

export interface ThreadAgentOverrides {
  model?: ModelRef;
  modelName?: string;
  clearModel?: boolean;
  thinkingLevel?: ThinkingLevel;
  clearThinkingLevel?: boolean;
  inheritBotThinking?: boolean;
}

/**
 * 覆写已有会话的 `app.thread` 与 `pi.agent` 模型 / 思考等级（分身 `continueId` 续用且换模或换档，
 * 定时任务 `continue` 复用会话切换或恢复跟随 Bot 默认，以及聊天窗口里切换模型 —— `PATCH /api/threads/:cid/agent`）。
 *
 * 返回**真正写进去**的值，不是请求值：思考档按新模型重钳（G-8），只换模型不换档时沿用会话当前的档并同样重钳。
 * 界面靠它回执「实际生效的模型 / 档位」，否则会出现「底部写着 A、`pi.agent` 里其实是 B」的错位。
 * 写 `app.thread.model` 是必须的：`refreshMemory()` 以它为准，只有它落盘了这次切换才不会被下一次冻结改回 Bot 默认。
 */
export async function setThreadAgentOverrides(
  state: ThreadServiceState,
  conversationId: string,
  overrides: ThreadAgentOverrides,
): Promise<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }> {
  if (
    !overrides.model &&
    !overrides.clearModel &&
    overrides.thinkingLevel === undefined &&
    !overrides.clearThinkingLevel &&
    !overrides.inheritBotThinking
  ) {
    return {};
  }
  const cid = conversationIdOf(conversationId);
  const currentAgent = await state.harness.snapshot(AgentDoc, cid, state.background);
  const shouldClearModel = Boolean(overrides.clearModel && !overrides.model);
  const shouldClearThinking = Boolean(overrides.clearThinkingLevel && overrides.thinkingLevel === undefined);
  const shouldInheritBotThinking = Boolean(
    overrides.inheritBotThinking && overrides.thinkingLevel === undefined && !shouldClearThinking,
  );

  const needsBotLookup = shouldClearModel || shouldInheritBotThinking || overrides.thinkingLevel !== undefined;
  const currentDoc = needsBotLookup ? await state.harness.snapshot(AppThread, cid, state.background) : undefined;
  const bot = currentDoc?.botId ? state.store.getBot(currentDoc.botId) : undefined;
  const isAcpBot = Boolean(bot?.acpAgentId?.trim());

  let nextAgentModel: ModelRef | null | undefined;
  let effectiveModelForClamp: ModelRef | undefined = currentAgent?.model;
  if (overrides.model) {
    const resolved = toThreadModelRef(overrides.model);
    nextAgentModel = resolved;
    effectiveModelForClamp = resolved;
  } else if (shouldClearModel) {
    if (isAcpBot) {
      nextAgentModel = null;
      effectiveModelForClamp = undefined;
    } else if (bot) {
      const botModel = bot.model ?? state.defaultModel();
      if (botModel) {
        const resolved = toThreadModelRef(botModel);
        nextAgentModel = resolved;
        effectiveModelForClamp = resolved;
      } else {
        nextAgentModel = null;
        effectiveModelForClamp = undefined;
      }
    } else {
      nextAgentModel = null;
      effectiveModelForClamp = undefined;
    }
  }

  const isAcpTarget =
    isAcpBot || Boolean(effectiveModelForClamp?.provider.trim().toLowerCase().startsWith('acp:'));

  let nextThinking: ThinkingLevel | undefined;
  let clearAgentThinking = false;
  if (shouldClearThinking) {
    clearAgentThinking = true;
  } else if (shouldInheritBotThinking) {
    if (bot && !isAcpBot) {
      nextThinking = effectiveThinkingLevel(
        bot,
        effectiveModelForClamp,
        state.supportedThinkingLevels,
        state.clampThinkingLevel,
      );
    } else {
      clearAgentThinking = true;
    }
  } else {
    // 没传档位时沿用会话当前档：换到一个档位更少的模型时它必须被重钳，否则 `pi.agent.thinkingLevel`
    // 写着这个模型根本不支持的档，界面上「实际用的档」又得靠第二套推算。
    // 显式要求 `clearThinkingLevel` 且未传新档位时，删除 `app.thread.thinkingLevel`，不再沿用旧档。
    // ACP 目标已在 routine-model / work-subagent-model 按智能体支持档位校验过，不走原生模型钳制。
    const requestedThinking = overrides.thinkingLevel ?? currentAgent?.thinkingLevel;
    nextThinking =
      requestedThinking !== undefined
        ? isAcpTarget
          ? requestedThinking
          : state.clampThinkingLevel(effectiveModelForClamp, requestedThinking)
        : undefined;
  }

  await state.harness.commit(async (tx) => {
    const doc = await tx.doc(AppThread, cid);
    if (overrides.model) {
      doc.model = toThreadModelRef(overrides.model);
      const modelName = overrides.modelName?.trim();
      if (modelName) doc.modelName = modelName;
      else delete doc.modelName;
    } else if (shouldClearModel) {
      delete doc.model;
      delete doc.modelName;
    }

    if (shouldClearThinking || shouldInheritBotThinking) delete doc.thinkingLevel;
    else if (nextThinking !== undefined) doc.thinkingLevel = nextThinking;

    await configure(tx, cid, {
      ...(nextAgentModel !== undefined ? { model: nextAgentModel } : {}),
      ...(clearAgentThinking
        ? { thinkingLevel: null }
        : nextThinking !== undefined
          ? { thinkingLevel: nextThinking }
          : {}),
    });
  }, state.background);

  const written: { model?: ModelRef; thinkingLevel?: ThinkingLevel } = {};
  if (overrides.model) {
    written.model = { provider: overrides.model.provider, modelId: overrides.model.modelId };
  } else if (nextAgentModel) {
    written.model = { provider: nextAgentModel.provider, modelId: nextAgentModel.modelId };
  }
  if (nextThinking !== undefined) written.thinkingLevel = nextThinking;
  return written;
}
