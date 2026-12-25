import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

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
