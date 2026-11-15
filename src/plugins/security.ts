import { ToolTask, defineExtension, hook } from '@earendil-works/pi-durable';
import type { ApprovalRequest } from '../contracts/work.js';
import { deferApprovalForPlatform } from '../runtime/approvals.js';
import type { PluginServices } from '../runtime/services.js';

function deferKey(conversationId: unknown, taskId: unknown, callId: string): string {
  return `${String(conversationId)}:${String(taskId)}:${callId}`;
}

export function createSecurityPlugin(services: PluginServices) {
  const pendingDeferrals = new Map<string, ApprovalRequest>();

  return defineExtension({
    name: 'security',
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          const conversationId = String(api.conversationId);
          const taskId = String(api.taskId);
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          const verdict = await services.evaluateCall({
            conversationId,
            taskId,
            tool: call.name,
            args,
          });
          if (verdict.decision === 'allow') return undefined;
          if (verdict.decision === 'deny') {
            if (verdict.refused) return { block: verdict.refused };
            return { block: `策略禁止该操作（${verdict.capability}）：${verdict.reason}` };
          }
          const input = {
            conversationId,
            taskId,
            callId: call.id,
            tool: call.name,
            capability: verdict.capability,
            args,
            reason: verdict.reason,
          };
          const outcome = services.deferApproval
            ? await services.deferApproval(input)
            : await deferApprovalForPlatform(services, input);
          if (outcome.status === 'approved') return undefined;

          pendingDeferrals.set(deferKey(api.conversationId, api.taskId, call.id), outcome.approval);
          return {
            block: `等待用户审批（${outcome.approval.id}，${outcome.approval.capability}）：${outcome.approval.reason}`,
          };
        },
        afterTool: async (call, result, api) => {
          const key = deferKey(api.conversationId, api.taskId, call.id);
          const deferred = pendingDeferrals.get(key);
          if (!deferred) return result;
          pendingDeferrals.delete(key);

          const isBlocked = result.diagnostics?.some((diag) => diag.code === 'blocked') ?? false;
          if (!isBlocked) return result;

          const message =
            `操作需要用户审批，已挂起等待确认（审批编号：${deferred.id}，工具：${deferred.tool}，能力：${deferred.capability}，原因：${deferred.reason || deferred.capability}）。` +
            `请不要重试该操作或尝试绕过，只需简短告知用户正在等待审批即可。`;

          return {
            output: [{ type: 'text', text: message }],
            // 嵌套在 codemode 脚本内时保持 isError=true 与 error diagnostic，避免 structured/unstructured
            // nested call 静默 resolve 成 undefined 或误当成功；顶层直调仍按挂起结束本轮。
            isError: Boolean(call.parent),
            details: {
              deferredApproval: {
                id: deferred.id,
                tool: deferred.tool,
                capability: deferred.capability,
                reason: deferred.reason,
              },
            },
            diagnostics: call.parent ? [{ severity: 'error', code: 'approval_pending', message }] : [],
            ...(call.parent ? {} : { control: { terminate: true } }),
          };
        },
      }),
    ],
  });
}
