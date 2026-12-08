import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, RefreshCw, Square, Terminal } from 'lucide-react';
import { fetchThreadBackgroundJobLogs } from '../../../lib/api';
import { cn } from '../../../lib/utils';
import type { BackgroundJobStatus, BackgroundJobView } from '../../../types';
import { DialogShell } from '../../../ui/DialogShell';
import { formatBgJobBytes, formatBgJobElapsed } from './BackgroundJobsPanel';

export interface BackgroundJobLogModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string | null | undefined;
  job: BackgroundJobView | null;
  onStopJob?: (jobId: string) => Promise<void>;
}

const POLL_INTERVAL_MS = 2000;

export function bgJobStatusMeta(status: BackgroundJobStatus): { label: string; className: string } {
  switch (status) {
    case 'running':
      return {
        label: '运行中',
        className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
      };
    case 'completed':
      return {
        label: '已完成',
        className: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
      };
    case 'failed':
      return {
        label: '执行失败',
        className: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
      };
    case 'timeout':
      return {
        label: '执行超时',
        className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
      };
    case 'cancelled':
      return {
        label: '已终止',
        className: 'bg-zinc-500/12 text-[var(--text-secondary)] border-[var(--border-subtle)]',
      };
    case 'interrupted':
      return {
        label: '重启中断',
        className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
      };
  }
}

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
  const [followTail, setFollowTail] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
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
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [open, job?.id, conversationId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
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
        setLoadError(err instanceof Error ? err.message : '读取后台日志失败');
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
      setStopError(err instanceof Error ? err.message : '终止后台命令失败');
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
    ? '本机'
    : `ssh:${effectiveJob.envId}`;

  return (
    <DialogShell
      open={open && Boolean(effectiveJob)}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-3xl"
      title={
        effectiveJob ? (
          <div className="flex flex-wrap items-center gap-2">
            <Terminal className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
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
          '后台命令日志'
        )
      }
      description={
        effectiveJob ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] tabular-nums">
            <span>{envLabel}</span>
            <span>·</span>
            <span>耗时 {formatBgJobElapsed(elapsedMs)}</span>
            <span>·</span>
            <span>总输出 {formatBgJobBytes(totalBytes || effectiveJob.outputBytes)}</span>
            {effectiveJob.exitCode !== null ? (
              <>
                <span>·</span>
                <span>退出码 {effectiveJob.exitCode}</span>
              </>
            ) : null}
            {effectiveJob.daemon ? (
              <>
                <span>·</span>
                <span>常驻模式</span>
              </>
            ) : null}
          </div>
        ) : undefined
      }
      subheader={
        effectiveJob ? (
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 flex items-center justify-between gap-2">
            <code className="text-[11px] font-mono text-[var(--text-secondary)] truncate block flex-1">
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
                <span>跟随末尾</span>
              </label>
              <button
                type="button"
                onClick={() => void loadLogs(false)}
                disabled={loading}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={cn('w-3 h-3', loading && 'animate-spin')} />
                <span>刷新</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopy()}
                disabled={!content}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50"
              >
                {copied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
              {isRunning && onStopJob ? (
                <button
                  type="button"
                  onClick={() => void handleStop()}
                  disabled={stopping}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
                >
                  {stopping ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
                  <span>终止</span>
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
          <div className="mx-4 mt-3 rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : null}
        {truncated ? (
          <div className="px-4 pt-2.5 text-[11px] text-[var(--text-muted)]">
            日志较大，当前仅显示最后约 64 KB。
          </div>
        ) : null}
        <pre
          ref={logBoxRef}
          className="m-0 px-5 py-3.5 text-[11.5px] leading-relaxed font-mono text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-[56dvh] overflow-y-auto bg-[var(--bg-canvas)]"
        >
          {loading && !content ? '正在加载日志…' : content || effectiveJob?.tailPreview || '（暂无输出）'}
        </pre>
      </div>
    </DialogShell>
  );
};
