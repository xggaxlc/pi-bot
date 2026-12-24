import { randomUUID } from 'node:crypto';
import { FEISHU_SEND_TOOL } from '../../../domain/feishu-send.js';
import type { BotConfig } from '../../../domain/types.js';
import type { PluginServices } from '../../services.js';
import { awaitBridgeToolApproval, type BridgeApprovalDeps } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';
import { resolveAcpWorkspaceRoot } from './messaging.js';

/** `feishu_send` for ACP: the same approval rules as the native tool, then the same service. */
export async function runFeishuSendTool(
  deps: BridgeApprovalDeps,
  services: PluginServices,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  if (!services.feishuSend) return { text: '平台还没有准备好飞书接入，这次没有发送。', isError: true };
  const approval = await awaitBridgeToolApproval({ deps, services, context, toolName: FEISHU_SEND_TOOL, args, label: '发送飞书群消息' });
  if (approval.ok === false) return approval.result;
  const { sessionKind } = context;
  const result = await services.feishuSend({
    botId: bot.id,
    conversationId: context.conversationId,
    session: sessionKind === 'dm' || sessionKind === 'routine' ? sessionKind : 'other',
    // The bridge gets no stable call id from the agent. It never repeats a call by itself, so one id per call is enough.
    requestId: `acp:${randomUUID()}`,
    text: typeof args.text === 'string' ? args.text : undefined,
    image: typeof args.image === 'string' ? args.image : undefined,
    root: await resolveAcpWorkspaceRoot(services, bot, context.conversationId, deps.options.acpConfigPath),
  });
  return { text: result.message, isError: !result.ok };
}
