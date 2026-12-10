import type { BackgroundJobRecord } from '../../contracts/background-jobs.js';
import type { BotDb } from '../../db.js';
import { readJobLogSlice } from './log-writer.js';
import type { ActiveJob, StartBackgroundJobResult } from './types.js';

/** What the sync window needs back from the service that owns the job. */
export interface SyncWindowHost {
  readonly db: BotDb;
  readonly bgJobsDir: string;
  emitChanged(botId: string, conversationId: string): void;
  stopJob(input: {
    id: string;
    conversationId?: string;
    botId?: string;
    reason?: string;
    silent?: boolean;
  }): Promise<
    | { ok: true; job: BackgroundJobRecord }
    | { ok: false; code: 'invalid_id' | 'not_found' | 'not_running'; message: string }
  >;
}

/**
 * The `waitSec` window (`bash` / `remote_bash` / `acp_run`): wait up to `waitMs` for the job to settle.
 *
 * - Settled inside the window → `completed_sync`, carrying the log tail as the tool output.
 * - Caller aborted → the job is stopped silently (nobody is left to report to) and the call reports `aborted`.
 * - Still running → the job keeps going as a background job and is woken on exit; the call reports `backgrounded`.
 *
 * Shared by the shell and delegated-agent paths so `waitSec` never means two different things.
 */
export async function awaitSyncWindow(
  host: SyncWindowHost,
  activeJob: ActiveJob,
  waitMs: number,
  callerSignal?: AbortSignal,
): Promise<StartBackgroundJobResult> {
  const outcome = await new Promise<'done' | 'timeout' | 'aborted'>((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (kind: 'done' | 'timeout' | 'aborted') => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      callerSignal?.removeEventListener('abort', onAbort);
      resolve(kind);
    };
    const onAbort = () => finish('aborted');
    if (callerSignal?.aborted) {
      finish('aborted');
      return;
    }
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish('timeout'), waitMs);
    timer.unref?.();
    void activeJob.done.then(() => finish('done'));
  });

  if (outcome === 'aborted') {
    activeJob.silentStop = true;
    const stopRes = await host.stopJob({
      id: activeJob.record.id,
      conversationId: activeJob.record.conversationId,
      reason: '工具调用已中止',
      silent: true,
    });
    return { ok: true, mode: 'aborted', job: stopRes.ok ? stopRes.job : undefined };
  }

  if (outcome === 'done' || activeJob.settled) {
    const finished = await activeJob.done;
    const slice = readJobLogSlice(finished.logPath, {
      tail: true,
      maxBytes: 16 * 1024,
      rootDir: host.bgJobsDir,
      tailPreviewFallback: finished.tailPreview,
      reportedOutputBytes: finished.outputBytes,
    });
    return {
      ok: true,
      mode: 'completed_sync',
      job: finished,
      output: slice.content,
      truncated: slice.truncated,
    };
  }

  // Timer expired while still running: transition to async wake-on-exit mode.
  activeJob.syncWaiting = false;
  const { outputBytes } = activeJob.logWriter.stats();
  const tailPreview = activeJob.logWriter.tailPreview();
  host.db.updateBackgroundJobProgress(activeJob.record.id, { outputBytes, tailPreview });
  const fresh = host.db.getBackgroundJob(activeJob.record.id) ?? {
    ...activeJob.record,
    outputBytes,
    tailPreview,
  };
  host.emitChanged(fresh.botId, fresh.conversationId);
  return { ok: true, mode: 'backgrounded', job: fresh };
}
