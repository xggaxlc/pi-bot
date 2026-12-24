/** 覆写已有会话的模型与思考档，并按新模型重钳。 */

import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { ModelRef, ThinkingLevel } from '../../domain/types.js';
import { AppThread } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { toThreadModelRef } from './types.js';
import type { ThreadServiceInternal } from './internal.js';

/**
 * 覆写已有会话的 `app.thread` 与 `pi.agent` 模型 / 思考等级（分身 `continueId` 续用且换模或换档，以及聊天窗口
 * 里切换模型 —— `PATCH /api/threads/:cid/agent`）。
 *
 * 返回**真正写进去**的值，不是请求值：思考档按新模型重钳（G-8），只换模型不换档时沿用会话当前的档并同样重钳。
 * 界面靠它回执「实际生效的模型 / 档位」，否则会出现「底部写着 A、`pi.agent` 里其实是 B」的错位。
 * 写 `app.thread.model` 是必须的：`refreshMemory()` 以它为准，只有它落盘了这次切换才不会被下一次冻结改回 Bot 默认。
 */
export async function setThreadAgentOverrides(
  this: ThreadServiceInternal,
  conversationId: string,
  overrides: { model?: ModelRef; modelName?: string; thinkingLevel?: ThinkingLevel; clearThinkingLevel?: boolean },
): Promise<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }> {
    if (!overrides.model && overrides.thinkingLevel === undefined && !overrides.clearThinkingLevel) return {};
    const cid = conversationIdOf(conversationId);
    const currentAgent = await this.harness.snapshot(AgentDoc, cid, this.background);
    const nextModel = overrides.model ? toThreadModelRef(overrides.model) : currentAgent?.model;
    // 没传档位时沿用会话当前档：换到一个档位更少的模型时它必须被重钳，否则 `pi.agent.thinkingLevel`
    // 写着这个模型根本不支持的档，界面上「实际用的档」又得靠第二套推算。
    // 显式要求 `clearThinkingLevel` 且未传新档位时，删除 `app.thread.thinkingLevel`，不再沿用旧档。
    const shouldClearThinking = Boolean(overrides.clearThinkingLevel && overrides.thinkingLevel === undefined);
    const requestedThinking = shouldClearThinking ? undefined : (overrides.thinkingLevel ?? currentAgent?.thinkingLevel);
    const nextThinking =
      requestedThinking !== undefined ? this.clampThinkingLevel(nextModel, requestedThinking) : undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      if (overrides.model) {
        doc.model = toThreadModelRef(overrides.model);
        const modelName = overrides.modelName?.trim();
        if (modelName) doc.modelName = modelName;
        else delete doc.modelName;
      }
      if (shouldClearThinking) delete doc.thinkingLevel;
      else if (nextThinking !== undefined) doc.thinkingLevel = nextThinking;
      await configure(tx, cid, {
        ...(overrides.model ? { model: toThreadModelRef(overrides.model) } : {}),
        ...(shouldClearThinking
          ? { thinkingLevel: null }
          : nextThinking !== undefined
            ? { thinkingLevel: nextThinking }
            : {}),
      });
    }, this.background);
    const written: { model?: ModelRef; thinkingLevel?: ThinkingLevel } = {};
    if (overrides.model) written.model = { provider: overrides.model.provider, modelId: overrides.model.modelId };
    if (nextThinking !== undefined) written.thinkingLevel = nextThinking;
    return written;
  }
