import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { compile } from '@earendil-works/pi-schema';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { createPlatformPlugin } from '../../../plugins/platform.js';
import type { PluginServices } from '../../services.js';
import { awaitBridgeToolApproval, toBridgeToolResult, type BridgeApprovalDeps } from '../bridge-approval.js';
import { BRIDGE_PLATFORM_ACTIONS } from '../tool-definitions/platform-admin.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

const ALLOWED_ACTIONS: ReadonlySet<string> = new Set(BRIDGE_PLATFORM_ACTIONS);
const DELETE_ACTIONS: ReadonlySet<string> = new Set(['bots.delete', 'groups.delete']);

const failure = (text: string): BridgeToolResult => ({ text, isError: true });

/**
 * 原生 `platform` 工具的桥接：动作白名单 → 会话归属核对 → 参数校验 → 与原生同一条审批链 → 原生 `execute`。
 * 业务实现与成功审计都在原生 handler 里；调用者身份只取自会话，参数里的任何身份字段都不参与判断。
 */
export async function runPlatformAdminBridgeTool(
  deps: BridgeApprovalDeps,
  services: PluginServices,
  context: AcpBridgeSessionContext,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  // 与 `capabilityOf`、原生 `execute` 用同一种归一化，保证三处看到的是同一个动作。
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (DELETE_ACTIONS.has(action)) {
    const text = `外部 ACP 会话不开放 ${action}，操作未执行。需要删除时请让用户在界面中操作。`;
    services.db.audit({
      botId: context.botId,
      conversationId: context.conversationId,
      tool: 'platform',
      capability: 'platform.write',
      decision: 'deny',
      detail: `ACP 桥硬拒绝：${action} 不对外部 ACP 会话开放`,
    });
    return failure(text);
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    return failure(`未知操作 \`${action || '(空)'}\`。可用 actions：${BRIDGE_PLATFORM_ACTIONS.join(' / ')}`);
  }

  let who: Awaited<ReturnType<PluginServices['whoIs']>>;
  try {
    who = await services.whoIs(context.conversationId);
  } catch {
    return failure('无法确认当前会话所属的智能体，平台管理操作未执行。');
  }
  if (who.bot.id !== context.botId) {
    return failure('当前会话与桥接凭证绑定的智能体不一致，平台管理操作未执行。');
  }

  const tool = (createPlatformPlugin(services).tools ?? []).find((entry) => entry.name === 'platform');
  if (!tool) return failure('Error: 平台管理工具不可用');
  // 原生调用由 harness 先按 schema 校验；桥上的参数来自外部进程，这里按同一份 schema 校验（不做类型转换）。
  const errors = compile(tool.parameters as never).errors(args);
  if (errors.length > 0) {
    const detail = errors.map((item) => `${item.path || '/'}: ${item.message}`).join('; ');
    return failure(`platform 参数不合法：${detail}`);
  }

  const approval = await awaitBridgeToolApproval({
    deps,
    services,
    context,
    toolName: 'platform',
    args,
    label: '平台管理操作',
  });
  if (approval.ok === false) return approval.result;

  const api = {
    conversationId: conversationIdOf(context.conversationId),
    // 交真实线程给原生守卫：即使桥接上下文的会话种类过期，Swarm 会话也仍会被原生实现拒绝。
    snapshot: async () => who.thread,
  };
  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);
  return toBridgeToolResult(result.output, result.isError);
}
