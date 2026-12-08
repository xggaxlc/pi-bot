import { useCallback, useEffect, useMemo, useState } from 'react';
import { setLiveState } from '../../../app/appStore';
import { stopThreadBackgroundJob } from '../../../lib/api';
import { store } from '../../../store/state';
import type { BackgroundJobView } from '../../../types';

export function useBackgroundJobActions(
  conversationId: string | null | undefined,
  jobs: readonly BackgroundJobView[] | undefined,
) {
  const [openLogJobId, setOpenLogJobId] = useState<string | null>(null);

  useEffect(() => {
    setOpenLogJobId(null);
  }, [conversationId]);

  const openLogJob = useMemo(() => {
    if (!openLogJobId || !jobs) return null;
    return jobs.find((item) => item.id === openLogJobId) ?? null;
  }, [jobs, openLogJobId]);

  const stopJob = useCallback(
    async (jobId: string) => {
      const threads = store.get().threads;
      const targetCid = conversationId || threads.conversationId || threads.live?.conversationId;
      if (!targetCid) return;
      const res = await stopThreadBackgroundJob(targetCid, jobId);
      const activeCid = store.get().threads.conversationId;
      if (activeCid !== null && activeCid !== targetCid) return;
      setLiveState((prev) => {
        if (!prev) return prev;
        if (prev.conversationId && prev.conversationId !== targetCid) return prev;
        return {
          ...prev,
          backgroundJobs: res.jobs.length > 0 ? res.jobs : undefined,
        };
      });
    },
    [conversationId],
  );

  const onOpenLogs = useCallback((job: BackgroundJobView) => {
    setOpenLogJobId(job.id);
  }, []);

  const onOpenChange = useCallback((open: boolean) => {
    if (!open) setOpenLogJobId(null);
  }, []);

  return {
    openLogJob,
    openLogJobId,
    setOpenLogJobId,
    stopJob,
    panelProps: {
      jobs: (jobs ?? []) as BackgroundJobView[],
      onStopJob: stopJob,
      onOpenLogs,
    },
    modalProps: {
      open: Boolean(openLogJobId && openLogJob),
      onOpenChange,
      conversationId,
      job: openLogJob,
      onStopJob: stopJob,
    },
  };
}
