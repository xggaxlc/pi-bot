import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, RefreshCw, Square } from 'lucide-react';
import { fetchThreadBackgroundJobLogs } from '../../../lib/api';
import { cn } from '../../../lib/utils';
import type { BackgroundJobView } from '../../../types';
import { DialogShell } from '../../../ui/DialogShell';
import { bgJobAcpSessionId, bgJobIsAcp, bgJobKind, bgJobLogTitle, bgJobStatusMeta, BgJobKindIcon, formatBgJobBytes, formatBgJobElapsed } from './BackgroundJobsPanel';
import { useI18n } from '../../../lib/i18n';

export interface BackgroundJobLogModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string | null | undefined;
  job: BackgroundJobView | null;
  onStopJob?: (jobId: string) => Promise<void>;
}

const POLL_INTERVAL_MS = 2000;

export { bgJobStatusMeta };

export const BackgroundJobLogModal: React.FC<BackgroundJobLogModalProps> = ({
  open,
  onOpenChange,
  conversationId,
  job,
  onStopJob,
}) => {
  const [liveJob, setLiveJob] = useState<BackgroundJobView | null>(job);
  const [content, setContent] = useState('');
  const [totalBytes, setTotalBytes] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [sessionCopied, setSessionCopied] = useState(false);
  const [followTail, setFollowTail] = useState(true);
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const sessionCopyTimerRef = useRef<number | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    setLiveJob(job);
  }, [job]);

  useEffect(() => {
    requestSeqRef.current += 1;
    setContent('');
    setTotalBytes(0);
    setTruncated(false);
    setLoadError(null);
    setStopError(null);
    setStopping(false);
    setLoading(false);
    setCopied(false);
    setSessionCopied(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (sessionCopyTimerRef.current !== null) {
      window.clearTimeout(sessionCopyTimerRef.current);
      sessionCopyTimerRef.current = null;
    }
  }, [open, job?.id, conversationId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (sessionCopyTimerRef.current !== null) {
        window.clearTimeout(sessionCopyTimerRef.current);
        sessionCopyTimerRef.current = null;
      }
    },
    [],
  );

  const effectiveJob = (liveJob && job && liveJob.id === job.id ? liveJob : null) ?? job;
  const isRunning = effectiveJob?.status === 'running';
  const activeKeyRef = useRef('');
  activeKeyRef.current = open && conversationId && effectiveJob?.id ? `${conversationId}:${effectiveJob.id}` : '';

  const loadLogs = useCallback(
    async (silent = false) => {
      if (!openRef.current || !conversationId || !effectiveJob?.id) return;
      const seq = ++requestSeqRef.current;
      const targetKey = `${conversationId}:${effectiveJob.id}`;
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await fetchThreadBackgroundJobLogs(conversationId, effectiveJob.id, {
          tail: true,
          maxBytes: 64 * 1024,
        });
        if (seq !== requestSeqRef.current || !openRef.current || activeKeyRef.current !== targetKey) return;
        setLiveJob(res.job);
        setContent(res.content);
        setTotalBytes(res.totalBytes);
        setTruncated(res.truncated);
        setLoadError(null);
      } catch (err: unknown) {
        if (seq !== requestSeqRef.current || !openRef.current || activeKeyRef.current !== targetKey) return;
        setLoadError(err instanceof Error ? err.message : t('chat.bg.loadLogFailed'));
      } finally {
        if (!silent && seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [conversationId, effectiveJob?.id],
  );

  useEffect(() => {
    if (!open || !effectiveJob?.id || !conversationId) return;
    setCopied(false);
    setNowMs(Date.now());
    void loadLogs(false);
  }, [open, effectiveJob?.id, conversationId, loadLogs]);

  useEffect(() => {
    if (!open || !isRunning || !conversationId || !effectiveJob?.id) return;
    const pollTimer = window.setInterval(() => {
      setNowMs(Date.now());
      void loadLogs(true);
    }, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(pollTimer);
    };
  }, [open, isRunning, conversationId, effectiveJob?.id, loadLogs]);

  useEffect(() => {
    if (!followTail || !logBoxRef.current) return;
    logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [content, followTail, open]);

  const handleCopy = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleStop = async () => {
    if (!effectiveJob || !onStopJob || stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      await onStopJob(effectiveJob.id);
      await loadLogs(true);
    } catch (err: unknown) {
      setStopError(err instanceof Error ? err.message : t('chat.bg.stopFailed'));
    } finally {
      setStopping(false);
    }
  };

  const error = stopError ?? loadError;

  const statusMeta = effectiveJob ? bgJobStatusMeta(effectiveJob.status) : null;
  const elapsedMs = effectiveJob
    ? Math.max(0, (effectiveJob.finishedAt ?? nowMs) - effectiveJob.startedAt)
    : 0;
  const envLabel = !effectiveJob || effectiveJob.envId === 'local' || !effectiveJob.envId
    ? t('chat.workspace.local')
    : `ssh:${effectiveJob.envId}`;
  const jobIsAcp = effectiveJob ? bgJobIsAcp(effectiveJob) : false;
  const jobKind = effectiveJob ? bgJobKind(effectiveJob) : 'shell';
  const acpSessionId = effectiveJob ? bgJobAcpSessionId(effectiveJob) : '';

  const handleCopySession = async () => {
    if (!acpSessionId) return;
    try {
      await navigator.clipboard.writeText(acpSessionId);
      setSessionCopied(true);
      if (sessionCopyTimerRef.current !== null) {
        window.clearTimeout(sessionCopyTimerRef.current);
      }
      sessionCopyTimerRef.current = window.setTimeout(() => {
        sessionCopyTimerRef.current = null;
        setSessionCopied(false);
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <DialogShell
      open={open && Boolean(effectiveJob)}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-3xl"
      title={
        effectiveJob ? (
          <div className="flex flex-wrap items-center gap-2">
            <BgJobKindIcon
              kind={jobKind}
              className={cn(
                'w-4 h-4 shrink-0',
                jobIsAcp ? 'text-violet-600 dark:text-violet-400' : 'text-[var(--text-secondary)]',
              )}
            />
            <span className="truncate">{bgJobLogTitle(effectiveJob)}</span>
            {statusMeta ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border',
                  statusMeta.className,
                )}
              >
                {isRunning ? <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" /> : null}
                <span>{statusMeta.label}</span>
              </span>
            ) : null}
          </div>
        ) : (
          t('chat.bg.logModalTitle')
        )
      }
      description={
        effectiveJob ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] tabular-nums">
            <span>{envLabel}</span>
            <span>·</span>
            <span>{t('chat.bg.elapsedLabel')} {formatBgJobElapsed(elapsedMs)}</span>
            <span>·</span>
            <span>{t('chat.bg.totalOutput')} {formatBgJobBytes(totalBytes || effectiveJob.outputBytes)}</span>
            {effectiveJob.exitCode !== null ? (
              <>
                <span>·</span>
                <span>{t('chat.bg.exitCode')} {effectiveJob.exitCode}</span>
              </>
            ) : null}
            {effectiveJob.daemon ? (
              <>
                <span>·</span>
                <span>{t('chat.bg.daemonMode')}</span>
              </>
            ) : null}
          </div>
        ) : undefined
      }
      subheader={
        effectiveJob ? (
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 flex flex-col gap-1.5">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
              <code
                data-bg-job-command=""
                className="text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] block flex-1 min-w-0 max-h-24 overflow-y-auto detail-scrollbar"
              >
                {effectiveJob.command}
              </code>
              <div className="flex items-center gap-1.5 shrink-0">
                <label className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={followTail}
                    onChange={(e) => setFollowTail(e.target.checked)}
                    className="rounded border-[var(--border-strong)]"
                  />
                  <span>{t('chat.bg.followTail')}</span>
                </label>
                <button
                  type="button"
                  onClick={() => void loadLogs(false)}
                  disabled={loading}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={cn('w-3 h-3', loading && 'animate-spin')} />
                  <span>{t('chat.bg.refresh')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  disabled={!content}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
                >
                  {copied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? t('chat.copy.copied') : t('chat.md.copy')}</span>
                </button>
                {isRunning && onStopJob ? (
                  <button
                    type="button"
                    onClick={() => void handleStop()}
                    disabled={stopping}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
                  >
                    {stopping ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                    <span>{t('chat.bg.terminate')}</span>
                  </button>
                ) : null}
              </div>
            </div>
            {jobIsAcp && acpSessionId ? (
              <div
                data-bg-job-session-row=""
                className="flex items-center gap-1.5 min-w-0 border-t border-[var(--border-subtle)] pt-1.5"
              >
                <span className="text-[11px] text-[var(--text-muted)] shrink-0">{t('chat.bg.sessionIdLabel')}</span>
                <code
                  data-bg-job-session-id=""
                  className="text-[11px] font-mono text-[var(--text-secondary)] truncate min-w-0 flex-1"
                  title={acpSessionId}
                >
                  {acpSessionId}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopySession()}
                  data-bg-job-copy-session=""
                  aria-label={t('chat.bg.copySessionAria')}
                  title={t('chat.bg.copySessionAria')}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                >
                  {sessionCopied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                  <span>{sessionCopied ? t('chat.copy.copied') : t('chat.bg.copySession')}</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : undefined
      }
      bodyClassName="p-0"
    >
      <div className="flex flex-col">
        {error ? (
          <div className="mx-4 mt-3 rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : null}
        {truncated ? (
          <div className="px-4 pt-2.5 text-[11px] text-[var(--text-muted)]">
            {t('chat.bg.logTruncatedHint')}
          </div>
        ) : null}
        <pre
          ref={logBoxRef}
          className="m-0 px-5 py-3.5 text-[11.5px] leading-relaxed font-mono text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-[56dvh] overflow-y-auto bg-[var(--bg-canvas)]"
        >
          {loading && !content ? t('chat.bg.loadingLog') : content || effectiveJob?.tailPreview || t('chat.bg.emptyOutput')}
        </pre>
      </div>
    </DialogShell>
  );
};
