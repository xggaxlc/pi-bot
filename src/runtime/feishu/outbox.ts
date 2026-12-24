/** Messages the bot sends to its bound group on its own (`feishu_send`), as opposed to replies (`delivery.ts`). */
import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { getFeishuBinding } from '../../db/feishu.js';
import type { FeishuHookContext } from './hooks.js';

export interface FeishuGroupSendInput {
  botId: string;
  conversationId: string;
  /** Where the tool was called. Only the main conversation and routines may send. */
  session: 'dm' | 'routine' | 'other';
  /** One tool call is one message: the native call id, which survives a restart, or a fresh id per ACP call. */
  requestId: string;
  text?: string;
  /** Path of one image, checked like `send_file` checks its path. */
  image?: string;
  /** What a relative `image` starts from when it is not the bot's workspace (ACP working directory). */
  root?: string;
  /** Set when the conversation runs on another machine: `image` is read there, never from this one. */
  remote?: { env: ExecutionEnv; root: string; context: Context };
}

/** `message` is shown to the bot as is: sent, not sent and why, or unknown whether it arrived. */
export interface FeishuGroupSendResult {
  ok: boolean;
  message: string;
}

export const FEISHU_SEND_TEXT = {
  session: '只有主对话和定时任务能往飞书群发消息，这次没有发送。',
  notBound: '这个 Bot 没有绑定飞书群，这次没有发送。',
  suspended: '飞书群的绑定已停用，这次没有发送。请让用户到 Bot 设置的飞书页处理。',
  waiting: '飞书还在等待绑定群，这次没有发送。',
  empty: 'text 和 image 至少要填一项，这次没有发送。',
  notOpen: '主动往飞书群发消息还没有开放，这次没有发送。',
};

const refused = (message: string): FeishuGroupSendResult => ({ ok: false, message });

export async function sendToGroup(ctx: FeishuHookContext, input: FeishuGroupSendInput): Promise<FeishuGroupSendResult> {
  if (input.session === 'other') return refused(FEISHU_SEND_TEXT.session);
  const binding = getFeishuBinding(ctx.db, input.botId);
  if (!binding) return refused(FEISHU_SEND_TEXT.notBound);
  if (binding.status !== 'active') return refused(binding.status === 'suspended' ? FEISHU_SEND_TEXT.suspended : FEISHU_SEND_TEXT.waiting);
  if (!input.text?.trim() && !input.image?.trim()) return refused(FEISHU_SEND_TEXT.empty);
  return refused(FEISHU_SEND_TEXT.notOpen);
}
