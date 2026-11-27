import { GenerationTask, LiveDoc, ToolTask, defineExtension, hook, type JsonObject, type ToolExecutionResult } from '@earendil-works/pi-durable';
import type { ApprovalRequest } from '../contracts/work.js';
import { deferApprovalForPlatform } from '../runtime/approvals.js';
import type { PluginServices } from '../runtime/services.js';

function approvalPauseResult(
  call: { parent?: unknown },
  message: string,
  details: JsonObject,
): ToolExecutionResult {
  return {
    output: [{ type: 'text', text: message }],
    // 嵌套在 codemode 脚本内时保持 isError=true 与 error diagnostic，避免 structured/unstructured
    // nested call 静默 resolve 成 undefined 或误当成功；顶层直调仍按挂起结束本轮。
    isError: Boolean(call.parent),
    details,
    diagnostics: call.parent ? [{ severity: 'error', code: 'approval_pending', message }] : [],
    ...(call.parent ? {} : { control: { terminate: true } }),
  };
}

function deferKey(conversationId: unknown, taskId: unknown, callId: string): string {
  return `${String(conversationId)}:${String(taskId)}:${callId}`;
}

export function createSecurityPlugin(services: PluginServices) {
  const pendingDeferrals = new Map<string, ApprovalRequest>();
  /** Approval IDs deferred during the current tool round, drained at `GenerationTask.afterTools`. */
  const roundDeferrals = new Map<string, Set<string>>();
  /**
   * Run-scoped hard brake: once a tool round ends with unresolved pending approvals, any subsequent tool round
   * within the SAME run (`live.run.first === runFirst && live.run.turns > pausedAtTurn`) is blocked and terminated
   * until those approvals leave `pending` (decided/released) or a new run starts (e.g. D259 user message).
   */
  const pausedRuns = new Map<string, { runFirst: number; pausedAtTurn: number; approvalIds: Set<string> }>();
  /** Calls blocked by `pausedRuns` in `beforeTool`, so `afterTool` sets `control: { terminate: true }`. */
  const blockedByPendingApproval = new Map<string, string[]>();

  const stillPendingIdsOf = (ids: Iterable<string>): string[] => {
    const getApproval = services.db?.getApproval?.bind(services.db);
    if (!getApproval) return [];
    const out: string[] = [];
    for (const id of ids) {
      if (getApproval(id)?.status === 'pending') out.push(id);
    }
    return out;
  };

  return defineExtension({
    name: 'security',
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const conversationId = String(api.conversationId);
          const paused = pausedRuns.get(conversationId);
          if (paused) {
            const stillPending = stillPendingIdsOf(paused.approvalIds);
            if (stillPending.length === 0) {
              pausedRuns.delete(conversationId);
            } else {
              const live =
                typeof api.snapshot === 'function'
                  ? await api.snapshot(LiveDoc, api.conversationId, context).catch(() => undefined)
                  : undefined;
              const currentFirst = typeof live?.run?.first === 'number' ? live.run.first : undefined;
              const currentTurns = typeof live?.run?.turns === 'number' ? live.run.turns : 0;
              if (currentFirst === paused.runFirst && currentTurns > paused.pausedAtTurn) {
                blockedByPendingApproval.set(deferKey(api.conversationId, api.taskId, call.id), stillPending);
                return {
                  block: `已有待处理审批（${stillPending.join('、')}），本轮已暂停`,
                };
              }
              if (currentFirst !== paused.runFirst) {
                pausedRuns.delete(conversationId);
              }
            }
          }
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
          let roundIds = roundDeferrals.get(conversationId);
          if (!roundIds) {
            roundIds = new Set<string>();
            roundDeferrals.set(conversationId, roundIds);
          }
          roundIds.add(outcome.approval.id);
          return {
            block: `等待用户审批（${outcome.approval.id}，${outcome.approval.capability}）：${outcome.approval.reason}`,
          };
        },
        afterTool: async (call, result, api) => {
          const key = deferKey(api.conversationId, api.taskId, call.id);
          const pausedIds = blockedByPendingApproval.get(key);
          if (pausedIds) {
            blockedByPendingApproval.delete(key);
            const isBlocked = result.diagnostics?.some((diag) => diag.code === 'blocked') ?? false;
            if (!isBlocked) return result;
            const message =
              `当前对话仍有待用户处理的工具审批（审批编号：${pausedIds.join('、')}），本轮已自动暂停。` +
              `请等待用户完成审批后再继续，不要尝试调用其他工具或绕过审批。`;
            return approvalPauseResult(call, message, { pausedByPendingApprovals: pausedIds });
          }

          const deferred = pendingDeferrals.get(key);
          if (!deferred) return result;
          pendingDeferrals.delete(key);

          const isBlocked = result.diagnostics?.some((diag) => diag.code === 'blocked') ?? false;
          if (!isBlocked) return result;

          const message =
            `操作需要用户审批，已挂起等待确认（审批编号：${deferred.id}，工具：${deferred.tool}，能力：${deferred.capability}，原因：${deferred.reason || deferred.capability}）。` +
            `请不要重试该操作或尝试绕过，只需简短告知用户正在等待审批即可。`;

          return approvalPauseResult(call, message, {
            deferredApproval: {
              id: deferred.id,
              tool: deferred.tool,
              capability: deferred.capability,
              reason: deferred.reason,
            },
          });
        },
      }),
      hook(GenerationTask, {
        afterTools: async (_assistant, _results, api, context) => {
          const conversationId = String(api.conversationId);
          const deferredIds = roundDeferrals.get(conversationId);
          if (!deferredIds || deferredIds.size === 0) return;
          roundDeferrals.delete(conversationId);
          const stillPending = stillPendingIdsOf(deferredIds);
          if (stillPending.length === 0) return;
          const live = await api.snapshot(LiveDoc, api.conversationId, context).catch(() => undefined);
          const runFirst = typeof live?.run?.first === 'number' ? live.run.first : undefined;
          const turns = typeof live?.run?.turns === 'number' ? live.run.turns : 0;
          if (runFirst === undefined || turns <= 0) return;
          const existing = pausedRuns.get(conversationId);
          if (existing && existing.runFirst === runFirst) {
            for (const id of stillPending) existing.approvalIds.add(id);
            existing.pausedAtTurn = Math.min(existing.pausedAtTurn, turns);
          } else {
            pausedRuns.set(conversationId, {
              runFirst,
              pausedAtTurn: turns,
              approvalIds: new Set(stillPending),
            });
          }
        },
      }),
    ],
  });
}
