import type { BackgroundJobLogsResponse, BackgroundJobRecord } from '../../contracts/background-jobs.js';
import { isLocalEnvId } from '../conversation-env.js';
import { jobNoun, stopGraceMsForKind } from './command-runner.js';
import { statusLabelOf } from './delivery.js';
import { killOrphanProcessTree } from './local-exec.js';
import { readJobLogSlice } from './log-writer.js';
import { toBackgroundJobView, type ActiveJob, type BackgroundJobServiceDeps } from './types.js';

export interface JobControlsHost {
  db: BackgroundJobServiceDeps['db'];
  bgJobsDir: string;
  now: () => number;
  getActive: (id: string) => ActiveJob | undefined;
  deactivate: (id: string) => void;
  emitChanged: (botId: string, conversationId: string) => void;
}

export async function stopBackgroundJob(
  host: JobControlsHost,
  input: {
    id: string;
    conversationId?: string;
    botId?: string;
    reason?: string;
    silent?: boolean;
  },
): Promise<
  | { ok: true; job: BackgroundJobRecord }
  | { ok: false; code: 'invalid_id' | 'not_found' | 'not_running'; message: string }
> {
  const id = input.id.trim();
  if (!id) {
    return { ok: false, code: 'invalid_id', message: '请传入要终止的后台命令 jobId。' };
  }
  const existing = host.db.getBackgroundJob(id);
  if (!existing) {
    return { ok: false, code: 'not_found', message: `未找到后台命令 ${id}。` };
  }
  if (input.conversationId && existing.conversationId !== input.conversationId) {
    return { ok: false, code: 'not_found', message: `当前对话未找到${jobNoun(existing.kind)} ${id}。` };
  }
  if (input.botId && existing.botId !== input.botId) {
    return { ok: false, code: 'not_found', message: `未找到${jobNoun(existing.kind)} ${id}。` };
  }
  if (existing.status !== 'running') {
    return {
      ok: false,
      code: 'not_running',
      message: `${jobNoun(existing.kind)} ${id} 当前状态为「${statusLabelOf(existing.status)}」，无需终止。`,
    };
  }

  const reason = (input.reason ?? '').trim() || '已手动终止';
  const activeJob = host.getActive(id);
  if (!activeJob) {
    if (isLocalEnvId(existing.envId) && existing.pid) {
      await killOrphanProcessTree(existing.pid, existing.pidIdentity);
    }
    const finishedAt = host.now();
    host.db.finishBackgroundJob(id, {
      status: 'cancelled',
      exitCode: null,
      outputBytes: existing.outputBytes,
      tailPreview: existing.tailPreview,
      error: reason,
      finishedAt,
    });
    const fresh = host.db.getBackgroundJob(id) ?? { ...existing, status: 'cancelled' as const, error: reason, finishedAt };
    host.emitChanged(fresh.botId, fresh.conversationId);
    return { ok: true, job: fresh };
  }

  activeJob.cancelRequested = true;
  activeJob.cancelReason = reason;
  if (input.silent) activeJob.silentStop = true;
  activeJob.abort.abort();

  const graceMs = stopGraceMsForKind(existing.kind);
  const settled = await Promise.race([
    activeJob.done.then(() => true),
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      timer.unref?.();
    }),
  ]);

  if (!settled) {
    if (activeJob.progressTimer) {
      clearTimeout(activeJob.progressTimer);
      activeJob.progressTimer = undefined;
    }
    activeJob.logWriter.close();
    const { outputBytes } = activeJob.logWriter.stats();
    const tailPreview = activeJob.logWriter.tailPreview();
    const finishedAt = host.now();
    host.db.finishBackgroundJob(id, {
      status: 'cancelled',
      exitCode: null,
      outputBytes,
      tailPreview,
      error: reason,
      finishedAt,
    });
    host.deactivate(id);
    const fresh = host.db.getBackgroundJob(id) ?? {
      ...existing,
      status: 'cancelled' as const,
      outputBytes,
      tailPreview,
      error: reason,
      finishedAt,
    };
    host.emitChanged(fresh.botId, fresh.conversationId);
    return { ok: true, job: fresh };
  }

  return { ok: true, job: host.db.getBackgroundJob(id) ?? existing };
}

export function readBackgroundJobLogs(
  host: Pick<JobControlsHost, 'db' | 'bgJobsDir' | 'getActive'>,
  input: {
    id: string;
    conversationId: string;
    offsetBytes?: number;
    maxBytes?: number;
    tail?: boolean;
    tailLines?: number;
  },
): { ok: true; logs: BackgroundJobLogsResponse } | { ok: false; code: 'not_found'; message: string } {
  const id = input.id.trim();
  const job = id ? host.db.getBackgroundJob(id) : undefined;
  if (!job || job.conversationId !== input.conversationId) {
    return { ok: false, code: 'not_found', message: `当前对话未找到${jobNoun(job?.kind)} ${input.id}。` };
  }
  const activeJob = host.getActive(job.id);
  const liveStats = activeJob?.logWriter.stats();
  const liveView = activeJob
    ? {
        ...toBackgroundJobView(job),
        outputBytes: liveStats!.outputBytes,
        tailPreview: activeJob.logWriter.tailPreview(),
      }
    : toBackgroundJobView(job);

  const slice = readJobLogSlice(job.logPath, {
    offsetBytes: input.offsetBytes,
    maxBytes: input.maxBytes,
    tail: input.tail,
    tailLines: input.tailLines,
    rootDir: host.bgJobsDir,
    tailPreviewFallback: liveView.tailPreview,
    reportedOutputBytes: liveView.outputBytes,
    truncatedAtCap: liveStats?.truncated,
  });
  return {
    ok: true,
    logs: {
      job: liveView,
      content: slice.content,
      totalBytes: slice.totalBytes,
      offsetBytes: slice.offsetBytes,
      truncated: slice.truncated,
    },
  };
}
