import { GenerationTask, LiveDoc, ToolTask, defineExtension, hook, type JsonObject, type ToolExecutionResult } from '@earendil-works/pi-durable';
import type { ApprovalRequest } from '../contracts/work.js';
import { createLogger } from '../log.js';
import { ToolApprovalSignal, deferApprovalForPlatform } from '../runtime/approvals.js';
import type { PluginServices } from '../runtime/services.js';

const log = createLogger('security');
const APPROVAL_MEMO_KEY = 'pi-bot.security.approval';

function formatApprovalDeniedMessage(approvalId: string, tool: string, reason?: string): string {
  return (
    `用户已拒绝工具调用审批（审批编号：${approvalId}，工具：${tool}` +
    `${reason ? `，原因：${reason}` : ''}）。请尊重用户决定，不要再尝试执行或绕过该操作。`
  );
}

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
    // 底座只认模型发起的调用上的 `control`：`nestedResult()` 显式丢掉嵌套调用的 `control`（"without `control`,
    // which only model-issued calls apply"），所以挂在嵌套调用上的 terminate 到不了轮次边界，必须由最外层顶层
    // 调用承载（见 `afterTool` 里的冒泡）。
    ...(call.parent ? {} : { control: { terminate: true } }),
  };
}

function deferKey(conversationId: unknown, taskId: unknown, callId: string): string {
  return `${String(conversationId)}:${String(taskId)}:${callId}`;
}

/** `nestedDeferrals` 的 key：某次调用内部（codemode 脚本）产生的审批，按父调用 id 归档。 */
function nestedKey(conversationId: unknown, parentCallId: string): string {
  return `${String(conversationId)}:${parentCallId}`;
}

/** 嵌套调用的父调用 id；顶层调用没有 `parent`。 */
function parentCallIdOf(call: { parent?: { callId?: string } }): string | undefined {
  return typeof call.parent?.callId === 'string' ? call.parent.callId : undefined;
}

/** 一次被刹车暂停的 run。`runFirst` 相同即同一次 run（用户的新消息会换 `first`）。 */
export interface PausedRun {
  runFirst: number;
  pausedAtTurn: number;
  approvalIds: Set<string>;
}

export interface BrakeDecision {
  /** 本次调用要不要拦下。 */
  block: boolean;
  /** 轮次计数是否「重来」了：是则调用方要重新锚定 `pausedAtTurn`。 */
  restart: boolean;
}

/**
 * 一次工具调用是否该被「挂起审批」的硬刹车拦住（`brakeDecision` 是纯函数，便于单测）。
 *
 * 同一次 run 用 `run.first` 认，轮次用 `run.turns` 认。但 `turns` **不**单调：`onYield` 续跑、以及失败后
 * 的 `continue`（它沿用 `run.first`）都会让 `LiveRun.turns` 从 0 重新计数。所以计数「没往前走」只可能意味着
 * 同一个 run 的计数重来，不可能是「还停在挂起那一轮」——挂起是在那一轮的 `afterTools` 里记下的，那一刻起
 * 该轮的调用都已结束。此时必须仍然拦住并把 `pausedAtTurn` 重新锚到「当前轮 - 1」，否则刹车会静默失效
 * （后 N 轮全部放行，且 `first` 没变所以状态也永远不会被清理）。
 */
export function brakeDecision(
  paused: Pick<PausedRun, 'runFirst' | 'pausedAtTurn'>,
  currentFirst: number | undefined,
  currentTurns: number | undefined,
): BrakeDecision {
  if (currentFirst !== paused.runFirst) return { block: false, restart: false };
  // 读不到轮次（底座没给 `run.turns`）：按「计数重来」处理，宁可刹住——放行等于在有待决审批时让工具真跑起来。
  if (typeof currentTurns !== 'number') return { block: true, restart: true };
  if (currentTurns <= paused.pausedAtTurn) return { block: true, restart: true };
  return { block: true, restart: false };
}

const BRAKE_MESSAGE = (ids: readonly string[]): string =>
  `已有待处理审批（${ids.join('、')}），本轮已暂停`;

const PAUSE_MESSAGE = (ids: readonly string[]): string =>
  `当前对话仍有待用户处理的工具审批（审批编号：${ids.join('、')}），本轮已自动暂停。` +
  `请等待用户完成审批后再继续，不要尝试调用其他工具或绕过审批。`;

const NESTED_PAUSE_MESSAGE = (ids: readonly string[]): string =>
  `操作需要用户审批，已挂起等待确认（审批编号：${ids.join('、')}）。` +
  `请不要重试该操作或尝试绕过，只需简短告知用户正在等待审批即可。`;

export function createSecurityPlugin(services: PluginServices) {
  const pendingDeferrals = new Map<string, ApprovalRequest>();
  /** Approval IDs deferred during the current tool round, drained at `GenerationTask.afterTools`. */
  const roundDeferrals = new Map<string, Set<string>>();
  /**
   * Run-scoped hard brake: once a tool round ends with unresolved pending approvals (e.g. caught nested codemode calls),
   * any subsequent tool round within the SAME run is blocked and terminated until those approvals leave `pending`
   * or a new run starts.
   */
  const pausedRuns = new Map<string, PausedRun>();
  /** Calls blocked by `pausedRuns` in `beforeTool`, so `afterTool` sets `control: { terminate: true }`. */
  const blockedByPendingApproval = new Map<string, string[]>();
  /**
   * 嵌套调用（codemode 脚本里的 `tools.bash()` 等）产生的审批，按**父调用**归档。嵌套调用的结果带不了
   * `control`，所以轮次要靠 `afterTool` 把它冒泡到最外层顶层调用上才能停下来——否则父调用照常完成，
   * 模型多跑一轮、审批卡要多等一轮才弹出。
   */
  const nestedDeferrals = new Map<string, Set<string>>();

  const stillPendingIdsOf = (ids: Iterable<string>): string[] => {
    const getApproval = services.db?.getApproval?.bind(services.db);
    if (!getApproval) return [];
    const out: string[] = [];
    for (const id of ids) {
      if (getApproval(id)?.status === 'pending') out.push(id);
    }
    return out;
  };

  const takeNestedDeferrals = (conversationId: unknown, callId: string): string[] => {
    const key = nestedKey(conversationId, callId);
    const ids = nestedDeferrals.get(key);
    if (!ids) return [];
    nestedDeferrals.delete(key);
    return [...ids];
  };

  const addNestedDeferrals = (conversationId: unknown, callId: string, ids: Iterable<string>): void => {
    const key = nestedKey(conversationId, callId);
    const existing = nestedDeferrals.get(key);
    if (existing) {
      for (const id of ids) existing.add(id);
      return;
    }
    nestedDeferrals.set(key, new Set(ids));
  };

  const resolvePendingByPolicy = (approvalId: string, status: 'allowed' | 'denied'): void => {
    const now = Date.now();
    const existing = services.db?.getApproval?.(approvalId);
    if (!existing || existing.status !== 'pending') return;
    services.db?.decideApproval?.(approvalId, status, 'policy');
    services.db?.markApprovalSignaled?.(approvalId, now, status === 'allowed');
    services.events?.publish?.({ type: 'approval_resolved', data: { id: approvalId, status } });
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
                  ? await api.snapshot(LiveDoc, api.conversationId, context).catch((error: unknown) => {
                      // fail-open 是有意的：快照抖动不该把会话卡死（fail-closed 会让一次读失败永久堵住对话）。
                      // 但静默清刹车同样不行——那等于审批未决时放行工具，所以留一条 warn 便于事后追因。
                      log.warn('brake: 读取 live 快照失败，本次按未暂停放行（fail-open）', {
                        conversationId,
                        approvals: [...paused.approvalIds],
                        error,
                      });
                      return undefined;
                    })
                  : undefined;
              const currentFirst = typeof live?.run?.first === 'number' ? live.run.first : undefined;
              const currentTurns = typeof live?.run?.turns === 'number' ? live.run.turns : undefined;
              const decision = brakeDecision(paused, currentFirst, currentTurns);
              if (decision.block) {
                if (decision.restart) paused.pausedAtTurn = (currentTurns ?? 0) - 1;
                blockedByPendingApproval.set(deferKey(api.conversationId, api.taskId, call.id), stillPending);
                return { block: BRAKE_MESSAGE(stillPending) };
              }
              pausedRuns.delete(conversationId);
            }
          }

          const taskId = String(api.taskId);
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          const parentCallId = parentCallIdOf(call);
          const supportsGateSleep =
            !parentCallId && typeof api.memo === 'function' && typeof api.readSignal === 'function';

          // 顶层调用从 beforeTool sleep 醒来（信号送达或注册表变动）：先读信号与既有审批单，不重复弹卡。
          if (supportsGateSleep) {
            const memo = await api.memo<{ approvalId?: string }>(APPROVAL_MEMO_KEY, context);
            if (memo?.approvalId) {
              const sig = await api.readSignal(ToolApprovalSignal, memo.approvalId, context);
              if (sig?.kind === 'value') {
                if (sig.value.decision === 'allow') {
                  services.db?.markApprovalSignaled?.(memo.approvalId, Date.now(), true);
                  return undefined;
                }
                return { block: formatApprovalDeniedMessage(memo.approvalId, call.name, sig.value.reason) };
              }
              const existing = services.db?.getApproval?.(memo.approvalId);
              if (existing?.status === 'allowed') {
                services.db?.markApprovalSignaled?.(memo.approvalId, Date.now(), true);
                return undefined;
              }
              if (existing?.status === 'denied' || existing?.status === 'expired') {
                return { block: formatApprovalDeniedMessage(memo.approvalId, call.name) };
              }
              const reEvaluated = await services.evaluateCall({
                conversationId,
                taskId,
                tool: call.name,
                args,
              });
              if (reEvaluated.decision === 'allow') {
                resolvePendingByPolicy(memo.approvalId, 'allowed');
                return undefined;
              }
              if (reEvaluated.decision === 'deny') {
                resolvePendingByPolicy(memo.approvalId, 'denied');
                if (reEvaluated.refused) return { block: reEvaluated.refused };
                return { block: `策略禁止该操作（${reEvaluated.capability}）：${reEvaluated.reason}` };
              }
              return { sleep: { signals: [ToolApprovalSignal.key(memo.approvalId)] } };
            }
          }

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

          // 顶层直调走 beforeTool sleep + ToolApprovalSignal：挂起工具任务本身，批准后原地直接执行，
          // 拒绝后原地返回 blocked，消除审批后的额外模型重推理与硬刹车复杂度。
          if (supportsGateSleep) {
            await api.memo(APPROVAL_MEMO_KEY, { approvalId: outcome.approval.id }, context);
            return { sleep: { signals: [ToolApprovalSignal.key(outcome.approval.id)] } };
          }

          // codemode 嵌套调用（或未提供 memo/readSignal 的测试桩）保持同步 reject：沙盒脚本可 try/catch，
          // 未接住则由父调用的 afterTool 冒泡 terminate 本轮。
          pendingDeferrals.set(deferKey(api.conversationId, api.taskId, call.id), outcome.approval);
          let roundIds = roundDeferrals.get(conversationId);
          if (!roundIds) {
            roundIds = new Set<string>();
            roundDeferrals.set(conversationId, roundIds);
          }
          roundIds.add(outcome.approval.id);
          if (parentCallId) addNestedDeferrals(api.conversationId, parentCallId, [outcome.approval.id]);
          return {
            block: `等待用户审批（${outcome.approval.id}，${outcome.approval.capability}）：${outcome.approval.reason}`,
          };
        },
        afterTool: async (call, result, api) => {
          const parentCallId = parentCallIdOf(call);
          const inherited = takeNestedDeferrals(api.conversationId, call.id);
          if (inherited.length > 0) {
            const stillPending = stillPendingIdsOf(inherited);
            if (stillPending.length > 0) {
              if (parentCallId) {
                // 再往上冒泡一级；最外层那个模型发起的调用才承载得住 terminate。
                addNestedDeferrals(api.conversationId, parentCallId, stillPending);
              } else if (result.isError === true) {
                // 脚本没接住这条审批拒绝（父调用直接失败）：和顶层挂起一样，本轮就地停下，不再为一句
                // 「等待审批」多要一轮模型请求。
                return approvalPauseResult(call, NESTED_PAUSE_MESSAGE(stillPending), {
                  pausedByNestedApprovals: stillPending,
                });
              }
              // 父调用正常返回（脚本 catch 住了嵌套拒绝、把结果带回来了）：不抢它的输出，也不在这里
              // 终结本轮——脚本自己处理审批拒绝是 codemode 的既有契约（test/codemode.test.ts 守着）。
              // 刹车仍在下一轮生效：那时任何工具调用都会被 `beforeTool` 拦下并 terminate。
            }
          }

          const key = deferKey(api.conversationId, api.taskId, call.id);
          const pausedIds = blockedByPendingApproval.get(key);
          if (pausedIds) {
            blockedByPendingApproval.delete(key);
            const isBlocked = result.diagnostics?.some((diag) => diag.code === 'blocked') ?? false;
            if (!isBlocked) return result;
            return approvalPauseResult(call, PAUSE_MESSAGE(pausedIds), { pausedByPendingApprovals: pausedIds });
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
          // 本轮结束：任何还没被父调用取走的嵌套归档都是没人会再来接的（父调用被中断等），直接丢掉。
          for (const key of nestedDeferrals.keys()) {
            if (key.startsWith(`${conversationId}:`)) nestedDeferrals.delete(key);
          }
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
