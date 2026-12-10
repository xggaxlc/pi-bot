import type { BackgroundJobRecord } from '../../contracts/background-jobs.js';
import type { BotDb } from '../../db.js';
import { createLogger } from '../../log.js';
import { isLocalEnvId } from '../conversation-env.js';
import {
  isProcessAlive,
  killOrphanProcessTree,
  processIdentityMatches,
  readProcessIdentity,
} from './local-exec.js';

const log = createLogger('bg-jobs');

/**
 * Boot reconciliation of `running` background jobs left over from a previous process lifetime:
 *
 * 1. Caller MUST run this phase BEFORE `harness.resume()` / starting new turns, and pass `activeIds`
 *    so any job already spawned in the current process lifetime is never misclassified as `interrupted`.
 * 2. Local jobs record their root OS `pid` and process identity at spawn time. If the previous server died
 *    abruptly (e.g. SIGKILL), detached child process groups may still be alive on the host; we kill any
 *    surviving process tree first and only then mark the DB row `interrupted`, avoiding unmanaged orphans.
 *    The PID alone is not proof of ownership: it may have been reused, so a tree is only signalled when the
 *    live process identity still matches the value stored at spawn. Mismatched or unreadable identities are
 *    marked `interrupted` without sending any signal.
 * 3. Remote jobs (`!isLocalEnvId(envId)`) were tied to the previous process's SSH / `pi-env` session.
 *    Once that process restarts, the connection and streaming handle are gone, so remote `running` jobs are
 *    marked `interrupted` rather than pretending they are still managed.
 */
export async function reconcileStaleBackgroundJobs(deps: {
  db: BotDb;
  activeIds: ReadonlySet<string>;
  now: number;
  /** Test seams: production reads the real process table and signals real PIDs. */
  isProcessAlive?: (pid: number) => boolean;
  readProcessIdentity?: (pid: number) => string | null;
  killOrphanProcessTree?: (pid: number, identity: string | null) => Promise<unknown>;
}): Promise<BackgroundJobRecord[]> {
  const isAlive = deps.isProcessAlive ?? isProcessAlive;
  const readIdentity = deps.readProcessIdentity ?? readProcessIdentity;
  const killOrphan = deps.killOrphanProcessTree ?? killOrphanProcessTree;

  const candidates = deps.db
    .listBackgroundJobs({ status: 'running', limit: 500 })
    .filter((row) => !deps.activeIds.has(row.id));

  for (const job of candidates) {
    if (!isLocalEnvId(job.envId) || !job.pid || !isAlive(job.pid)) continue;
    if (!processIdentityMatches(job.pid, job.pidIdentity, readIdentity)) {
      log.info(
        `not killing orphaned local background job pid=${job.pid} id=${job.id}: process identity mismatch or unknown`,
      );
      continue;
    }
    log.info(`killing orphaned local background job pid=${job.pid} id=${job.id}`);
    await killOrphan(job.pid, job.pidIdentity);
  }

  // Re-check `activeIds` in case a new job started concurrently while killing orphans above,
  // and only mark rows that existed before reconciliation (or were NOT active in this process).
  const candidateIds = new Set(candidates.filter((c) => !deps.activeIds.has(c.id)).map((c) => c.id));
  if (candidateIds.size === 0) {
    return [];
  }

  const allRunning = deps.db.listBackgroundJobs({ status: 'running', limit: 500 });
  const exclude = new Set<string>(deps.activeIds);
  for (const row of allRunning) {
    if (!candidateIds.has(row.id)) {
      exclude.add(row.id);
    }
  }

  const interrupted = deps.db.markAllRunningBackgroundJobsInterrupted(
    '服务已重启，后台命令或外部智能体任务已中断',
    deps.now,
    exclude,
  );
  return interrupted;
}
