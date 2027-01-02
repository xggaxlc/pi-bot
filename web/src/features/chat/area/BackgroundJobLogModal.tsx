import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, RefreshCw, Square, Terminal } from 'lucide-react';
import { fetchThreadBackgroundJobLogs } from '../../../lib/api';
import { cn } from '../../../lib/utils';
import type { BackgroundJobView } from '../../../types';
import { DialogShell } from '../../../ui/DialogShell';
import { bgJobStatusMeta, formatBgJobBytes, formatBgJobElapsed } from './BackgroundJobsPanel';
import { ToolInputSection, copyFeedbackState, useCopyFeedback } from '../ToolInvocationPanel';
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
  const [followTail, setFollowTail] = useState(true);
  const { t } = useI18n();
  const { copiedKey, failedKey, copyText } = useCopyFeedback();
  const commandCopyState = copyFeedbackState(copiedKey, failedKey, 'command');
  const outputCopyState = copyFeedbackState(copiedKey, failedKey, 'output');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const requestSeqRef = useRef(0);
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
  }, [open, job?.id, conversationId]);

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
  /** 显示与复制用同一份文本：content 未到时退回 tailPreview，避免「看得到却复制不了」。 */
  const logText = content || effectiveJob?.tailPreview || '';

  return (
    <DialogShell
      open={open && Boolean(effectiveJob)}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-3xl"
      contentClassName="max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      title={
        effectiveJob ? (
          <div className="flex flex-wrap items-center gap-2">
            <Terminal className="w-4 h-4 shrink-0 text-[var(--text-secondary)]" />
            <span className="truncate">{effectiveJob.label}</span>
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
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-2 flex flex-col">
            <div data-bg-job-command="" className="px-2 pt-0.5">
              <ToolInputSection
                toolName="bash"
                toolArgs={{ command: effectiveJob.command }}
                onCopyInput={(val) => copyText(val, 'command')}
                copied={commandCopyState === 'copied'}
                failed={commandCopyState === 'failed'}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1 px-5">
              <label className="mr-auto inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] cursor-pointer select-none">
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
        ) : undefined
      }
      bodyClassName="p-0"
    >
      <div className="flex flex-col">
        {error ? (
          <div className="mx-5 mt-3 rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2 px-5 pt-2.5 pb-1 text-[10.5px] text-[var(--text-muted)] select-none">
          <span>{t('chat.stepDialog.output')}</span>
          <button
            type="button"
            onClick={() => copyText(logText, 'output')}
            disabled={!logText}
            title={outputCopyState === 'failed' ? t('common.copyFailedHint') : undefined}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
          >
            {outputCopyState === 'copied' ? (
              <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
            ) : outputCopyState === 'failed' ? null : (
              <Copy className="w-3 h-3" />
            )}
            <span>
              {outputCopyState === 'copied'
                ? t('chat.copy.copied')
                : outputCopyState === 'failed'
                  ? t('common.copyFailed')
                  : t('chat.stepDialog.copyOutput')}
            </span>
          </button>
        </div>
        {truncated ? (
          <div className="px-5 pb-1 text-[11px] text-[var(--text-muted)]">
            {t('chat.bg.logTruncatedHint')}
          </div>
        ) : null}
        <pre
          ref={logBoxRef}
          className="m-0 px-5 pb-3.5 pt-1 text-[11.5px] leading-relaxed font-mono text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-[56dvh] overflow-y-auto bg-[var(--bg-canvas)]"
        >
          {loading && !content ? t('chat.bg.loadingLog') : logText || t('chat.bg.emptyOutput')}
        </pre>
      </div>
    </DialogShell>
  );
};
