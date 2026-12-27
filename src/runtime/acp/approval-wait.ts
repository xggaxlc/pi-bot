import { createLogger } from '../../log.js';
import type { PluginServices } from '../services.js';

const log = createLogger('acp-approval-wait');

/** ACP 审批卡默认等待上限（5 分钟）与兜底轮询间隔（毫秒）。 */
export const ACP_APPROVAL_WAIT_MS = 5 * 60 * 1000;
export const ACP_APPROVAL_POLL_MS = 250;

/**
 * 审批等待结果：`allowed` 带出“始终允许”（`remember`）标记；其余三态对应 `waitForApprovalDecision` 的
 * `aborted` / `timeout` 与审批落定后非 allowed 的 `denied`。
 */
export type ApprovalDecision =
  | { status: 'allowed'; remember: boolean }
  | { status: 'denied' }
  | { status: 'aborted' }
  | { status: 'timeout' };

export interface AwaitApprovalDecisionOptions {
  /** 等待上限（毫秒）。调用点各自保留原来的默认值与下限（10ms / 1ms）。 */
  timeoutMs: number;
  /** 会话 id：中止 / 超时后据此撤回该会话还挂着的待定审批卡。 */
  conversationId?: string;
  /** 中止信号（可多个）。传函数时每轮轮询重新取，覆盖 remote_bash 这种动态查 turn abort 的调用点。 */
  signals?: ReadonlyArray<AbortSignal | undefined> | (() => ReadonlyArray<AbortSignal | undefined>);
  /** 每轮轮询前再判一次是否已中止（桥接层 `isTurnAborted` 这类非 signal 判定）。 */
  isAborted?: () => boolean;
  /** 是否允许走 `services.waitForApprovalDecision`（默认 true）；`false` 时始终按库轮询。 */
  useServiceWaiter?: boolean;
}

/**
 * 撤回会话里还挂着的待定审批卡：优先 `services.releaseApprovals`；它缺省或抛错都落到库 + 事件总线兜底。
 * 整条路径不向调用方抛错（失败只记 warn）：调用方是中止/超时收口与 abortJob 的批量清理循环。
 */
export function releaseConversationApprovals(services: PluginServices, conversationId: string): void {
  if (typeof services.releaseApprovals === 'function') {
    try {
      services.releaseApprovals(conversationId);
      return;
    } catch (error) {
      log.warn(`services.releaseApprovals(${conversationId}) failed, falling back to db release:`, error);
    }
  }
  try {
    if (typeof services.db?.releasePendingApprovalsForConversation !== 'function') return;
    const released = services.db.releasePendingApprovalsForConversation(conversationId);
    for (const row of released) {
      services.events?.publish({ type: 'approval_resolved', data: { id: row.id, status: row.status } });
    }
  } catch (error) {
    log.warn(`releasing pending approvals of ${conversationId} failed:`, error);
  }
}

function resolveSignals(
  source: AwaitApprovalDecisionOptions['signals'],
): Array<AbortSignal | undefined> {
  if (!source) return [];
  return typeof source === 'function' ? [...source()] : [...source];
}

function activeSignals(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal[] {
  return signals.filter((sig): sig is AbortSignal => Boolean(sig));
}

/** 等 `ACP_APPROVAL_POLL_MS`，或被任一 signal 中止时提前醒（与 `delayWithSignals` 同款 unref 计时器）。 */
function pollDelay(signals: ReadonlyArray<AbortSignal | undefined>): Promise<void> {
  const active = activeSignals(signals);
  if (active.some((sig) => sig.aborted)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const sig of active) sig.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ACP_APPROVAL_POLL_MS);
    timer.unref?.();
    for (const sig of active) sig.addEventListener('abort', done, { once: true });
  });
}

/**
 * 等一张 ACP 审批卡落定（三处 ACP 审批等待共用的唯一实现）。
 *
 * 优先走平台事件驱动的 `services.waitForApprovalDecision`；没有（或调用点用 `useServiceWaiter: false`
 * 保持原来的按库轮询）时轮询 `db.getApproval`。aborted / timeout 会先撤回该会话的待定审批卡再返回；
 * 落定后的 denied 不撤回（审批已结束）。
 */
export async function awaitApprovalDecision(
  services: PluginServices,
  approvalId: string,
  opts: AwaitApprovalDecisionOptions,
): Promise<ApprovalDecision> {
  const release = (): void => {
    const conversationId = opts.conversationId;
    if (!conversationId) return;
    releaseConversationApprovals(services, conversationId);
  };

  if (opts.useServiceWaiter !== false && typeof services.waitForApprovalDecision === 'function') {
    const active = activeSignals(resolveSignals(opts.signals));
    const signal = active.length > 1 ? AbortSignal.any(active) : active[0];
    const outcome = await services.waitForApprovalDecision(approvalId, { signal, timeoutMs: opts.timeoutMs });
    if (outcome.kind === 'decided') {
      return outcome.approval.status === 'allowed'
        ? { status: 'allowed', remember: Boolean(outcome.approval.remember) }
        : { status: 'denied' };
    }
    release();
    return outcome.kind === 'aborted' ? { status: 'aborted' } : { status: 'timeout' };
  }

  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const current = resolveSignals(opts.signals);
    if (activeSignals(current).some((sig) => sig.aborted) || opts.isAborted?.()) {
      release();
      return { status: 'aborted' };
    }
    const row = services.db.getApproval(approvalId);
    if (!row) return { status: 'denied' };
    if (row.status === 'allowed') return { status: 'allowed', remember: Boolean(row.remember) };
    if (row.status === 'denied' || row.status === 'expired') return { status: 'denied' };
    if (Date.now() >= deadline) {
      release();
      return { status: 'timeout' };
    }
    await pollDelay(current);
  }
}
