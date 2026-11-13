import { ToolTask, defineExtension, hook } from '@earendil-works/pi-durable';
import type { PluginServices } from '../runtime/services.js';

/**
 * The system plugin that cannot be switched off: every tool call of every bot passes through it.
 * Tools themselves do no policy checks; this is the single place where a capability becomes a
 * decision (`allow` / `ask` / `deny`), and where the audit trail is written.
 */
export function createSecurityPlugin(services: PluginServices) {
  return defineExtension({
    name: 'security',
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          const verdict = await services.evaluateCall({
            conversationId: String(api.conversationId),
            taskId: String(api.taskId),
            tool: call.name,
            args: (call.arguments ?? {}) as Record<string, unknown>,
          });

          // In open mode or any allowed decision, pass through directly with zero prompts.
          if (verdict.decision === 'allow') return undefined;
          if (verdict.decision === 'deny') {
            // D219: a read-only precheck already knew the call would fail — its error, not 「策略禁止」, and no card.
            if (verdict.refused) return { block: verdict.refused };
            return { block: `策略禁止该操作（${verdict.capability}）：${verdict.reason}` };
          }

          const approved = await services.requestApproval({
            conversationId: String(api.conversationId),
            taskId: String(api.taskId),
            tool: call.name,
            capability: verdict.capability,
            args: (call.arguments ?? {}) as Record<string, unknown>,
            reason: verdict.reason,
          });
          return approved ? undefined : { block: `用户未批准该操作（${verdict.capability}）：${verdict.reason}` };
        },
      }),
    ],
  });
}
