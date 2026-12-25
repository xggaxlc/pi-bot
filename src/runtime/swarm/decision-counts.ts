import type { SwarmStatus } from '../../contracts/swarm.js';
import { SWARM_COORDINATOR_DECISION_WORK_PREFIX } from '../collab-service/report.js';

export const SWARM_DECISION_WORK_PREFIX = 'swarm:';

export interface DecisionListDbLike {
  listOpenWorkDecisions?(workId: string): ReadonlyArray<{ progressId: string }>;
}

/** Return both workId namespaces used for Swarm decision cards: auto-pause and coordinator cards. */
export function swarmDecisionWorkIds(swarmId: string): [string, string] {
  return [`${SWARM_DECISION_WORK_PREFIX}${swarmId}`, `${SWARM_COORDINATOR_DECISION_WORK_PREFIX}${swarmId}`];
}

export function parseSwarmIdFromDecisionWorkId(workId: string): string | undefined {
  if (workId.startsWith(SWARM_DECISION_WORK_PREFIX)) {
    const id = workId.slice(SWARM_DECISION_WORK_PREFIX.length);
    return id || undefined;
  }
  if (workId.startsWith(SWARM_COORDINATOR_DECISION_WORK_PREFIX)) {
    const id = workId.slice(SWARM_COORDINATOR_DECISION_WORK_PREFIX.length);
    return id || undefined;
  }
  return undefined;
}

export function listOpenSwarmDecisionIds(db: DecisionListDbLike, swarmId: string): string[] {
  if (!db.listOpenWorkDecisions) return [];
  const seen = new Set<string>();
  for (const workId of swarmDecisionWorkIds(swarmId)) {
    for (const row of db.listOpenWorkDecisions(workId)) {
      seen.add(row.progressId);
    }
  }
  return [...seen];
}

export function countOpenSwarmDecisions(
  db: DecisionListDbLike,
  swarmId: string,
  status: SwarmStatus,
): number {
  // Closing/terminal swarms project decision cards as closed without mutating DB rows.
  if (status !== 'active' && status !== 'paused') return 0;
  return listOpenSwarmDecisionIds(db, swarmId).length;
}
