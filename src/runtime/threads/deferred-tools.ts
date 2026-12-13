/** 压缩落地后的第一次请求前，把压缩开始前已载入的延迟工具从 `modelTools.add` 里删掉。 */

import { AgentDoc } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { ThreadServiceInternal } from './internal.js';

/**
 * 只删名单里的名字：`remove` 原样留着，压缩开始之后才 `tool_search` 载入的工具（不在名单里）
 * 留着，常驻工具本就不在这份名单里。写法对齐新话题时清名单的做法（`resetThread`）。
 * 真正的触发点在 tool-search 扩展的 `beforeRequest`（压缩提交之后、下一次请求发出之前），
 * 这里只是一次普通的文档提交。
 */
export async function clearLoadedDeferredTools(
  this: ThreadServiceInternal,
  conversationId: string,
  names: readonly string[],
): Promise<void> {
  if (names.length === 0) return;
  const drop = new Set(names);
  await this.harness.commit(async (tx) => {
    const agent = await tx.doc(AgentDoc, conversationIdOf(conversationId));
    const modelTools = agent.modelTools;
    if (Array.isArray(modelTools)) {
      if (modelTools.some((name) => drop.has(name))) {
        agent.modelTools = modelTools.filter((name) => !drop.has(name));
      }
      return;
    }
    if (modelTools && Array.isArray(modelTools.add) && modelTools.add.some((name) => drop.has(name))) {
      const add = modelTools.add.filter((name) => !drop.has(name));
      agent.modelTools = modelTools.remove?.length ? { remove: [...modelTools.remove], add } : { add };
    }
  }, this.background);
}
