import type { SwarmDetailView, SwarmMemberView, SwarmMessageView } from '../../types';
import { extractCloseSummary, isSwarmTerminal, resolvePauseReasonKey } from './swarmDisplay';

export type SwarmHeadlineKind =
  | 'paused'
  | 'failed'
  | 'closing'
  | 'active'
  | 'completed'
  | 'cancelled';

export interface SwarmHeadlineModel {
  kind: SwarmHeadlineKind;
  terminal: boolean;
  needsAttention: boolean;
  openDecisionCount: number;
  pauseReasonKey: ReturnType<typeof resolvePauseReasonKey>;
  pauseReasonRaw: string;
  coordinatorFailed: boolean;
  coordinatorLastError: string;
  coordinatorStatus: 'idle' | 'working' | 'failed' | undefined;
  failedMembers: SwarmMemberView[];
  stoppedNoErrorCount: number;
  closeSummary: string;
}

/**
 * 推导总览页签顶部「一句话状态」（纯函数，严格按优先级）：
 * 已暂停 > 有成员或协调者失败 > 正在收尾 > 正常进行（若存在未回答决定卡则 needsAttention: true） > 已结束。
 * 前端现有数据无法判断的原因不猜测（例如无 error 的 stopped 不标记为失败）。
 */
export function deriveSwarmHeadline(
  swarm: Pick<
    SwarmDetailView,
    | 'status'
    | 'pauseReason'
    | 'overview'
    | 'goal'
    | 'members'
    | 'memberCounts'
    | 'coordinatorStatus'
    | 'coordinatorLastError'
    | 'coordinatorWorkConversationId'
    | 'openDecisionCount'
  >,
  messages: readonly SwarmMessageView[],
): SwarmHeadlineModel {
  const terminal = isSwarmTerminal(swarm.status);
  const rawCoordStatus = swarm.coordinatorStatus;
  const coordinatorStatus =
    swarm.status !== 'active' && rawCoordStatus === 'failed' ? 'idle' : rawCoordStatus;
  const coordinatorFailed = swarm.status === 'active' && coordinatorStatus === 'failed';
  const coordinatorLastError = coordinatorFailed ? (swarm.coordinatorLastError?.trim() ?? '') : '';
  const failedMembers = swarm.members.filter(
    (m) => m.state === 'stopped' && Boolean(m.error?.trim()),
  );
  const stoppedNoErrorCount = swarm.members.filter(
    (m) => m.state === 'stopped' && !m.error?.trim(),
  ).length;
  const pauseReasonKey = swarm.status === 'paused' ? resolvePauseReasonKey(swarm.pauseReason) : null;
  const pauseReasonRaw = swarm.status === 'paused' ? (swarm.pauseReason?.trim() ?? '') : '';
  const closeSummary = terminal ? extractCloseSummary(swarm, messages) : '';
  const openDecisionCount =
    !terminal &&
    typeof swarm.openDecisionCount === 'number' &&
    Number.isFinite(swarm.openDecisionCount) &&
    swarm.openDecisionCount > 0
      ? Math.floor(swarm.openDecisionCount)
      : 0;

  const base = {
    terminal,
    openDecisionCount,
    pauseReasonKey,
    pauseReasonRaw,
    coordinatorFailed,
    coordinatorLastError,
    coordinatorStatus,
    failedMembers,
    stoppedNoErrorCount,
    closeSummary,
  };

  if (terminal) {
    return {
      ...base,
      kind: swarm.status === 'cancelled' ? 'cancelled' : 'completed',
      needsAttention: false,
    };
  }
  if (swarm.status === 'paused') {
    return { ...base, kind: 'paused', needsAttention: true };
  }
  if (coordinatorFailed || failedMembers.length > 0) {
    return { ...base, kind: 'failed', needsAttention: true };
  }
  if (swarm.status === 'closing') {
    return { ...base, kind: 'closing', needsAttention: false };
  }
  return { ...base, kind: 'active', needsAttention: openDecisionCount > 0 };
}
