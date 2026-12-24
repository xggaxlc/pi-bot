/** 线程身份，以及模型引用、助手消息是否算成功的纯判断。 */

import { AssistantEntry } from '@earendil-works/pi-durable';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { ModelRef, ThinkingLevel, ThreadKind } from '../../domain/types.js';
import { type ThreadModelRef } from '../../domain/docs.js';

export interface ThreadInit {
  botId: string;
  kind: ThreadKind;
  title: string;
  taskId?: string;
  depth?: number;
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  env?: string;
  cwd?: string;
  parentName?: string;
}

export interface ThreadSummary {
  conversationId: string;
  botId: string;
  kind: ThreadKind;
  taskId: string;
  title: string;
  depth: number;
  createdAt: number;
  archived: boolean;
}

export function toThreadModelRef(ref: ModelRef): ThreadModelRef {
  return { provider: ref.provider, modelId: ref.modelId };
}

/** 两个模型引用指向同一个模型？（任一方缺省 = 不是。） */
export function sameModel(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a || !b) return false;
  return a.provider === b.provider && a.modelId === b.modelId;
}

/**
 * 一条助手条目算不算「真正产出了内容」。
 *
 * 与界面一个口径（`live-view` 的 `isError`）：`stopReason === 'error'` 或带 `errorMessage` 的都不算 —— 一次失败
 * 也会写一条助手条目（底座先 `appendAssistant` 再标 `model_error`），把它算成「已有助手消息」会让备用模型永远切不上。
 */
export function isSuccessfulAssistant(entry: EntryRecord): boolean {
  if (!AssistantEntry.is(entry)) return false;
  const messages = (entry.model ?? []) as readonly { role?: string; stopReason?: string; errorMessage?: string }[];
  return messages.some(
    (message) => message.role === 'assistant' && message.stopReason !== 'error' && !(message.errorMessage ?? '').trim(),
  );
}
