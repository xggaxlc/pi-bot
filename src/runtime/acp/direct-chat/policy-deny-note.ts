import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

/**
 * 智能体自己以 `stopReason: 'cancelled'` 收场、而平台没有收到任何停止请求时的失败文案；返回 `undefined` 表示仍按取消结算。
 * CodeBuddy 的工具调用一被拒就会这样结束整轮，记成「已取消」会让人误以为是谁点了停止。
 * 没有平台拦截可说明时只改任务 / 分身会话：定时任务的「自取消不计次」与 DM / Swarm 的收尾语义不变。
 */
export function agentAbortFailure(input: {
  policyDeny: { tool: string; reason?: string } | undefined;
  approvalDenied: boolean;
  sessionKind: AcpBridgeSessionKind;
}): string | undefined {
  if (input.approvalDenied) return undefined;
  if (input.policyDeny) {
    const { tool, reason } = input.policyDeny;
    return `平台安全规则拦截了工具调用（${tool}）${reason ? `：${reason.replace(/[。\s]+$/, '')}` : ''}。智能体随后中止了本轮，不是用户取消。`;
  }
  if (input.sessionKind !== 'assignment' && input.sessionKind !== 'subagent') return undefined;
  return '智能体自行中止了本轮，没有说明原因，不是用户取消。';
}

/**
 * 平台安全规则（凭据硬规则 / 策略 deny / 路径归属无法判定）拒绝外部 ACP 工具调用时，在对话里留一条简短提示：
 * 说明是平台规则拦截、不是用户拒绝。ACP 协议只回 selected / cancelled（没有理由字段），无法把原因带给智能体，
 * 所以只能让用户看到。同一轮多次被拒只提示一次。
 */
export async function writePolicyDenyNote(run: ActiveDirectConversation, displayTool: string): Promise<void> {
  const text = `平台安全规则拦截了工具调用（${displayTool}），不是用户拒绝。`;
  try {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
  } catch (error) {
    log.warn('writing policy deny notice failed:', error);
  }
}
