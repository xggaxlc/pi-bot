import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, Maximize2, Sparkles } from 'lucide-react';
import {
  formatProcessDuration,
  getToolLabel,
  type ProcessGroupItem,
  type ProcessGroupView,
} from '../../../lib/processGroup';
import {
  getToolInputSummary,
  hasToolArgsContent,
  toolArgsIncompleteNotice,
  toolArgsNeedFetch,
} from '../../../lib/toolDisplay';
import { api } from '../../../lib/api';
import { entryContentPath, thinkingPath } from '../../../lib/entryThinking';
import { COLLAPSE_EXIT_MS, usePresence } from '../../../lib/usePresence';
import { patchEntryText, patchEntryThinking } from '../../../app/appStore';
import { store } from '../../../store/state';
import {
  NestedToolsList,
  StatusTag,
  ToolInvocationPanel,
  ToolStepIcon,
  copyFeedbackState,
  useCopyFeedback,
} from '../ToolInvocationPanel';
import { t as translate, useI18n } from '../../../lib/i18n';
import { useToolLabelsVersion } from '../../../plugins';

export function CollapsibleContent({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const { present } = usePresence(open, COLLAPSE_EXIT_MS);
  const [revealed, setRevealed] = useState(open);

  useEffect(() => {
    if (!open) {
      setRevealed(false);
      return;
    }
    if (revealed) return;
    if (typeof requestAnimationFrame !== 'function') {
      setRevealed(true);
      return;
    }
    let raf2: number | undefined;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setRevealed(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== undefined) cancelAnimationFrame(raf2);
    };
  }, [open, revealed]);

  if (!present) return null;

  return (
    <div className="pibot-collapse" data-open={open && revealed ? 'true' : 'false'}>
      <div className="pibot-collapse-inner">
        {className ? <div className={className}>{children}</div> : children}
      </div>
    </div>
  );
}

export function hasToolDetailContent(item: ProcessGroupItem): boolean {
  const hasDeferredText =
    typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0;
  return (
    Boolean(item.text?.trim()) ||
    hasDeferredText ||
    hasToolArgsContent(item.toolArgs, item.toolArgsChars) ||
    Boolean(item.nestedTools?.length)
  );
}

function useDeferredEntryField(params: {
  open: boolean;
  mode: 'thinking' | 'text';
  item: ProcessGroupItem;
  enabled?: boolean;
}) {
  const { open, mode, item, enabled = true } = params;
  const [fetched, setFetched] = useState<string | null>(null);
  const [fetchedArgs, setFetchedArgs] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // 补拉过但响应里没有入参：给「参数暂不可用 + 重试」，不再静默留空（#567 P2）。
  const [argsMissed, setArgsMissed] = useState(false);
  // 「这条 item 已经请求过」：同一 item 不自动重发，只有重试能解锁（与 useProcessDetailFetch 同一纪律）。
  const attemptedRef = useRef(false);
  const cid = item.conversationId || store.get().threads.conversationId;
  const inline = mode === 'thinking' ? (item.text ?? '').trim() : item.text ?? '';
  const hasInline = Boolean((item.text ?? '').trim());
  // 截断预览有值但**不是完整参数**：仍要补拉，也不能当完整值展示/复制。
  const hasInlineArgs = Boolean(
    item.toolArgs && item.toolArgsTruncated !== true && Object.keys(item.toolArgs).length > 0,
  );
  const canFetchText =
    mode === 'thinking' ||
    (typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0);
  const canFetchArgs = mode === 'text' && toolArgsNeedFetch(item.toolArgs, item.toolArgsChars, item.toolArgsTruncated);
  const needTextFetch = canFetchText && !hasInline && fetched === null;
  const needArgsFetch = canFetchArgs && !hasInlineArgs && fetchedArgs === null;
  const resolvedText = hasInline ? inline : (fetched ?? '');
  const resolvedArgs = hasInlineArgs
    ? item.toolArgs
    : (fetchedArgs ?? (item.toolArgsTruncated ? item.toolArgs : undefined));
  const argsIncomplete = canFetchArgs && !hasInlineArgs && !fetchedArgs;
  const argsUnavailable = argsIncomplete && argsMissed;

  useEffect(() => {
    attemptedRef.current = false;
    setFetched(null);
    setFetchedArgs(null);
    setError(null);
    setLoading(false);
    setArgsMissed(false);
    setRetryNonce(0);
  }, [item.entryId, cid, mode]);

  useEffect(() => {
    if (!open || !enabled) return;
    if (item.status === 'running' || item.status === 'pending') return;
    if (!needTextFetch && !needArgsFetch) return;
    const entryId = item.entryId;
    if (!entryId || !cid) return;
    if (attemptedRef.current) return;
    attemptedRef.current = true;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const path = mode === 'thinking' ? thinkingPath(cid, entryId) : entryContentPath(cid, entryId);
    void api<{ thinking?: string; text?: string; toolArgs?: Record<string, unknown> }>(path)
      .then((result) => {
        if (cancelled) return;
        if (mode === 'thinking') {
          const text = result?.thinking ?? '';
          setFetched(text);
          patchEntryThinking(entryId, text, cid);
        } else {
          const text = result?.text ?? '';
          const nextArgs =
            result?.toolArgs && typeof result.toolArgs === 'object' && !Array.isArray(result.toolArgs)
              ? result.toolArgs
              : undefined;
          setFetched(text);
          if (nextArgs) setFetchedArgs(nextArgs);
          else if (needArgsFetch) setArgsMissed(true);
          patchEntryText(entryId, text, cid, nextArgs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(mode === 'thinking' ? translate('chat.md.thinkingFailed') : translate('chat.process.toolLoadFailed'));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, enabled, mode, item.status, needTextFetch, needArgsFetch, item.entryId, cid, retryNonce]);

  const retry = () => {
    attemptedRef.current = false;
    setArgsMissed(false);
    setError(null);
    setRetryNonce((n) => n + 1);
  };

  return { resolvedText, resolvedArgs, argsIncomplete, argsUnavailable, loading, error, retry };
}

export function ToolDetailRow({ item, onZoom }: { item: ProcessGroupItem; onZoom: () => void }) {
  const { t } = useI18n();
  useToolLabelsVersion();
  const [detailOpen, setDetailOpen] = useState(false);
  const hasDeferredText = typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0;
  const hasDeferredArgs = toolArgsNeedFetch(item.toolArgs, item.toolArgsChars, item.toolArgsTruncated);
  // 只有**真有内容可看**（输入 / 输出 / 延迟字段 / 子步骤）时才给「详情」入口，避免空容器。
  const hasDetail = hasToolDetailContent(item);
  const canToggleDetail = hasDetail;
  const durationText =
    item.status !== 'running' && item.status !== 'pending' ? formatProcessDuration(item.durationMs) : '';
  const {
    resolvedText,
    resolvedArgs,
    argsIncomplete,
    argsUnavailable,
    loading: textLoading,
    error: textError,
    retry: retryText,
  } = useDeferredEntryField({
      open: detailOpen,
      mode: 'text',
      item,
      enabled: hasDeferredText || hasDeferredArgs,
    });
  const summaryArgs = resolvedArgs ?? item.toolArgs ?? item.toolArgsPreview;
  const inputSummary = getToolInputSummary(item.toolName, summaryArgs);

  const dotColor = item.failed
    ? 'bg-rose-500'
    : item.status === 'running'
      ? 'bg-amber-500 animate-pulse'
      : item.status === 'pending'
        ? 'bg-[color-mix(in_srgb,var(--text-muted)_40%,transparent)]'
        : 'bg-[var(--border-strong)]';

  return (
    <div data-tool-step-row="" className="min-w-0 pl-3">
      <div className="relative flex items-center gap-1 min-w-0">
        <span
          aria-hidden="true"
          className={`absolute left-[-28px] top-1/2 -translate-y-1/2 w-[7px] h-[7px] rounded-full border border-[var(--bg-surface)] ${dotColor}`}
        />
        {canToggleDetail ? (
          <>
            <button
              type="button"
              data-tool-step-toggle=""
              aria-expanded={detailOpen}
              onClick={() => setDetailOpen((prev) => !prev)}
              className="flex-1 min-w-0 flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
            >
              <div className="flex items-center gap-1.5 min-w-0 text-xs text-[var(--text-secondary)]">
                <ToolStepIcon toolName={item.toolName} />
                <span className="font-medium text-[var(--text-primary)] shrink-0">{getToolLabel(item.toolName, summaryArgs)}</span>
                <StatusTag failed={item.failed} status={item.status} />
                {inputSummary && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)] truncate min-w-0">
                    {inputSummary}
                  </span>
                )}
              </div>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
                {durationText && <span className="tabular-nums">{durationText}</span>}
                <span className="inline-flex items-center gap-0.5">
                  <span>{detailOpen ? t('chat.row.collapse') : t('chat.row.detailBtn')}</span>
                  <ChevronDown
                    className={`w-3 h-3 transition-transform duration-150 ${detailOpen ? 'rotate-0' : '-rotate-90'}`}
                  />
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={onZoom}
              title={t('chat.md.enlargeAria')}
              aria-label={t('chat.md.enlargeAria')}
              className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer flex-shrink-0"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </>
        ) : (
          <div className="w-full flex items-center justify-between gap-2 py-1 px-2 min-w-0 text-xs text-[var(--text-secondary)]">
            <div className="flex items-center gap-1.5 min-w-0">
              <ToolStepIcon toolName={item.toolName} />
              <span className="font-medium text-[var(--text-primary)] truncate">{getToolLabel(item.toolName, summaryArgs)}</span>
              <StatusTag failed={item.failed} status={item.status} />
            </div>
            {durationText && (
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums flex-shrink-0">{durationText}</span>
            )}
          </div>
        )}
      </div>

      <NestedToolsList nestedTools={item.nestedTools} />

      {hasDetail && (
        <CollapsibleContent open={detailOpen} className="pt-1">
          <ToolInvocationPanel
            toolName={item.toolName}
            toolArgs={resolvedArgs}
            toolArgsChars={item.toolArgsChars}
            argsIncomplete={argsIncomplete}
            argsNotice={toolArgsIncompleteNotice({
              toolArgsChars: item.toolArgsChars,
              toolArgsTruncated: item.toolArgsTruncated,
              unavailable: argsUnavailable,
            })}
            output={resolvedText}
            loading={textLoading}
            error={textError}
            retrySlot={
              <button type="button" onClick={retryText} className="underline hover:opacity-80 cursor-pointer">
                {t('common.retry')}
              </button>
            }
            failed={item.failed}
            status={item.status}
            nestedTools={item.nestedTools}
            onEnlarge={onZoom}
          />
        </CollapsibleContent>
      )}
    </div>
  );
}

interface GroupActivityStats {
  runningTools: ProcessGroupItem[];
  pendingTools: ProcessGroupItem[];
  doneToolsCount: number;
  runningThinking: boolean;
  hasActive: boolean;
}

export function getGroupActivityStats(
  group: ProcessGroupView,
  options: { showTools?: boolean } = {},
): GroupActivityStats {
  const showTools = options.showTools ?? true;
  const runningTools: ProcessGroupItem[] = [];
  const pendingTools: ProcessGroupItem[] = [];
  let doneToolsCount = 0;
  let runningThinking = false;

  if (showTools && group.lazyRanges) {
    for (const range of group.lazyRanges) {
      doneToolsCount += range.toolCount;
    }
  }

  for (const item of group.items) {
    if (item.kind === 'thinking') {
      if (item.status === 'running') runningThinking = true;
    } else if (item.status === 'running') {
      runningTools.push(item);
    } else if (item.status === 'pending') {
      pendingTools.push(item);
    } else {
      doneToolsCount += 1;
    }
  }

  const hasActive = runningTools.length > 0 || pendingTools.length > 0 || runningThinking;
  return { runningTools, pendingTools, doneToolsCount, runningThinking, hasActive };
}

export function formatGroupSummary(group: ProcessGroupView, stats: GroupActivityStats): { text: string; includesToolLabel: boolean } {
  const { thinkingCount, toolCount } = group;
  const { runningTools, pendingTools, doneToolsCount, runningThinking, hasActive } = stats;

  if (!hasActive) {
    if (thinkingCount > 0 && toolCount > 0) {
      return { text: translate('chat.process.sumThinkingTools', { tools: toolCount }), includesToolLabel: false };
    }
    if (toolCount > 0) {
      return { text: translate('chat.process.sumTools', { tools: toolCount }), includesToolLabel: false };
    }
    return { text: translate('chat.process.sumThinking', { count: thinkingCount }), includesToolLabel: false };
  }

  const activeToolCount = runningTools.length + pendingTools.length;

  if (runningTools.length > 0) {
    const currentTool = runningTools[runningTools.length - 1]!;
    const currentLabel = getToolLabel(currentTool.toolName, currentTool.toolArgs ?? currentTool.toolArgsPreview);
    if (thinkingCount === 0) {
      if (doneToolsCount > 0) {
        return {
          text: translate('chat.process.runningDone', { tool: currentLabel, done: doneToolsCount }),
          includesToolLabel: true,
        };
      }
      if (pendingTools.length > 0) {
        return {
          text: translate('chat.process.runningPending', { tool: currentLabel, pending: pendingTools.length }),
          includesToolLabel: true,
        };
      }
      return { text: translate('chat.process.runningSingle', { tool: currentLabel }), includesToolLabel: true };
    }
    if (doneToolsCount > 0) {
      return {
        text: translate('chat.process.thinkingOpsActive', { done: doneToolsCount, active: activeToolCount }),
        includesToolLabel: false,
      };
    }
    return { text: translate('chat.process.thinkingOps'), includesToolLabel: false };
  }

  if (pendingTools.length > 0) {
    if (thinkingCount === 0) {
      return {
        text: doneToolsCount > 0
          ? translate('chat.process.waitingDone', { pending: pendingTools.length, done: doneToolsCount })
          : translate('chat.process.waiting', { pending: pendingTools.length }),
        includesToolLabel: false,
      };
    }
    return {
      text: doneToolsCount > 0
        ? translate('chat.process.thinkingWaitingDone', { done: doneToolsCount, pending: pendingTools.length })
        : translate('chat.process.thinkingWaiting', { pending: pendingTools.length }),
      includesToolLabel: false,
    };
  }

  if (runningThinking) {
    return {
      text: doneToolsCount > 0
        ? translate('chat.process.thinkingDoneOps', { done: doneToolsCount })
        : translate('chat.md.thinkingInProgress'),
      includesToolLabel: false,
    };
  }

  return { text: translate('chat.md.processing'), includesToolLabel: false };
}

function ThinkingContentBox({
  text,
  loading,
  error,
  onRetry,
  onZoom,
  maxHeightClassName = 'max-h-56',
}: {
  text: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onZoom: () => void;
  maxHeightClassName?: string;
}) {
  const { t } = useI18n();
  const { copiedKey, failedKey, copyText } = useCopyFeedback();
  const copyState = copyFeedbackState(copiedKey, failedKey, 'thinking');

  return (
    <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-xs">
      <div className="flex items-center justify-between gap-2 px-3 py-1 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,var(--bg-surface))] select-none">
        <span className="text-[11px] font-medium text-[var(--text-secondary)]">{t('chat.md.thinkingHeader')}</span>
        <div className="flex items-center gap-1">
          {text.trim() && (
            <button
              type="button"
              onClick={() => copyText(text, 'thinking')}
              title={copyState === 'failed' ? t('common.copyFailedHint') : undefined}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {copyState === 'copied' ? (
                <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
              ) : copyState === 'failed' ? null : (
                <Copy className="w-3 h-3" />
              )}
              <span>
                {copyState === 'copied'
                  ? t('chat.copy.copied')
                  : copyState === 'failed'
                    ? t('common.copyFailed')
                    : t('chat.md.copy')}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onZoom}
            aria-label={t('chat.md.enlargeAria')}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
            <span>{t('chat.md.enlarge')}</span>
          </button>
        </div>
      </div>
      <div
        className={`p-2.5 text-xs text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] font-mono leading-relaxed ${maxHeightClassName} overflow-y-auto detail-scrollbar overscroll-contain select-text`}
      >
        {error ? (
          <span className="inline-flex items-center gap-2">
            <span>{error}</span>
            <button
              type="button"
              onClick={onRetry}
              className="underline text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
            >
              {t('common.retry')}
            </button>
          </span>
        ) : (
          text || (loading ? t('chat.md.loadingThinking') : '')
        )}
      </div>
    </div>
  );
}

export function SingleThinkingContent({
  item,
  open = true,
  onZoom,
}: {
  item: ProcessGroupItem;
  open?: boolean;
  onZoom: () => void;
}) {
  const {
    resolvedText: thinkingText,
    loading: thinkingLoading,
    error: thinkingError,
    retry: retryThinking,
  } = useDeferredEntryField({
    open,
    mode: 'thinking',
    item,
  });
  return (
    <ThinkingContentBox
      text={thinkingText}
      loading={thinkingLoading}
      error={thinkingError}
      onRetry={retryThinking}
      onZoom={onZoom}
      maxHeightClassName="max-h-56"
    />
  );
}

export function SingleToolContent({
  item,
  open = true,
  onZoom,
}: {
  item: ProcessGroupItem;
  open?: boolean;
  onZoom: () => void;
}) {
  const { t } = useI18n();
  const hasDeferredText = typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0;
  const hasDeferredArgs = toolArgsNeedFetch(item.toolArgs, item.toolArgsChars, item.toolArgsTruncated);
  const { resolvedText, resolvedArgs, argsIncomplete, argsUnavailable, loading, error, retry } =
    useDeferredEntryField({
    open,
    mode: 'text',
    item,
    enabled: hasDeferredText || hasDeferredArgs,
  });
  const hasAnyContent =
    Boolean(resolvedText.trim()) ||
    Boolean(resolvedArgs && Object.keys(resolvedArgs).length > 0) ||
    hasToolArgsContent(item.toolArgs, item.toolArgsChars) ||
    Boolean(error) ||
    loading;

  return (
    <div className="space-y-1.5">
      <NestedToolsList nestedTools={item.nestedTools} />
      {hasAnyContent ? (
        <ToolInvocationPanel
          toolName={item.toolName}
          toolArgs={resolvedArgs}
          toolArgsChars={item.toolArgsChars}
          argsIncomplete={argsIncomplete}
          argsNotice={toolArgsIncompleteNotice({
            toolArgsChars: item.toolArgsChars,
            toolArgsTruncated: item.toolArgsTruncated,
            unavailable: argsUnavailable,
          })}
          output={resolvedText}
          loading={loading}
          error={error}
          retrySlot={
            <button type="button" onClick={retry} className="underline hover:opacity-80 cursor-pointer">
              {t('common.retry')}
            </button>
          }
          failed={item.failed}
          status={item.status}
          nestedTools={item.nestedTools}
          onEnlarge={onZoom}
        />
      ) : !item.nestedTools?.length && (item.status === 'running' || item.status === 'pending') ? (
        // 已完成又没有输出：没有可展示的内容，渲染层不留空容器。
        <div className="py-1 text-xs text-[var(--text-muted)]">
          {item.status === 'running' ? t('chat.process.executingEl') : t('chat.process.waitingEl')}
        </div>
      ) : null}
    </div>
  );
}

export function ThinkingDetailRow({ item, onZoom }: { item: ProcessGroupItem; onZoom: () => void }) {
  const { t } = useI18n();
  const [detailOpen, setDetailOpen] = useState(false);
  const isRunning = item.status === 'running';
  const durationText = !isRunning ? formatProcessDuration(item.durationMs) : '';
  const {
    resolvedText: thinkingText,
    loading: thinkingLoading,
    error: thinkingError,
    retry: retryThinking,
  } = useDeferredEntryField({
    open: detailOpen,
    mode: 'thinking',
    item,
  });

  return (
    <div className="min-w-0 pl-3">
      <div className="relative flex items-center gap-1 min-w-0">
        <span
          aria-hidden="true"
          className={`absolute left-[-28px] top-1/2 -translate-y-1/2 w-[7px] h-[7px] rounded-full border border-[var(--bg-surface)] ${
            isRunning ? 'bg-amber-500 animate-pulse' : 'bg-amber-500/80'
          }`}
        />
        <button
          type="button"
          onClick={() => setDetailOpen((prev) => !prev)}
          className="flex-1 min-w-0 flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
        >
          <div className="flex items-center gap-1.5 min-w-0 text-xs text-[var(--text-secondary)]">
            <Sparkles className={`w-3.5 h-3.5 text-amber-500/90 flex-shrink-0 ${isRunning ? 'animate-pulse' : ''}`} />
            <span className="font-medium text-[var(--text-primary)] truncate">{t('chat.stepDialog.thinking')}</span>
            {isRunning && (
              <span className="inline-flex items-center text-[10px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0 animate-pulse">
                {t('chat.process.thinkingActive')}
              </span>
            )}
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
            {durationText && <span className="tabular-nums">{durationText}</span>}
            <span className="inline-flex items-center gap-0.5">
              <span>{detailOpen ? t('chat.row.collapse') : t('chat.row.detailBtn')}</span>
              <ChevronDown
                className={`w-3 h-3 transition-transform duration-150 ${detailOpen ? 'rotate-0' : '-rotate-90'}`}
              />
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={onZoom}
          title={t('chat.md.enlargeAria')}
          aria-label={t('chat.md.enlargeAria')}
          className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer flex-shrink-0"
        >
          <Maximize2 className="w-3 h-3" />
        </button>
      </div>

      <CollapsibleContent open={detailOpen} className="pt-1">
        <ThinkingContentBox
          text={thinkingText}
          loading={thinkingLoading}
          error={thinkingError}
          onRetry={retryThinking}
          onZoom={onZoom}
          maxHeightClassName="max-h-48"
        />
      </CollapsibleContent>
    </div>
  );
}
