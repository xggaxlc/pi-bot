import type { SwarmMemberView, SwarmStatus, SwarmView } from '../../types';

/** Working member with no active tool turns yellow after 5 minutes of silence. */
export const SWARM_MEMBER_IDLE_THRESHOLD_MS = 5 * 60_000;
/** Working member with an active tool running turns yellow after 10 minutes of silence. */
export const SWARM_MEMBER_TOOL_IDLE_THRESHOLD_MS = 10 * 60_000;
/** Shared low-frequency timer interval while any active drawer or card is visible. */
export const SWARM_IDLE_TICK_INTERVAL_MS = 15_000;

export interface SwarmIdleInfo {
  isIdle: boolean;
  minutes: number;
  hasActiveTool: boolean;
  thresholdMs: number;
}

const NOT_IDLE: SwarmIdleInfo = {
  isIdle: false,
  minutes: 0,
  hasActiveTool: false,
  thresholdMs: SWARM_MEMBER_IDLE_THRESHOLD_MS,
};

export function evaluateIdleState(
  input: {
    active: boolean;
    swarmStatus: SwarmStatus | undefined;
    lastActivityAt?: number;
    hasActiveTool?: boolean;
  },
  nowMs: number,
): SwarmIdleInfo {
  if (!input.active || input.swarmStatus !== 'active') return NOT_IDLE;
  const lastAt = input.lastActivityAt;
  // Never flag idle when there is no in-memory activity record (e.g. right after server restart).
  if (typeof lastAt !== 'number' || !Number.isFinite(lastAt) || lastAt <= 0) return NOT_IDLE;
  if (!Number.isFinite(nowMs)) return NOT_IDLE;
  const hasActiveTool = input.hasActiveTool === true;
  const thresholdMs = hasActiveTool ? SWARM_MEMBER_TOOL_IDLE_THRESHOLD_MS : SWARM_MEMBER_IDLE_THRESHOLD_MS;
  const elapsedMs = Math.max(0, nowMs - lastAt);
  if (elapsedMs < thresholdMs) {
    return { isIdle: false, minutes: Math.floor(elapsedMs / 60_000), hasActiveTool, thresholdMs };
  }
  return {
    isIdle: true,
    minutes: Math.floor(elapsedMs / 60_000),
    hasActiveTool,
    thresholdMs,
  };
}

export function evaluateMemberIdle(
  member: Pick<SwarmMemberView, 'state' | 'lastActivityAt' | 'hasActiveTool'>,
  swarmStatus: SwarmStatus | undefined,
  nowMs: number,
): SwarmIdleInfo {
  return evaluateIdleState(
    {
      active: member.state === 'working',
      swarmStatus,
      lastActivityAt: member.lastActivityAt,
      hasActiveTool: member.hasActiveTool,
    },
    nowMs,
  );
}

export function evaluateCoordinatorIdle(
  swarm: Pick<SwarmView, 'status' | 'coordinatorStatus' | 'coordinatorLastActivityAt' | 'coordinatorHasActiveTool'>,
  nowMs: number,
): SwarmIdleInfo {
  return evaluateIdleState(
    {
      active: swarm.coordinatorStatus === 'working',
      swarmStatus: swarm.status,
      lastActivityAt: swarm.coordinatorLastActivityAt,
      hasActiveTool: swarm.coordinatorHasActiveTool,
    },
    nowMs,
  );
}
