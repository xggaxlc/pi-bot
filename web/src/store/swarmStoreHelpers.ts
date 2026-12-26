import type { SwarmListCounts, SwarmMemberView, SwarmMessageView, SwarmStatus, SwarmView } from '../types';

export function isActiveSwarmStatus(status: SwarmStatus): boolean {
  return status === 'active' || status === 'paused' || status === 'closing';
}

/** Pick whichever snapshot is fresher between cached detail and list summary. */
export function pickFresherSwarmView(
  detail: SwarmView | undefined,
  summary: SwarmView | undefined,
): SwarmView | undefined {
  if (!detail) return summary;
  if (!summary) return detail;
  if (summary.updatedAt > detail.updatedAt) return summary;
  if (
    summary.updatedAt === detail.updatedAt &&
    isActiveSwarmStatus(detail.status) &&
    !isActiveSwarmStatus(summary.status)
  ) {
    return summary;
  }
  return detail;
}

export function countLoadedSwarms(list: readonly SwarmView[]): SwarmListCounts {
  let active = 0;
  for (const item of list) {
    if (isActiveSwarmStatus(item.status)) active += 1;
  }
  return { total: list.length, active, archived: list.length - active };
}

export function compareSwarmDesc(a: Pick<SwarmView, 'createdAt' | 'id'>, b: Pick<SwarmView, 'createdAt' | 'id'>): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export function findOldestSwarm(rows: readonly SwarmView[], archivedOnly = false): Pick<SwarmView, 'createdAt' | 'id'> | undefined {
  let oldest: SwarmView | undefined;
  for (const row of rows) {
    if (archivedOnly && isActiveSwarmStatus(row.status)) continue;
    if (!oldest || compareSwarmDesc(row, oldest) > 0) oldest = row;
  }
  return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : undefined;
}

const SUMMARY_EQ_KEYS = [
  'updatedAt', 'status', 'pauseReason', 'title', 'goal', 'workDir', 'boardSeq', 'autoWakeCount', 'botMessageCount',
  'coordinatorStatus', 'coordinatorLastError', 'coordinatorWakeCount', 'coordinatorLastDeliveredSeq',
  'coordinatorWorkConversationId', 'coordinatorLastActivityAt', 'coordinatorHasActiveTool',
  'deadlineAt', 'closedAt', 'totalRejectCount',
] as const;

export function isSameMemberCounts(
  a: SwarmView['memberCounts'],
  b: SwarmView['memberCounts'],
): boolean {
  return (
    a.total === b.total &&
    a.working === b.working &&
    a.waiting === b.waiting &&
    a.stopped === b.stopped &&
    a.killed === b.killed
  );
}

export function isSameSwarmSummary(a: SwarmView, b: SwarmView): boolean {
  if (a.overview?.updatedAt !== b.overview?.updatedAt) return false;
  if ((a.openDecisionCount ?? 0) !== (b.openDecisionCount ?? 0)) return false;
  for (const k of SUMMARY_EQ_KEYS) if (a[k] !== b[k]) return false;
  return isSameMemberCounts(a.memberCounts, b.memberCounts);
}

export function upsertMember(members: readonly SwarmMemberView[], next: SwarmMemberView): SwarmMemberView[] {
  const idx = members.findIndex((item) => item.name === next.name);
  if (idx === -1) return [...members, next];
  if (members[idx]!.updatedAt > next.updatedAt) return members as SwarmMemberView[];
  const copy = [...members];
  copy[idx] = next;
  return copy;
}

export function upsertMessage(messages: readonly SwarmMessageView[], next: SwarmMessageView): SwarmMessageView[] {
  if (messages.some((item) => item.seq === next.seq)) return messages as SwarmMessageView[];
  const merged = [...messages, next];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

export function mergeMessages(existing: readonly SwarmMessageView[], incoming: readonly SwarmMessageView[]): SwarmMessageView[] {
  if (incoming.length === 0) return existing as SwarmMessageView[];
  const seen = new Set(existing.map((item) => item.seq));
  let added = false;
  const merged = [...existing];
  for (const msg of incoming) {
    if (!seen.has(msg.seq)) {
      seen.add(msg.seq);
      merged.push(msg);
      added = true;
    }
  }
  if (!added) return existing as SwarmMessageView[];
  merged.sort((a, b) => a.seq - b.seq);
  return merged;
}

export function incrementalCursor(messages: readonly SwarmMessageView[]): number {
  if (messages.length === 0) return 0;
  let expected = messages[0]!.seq;
  let cursor = expected - 1;
  for (const msg of messages) {
    if (msg.seq < expected) continue;
    if (msg.seq !== expected) break;
    cursor = msg.seq;
    expected += 1;
  }
  return cursor;
}
