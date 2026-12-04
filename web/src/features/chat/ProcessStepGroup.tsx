import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  Maximize2,
  Sparkles,
  Wrench,
} from 'lucide-react';
import {
  formatProcessDuration,
  getToolLabel,
  type ProcessGroupItem,
  type ProcessGroupView,
} from '../../lib/processGroup';
import {
  getToolInputSummary,
  hasToolArgsContent,
  toolArgsIncompleteNotice,
  toolArgsNeedFetch,
} from '../../lib/toolDisplay';
import type { BotConfig } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { EntryTimestamp } from '../../components/EntryTimestamp';
import { api } from '../../lib/api';
import { entryContentPath, thinkingPath } from '../../lib/entryThinking';
import { usePresence } from '../../lib/usePresence';
import { patchEntryText, patchEntryThinking } from '../../app/appStore';
import { store } from '../../store/state';
import {
  NestedToolsList,
  StatusTag,
  ToolInvocationPanel,
  ToolStepIcon,
  useCopyFeedback,
} from './ToolInvocationPanel';
import { ProcessStepDetailDialog } from './ProcessStepDetailDialog';

export function CollapsibleContent({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const { present } = usePresence(open, 200);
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

function hasToolDetailContent(item: ProcessGroupItem): boolean {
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
          setError(mode === 'thinking' ? '思考内容加载失败，请稍后重试' : '工具详情加载失败，请稍后重试');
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

function ToolDetailRow({ item, onZoom }: { item: ProcessGroupItem; onZoom: () => void }) {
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
    <div className="min-w-0 pl-3">
      <div className="relative flex items-center gap-1 min-w-0">
        <span
          aria-hidden="true"
          className={`absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full border border-[var(--bg-surface)] ${dotColor}`}
        />
        {canToggleDetail ? (
          <>
            <button
              type="button"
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
                  <span>{detailOpen ? '收起' : '详情'}</span>
                  <ChevronDown
                    className={`w-3 h-3 transition-transform duration-150 ${detailOpen ? 'rotate-0' : '-rotate-90'}`}
                  />
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={onZoom}
              title="放大查看"
              aria-label="放大查看"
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
                重试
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

function getGroupActivityStats(group: ProcessGroupView): GroupActivityStats {
  const runningTools: ProcessGroupItem[] = [];
  const pendingTools: ProcessGroupItem[] = [];
  let doneToolsCount = 0;
  let runningThinking = false;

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

function formatGroupSummary(group: ProcessGroupView, stats: GroupActivityStats): { text: string; includesToolLabel: boolean } {
  const { thinkingCount, toolCount } = group;
  const { runningTools, pendingTools, doneToolsCount, runningThinking, hasActive } = stats;

  if (!hasActive) {
    if (thinkingCount > 0 && toolCount > 0) {
      return { text: `已完成思考与 ${toolCount} 次操作`, includesToolLabel: false };
    }
    if (toolCount > 0) {
      return { text: `已执行 ${toolCount} 次操作`, includesToolLabel: false };
    }
    return { text: `${thinkingCount} 段思考过程`, includesToolLabel: false };
  }

  const activeToolCount = runningTools.length + pendingTools.length;

  if (runningTools.length > 0) {
    const currentTool = runningTools[runningTools.length - 1]!;
    const currentLabel = getToolLabel(currentTool.toolName, currentTool.toolArgs ?? currentTool.toolArgsPreview);
    if (thinkingCount === 0) {
      if (doneToolsCount > 0) {
        return { text: `${currentLabel} 执行中…（已完成 ${doneToolsCount} 项）`, includesToolLabel: true };
      }
      if (pendingTools.length > 0) {
        return { text: `${currentLabel} 执行中…（等待 ${pendingTools.length} 项）`, includesToolLabel: true };
      }
      return { text: `${currentLabel} 执行中…`, includesToolLabel: true };
    }
    if (doneToolsCount > 0) {
      return {
        text: `正在思考与执行操作（已完成 ${doneToolsCount} 次，进行中 ${activeToolCount} 项）…`,
        includesToolLabel: false,
      };
    }
    return { text: '正在思考与执行操作…', includesToolLabel: false };
  }

  if (pendingTools.length > 0) {
    if (thinkingCount === 0) {
      return {
        text: doneToolsCount > 0
          ? `等待执行 ${pendingTools.length} 项（已完成 ${doneToolsCount} 项）`
          : `等待执行 ${pendingTools.length} 项`,
        includesToolLabel: false,
      };
    }
    return {
      text: doneToolsCount > 0
        ? `正在思考与执行操作（已完成 ${doneToolsCount} 次，等待 ${pendingTools.length} 项）…`
        : `正在思考，等待执行 ${pendingTools.length} 项…`,
      includesToolLabel: false,
    };
  }

  if (runningThinking) {
    return {
      text: doneToolsCount > 0 ? `正在思考与执行操作（已完成 ${doneToolsCount} 次操作）…` : '正在深度思考…',
      includesToolLabel: false,
    };
  }

  return { text: '处理中…', includesToolLabel: false };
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
  const { copiedKey, copyText } = useCopyFeedback();

  return (
    <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden shadow-xs">
      <div className="flex items-center justify-between gap-2 px-3 py-1 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,var(--bg-surface))] select-none">
        <span className="text-[11px] font-medium text-[var(--text-secondary)]">思考内容</span>
        <div className="flex items-center gap-1">
          {text.trim() && (
            <button
              type="button"
              onClick={() => copyText(text, 'thinking')}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {copiedKey === 'thinking' ? (
                <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              <span>{copiedKey === 'thinking' ? '已复制' : '复制'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onZoom}
            aria-label="放大查看"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
            <span>放大</span>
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
              重试
            </button>
          </span>
        ) : (
          text || (loading ? '正在加载思考…' : '')
        )}
      </div>
    </div>
  );
}

function SingleThinkingContent({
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

function SingleToolContent({
  item,
  open = true,
  onZoom,
}: {
  item: ProcessGroupItem;
  open?: boolean;
  onZoom: () => void;
}) {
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
              重试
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
          {item.status === 'running' ? '正在执行…' : '等待执行…'}
        </div>
      ) : null}
    </div>
  );
}

function ThinkingDetailRow({ item, onZoom }: { item: ProcessGroupItem; onZoom: () => void }) {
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
          className={`absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full border border-[var(--bg-surface)] ${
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
            <span className="font-medium text-[var(--text-primary)] truncate">思考过程</span>
            {isRunning && (
              <span className="inline-flex items-center text-[10px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0 animate-pulse">
                思考中
              </span>
            )}
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
            {durationText && <span className="tabular-nums">{durationText}</span>}
            <span className="inline-flex items-center gap-0.5">
              <span>{detailOpen ? '收起' : '详情'}</span>
              <ChevronDown
                className={`w-3 h-3 transition-transform duration-150 ${detailOpen ? 'rotate-0' : '-rotate-90'}`}
              />
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={onZoom}
          title="放大查看"
          aria-label="放大查看"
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

export interface ProcessStepGroupProps {
  group: ProcessGroupView;
  /** 齐左对齐（无左侧头像列，如协作任务详情弹窗），不加 `pl-11` 缩进。 */
  flush?: boolean;
  /** 默认是否展开（测试或受控场景用，默认折叠）。 */
  defaultOpen?: boolean;
  /** 当此过程组是本轮助手回复的第一个可见块时，由它承载头像与名字，避免总结条悬在头像上方。 */
  turnHeader?: {
    activeBot: BotConfig | null;
    timestamp?: number;
    timestampFallback?: string;
    timestampLabel?: string;
    streaming?: boolean;
  };
}

/**
 * 时间线上的「中间过程折叠组」：把连续的 thinking-only 回合与工具调用收拢为一行轻量时间线轨道摘要，
 * 避免每个中间步骤单独占一个头像气泡或厚重卡片。
 */
export const ProcessStepGroup: React.FC<ProcessStepGroupProps> = ({
  group,
  flush = false,
  defaultOpen = false,
  turnHeader,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const [zoomIndex, setZoomIndex] = useState<number | null>(null);

  const singleItem = group.items.length === 1 ? group.items[0] : null;
  const isSingleTool = singleItem?.kind === 'tool';
  const isSingleThinking = singleItem?.kind === 'thinking';
  const singleHasExpandableBody = !isSingleTool
    ? true
    : hasToolDetailContent(singleItem) || singleItem.status === 'running' || singleItem.status === 'pending';
  const singleLabelArgs = isSingleTool ? (singleItem.toolArgs ?? singleItem.toolArgsPreview) : undefined;
  const singleInputSummary = isSingleTool
    ? getToolInputSummary(singleItem.toolName, singleLabelArgs)
    : '';
  const stats = getGroupActivityStats(group);
  const summary = !singleItem ? formatGroupSummary(group, stats) : null;

  const renderLeadIcon = () => {
    if (stats.runningTools.length > 0) {
      return <Wrench className="w-3.5 h-3.5 text-amber-500 animate-pulse flex-shrink-0" />;
    }
    if (stats.runningThinking) {
      return <Sparkles className="w-3.5 h-3.5 text-amber-500 animate-pulse flex-shrink-0" />;
    }
    if (stats.pendingTools.length > 0) {
      return <Wrench className="w-3.5 h-3.5 text-amber-500/80 flex-shrink-0" />;
    }
    if (group.failedCount > 0) {
      return <AlertCircle className="w-3.5 h-3.5 text-rose-500 flex-shrink-0" />;
    }
    if (isSingleTool) {
      return <ToolStepIcon toolName={singleItem.toolName} />;
    }
    if (group.toolCount > 0) {
      return <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-80 flex-shrink-0" />;
    }
    return <Sparkles className="w-3.5 h-3.5 text-amber-500/75 flex-shrink-0" />;
  };

  const toolPreview =
    !singleItem && !summary?.includesToolLabel && group.toolLabels.length > 0
      ? ` · ${group.toolLabels.slice(0, 3).join('、')}${group.toolLabels.length > 3 ? '…' : ''}`
      : '';

  const showInlineProcessingBadge = Boolean(group.live && !stats.hasActive && !turnHeader);
  const groupDuration =
    !stats.hasActive && !group.live
      ? formatProcessDuration(singleItem ? (singleItem.durationMs ?? group.durationMs) : group.durationMs)
      : '';
  const hasTurnTimestamp =
    Boolean(turnHeader) &&
    ((typeof turnHeader?.timestamp === 'number' &&
      (turnHeader.timestamp > 0 || Boolean(turnHeader.timestampFallback))) ||
      Boolean(turnHeader?.timestampLabel));

  const headerInner = (
    <>
      {renderLeadIcon()}
      {isSingleTool ? (
        singleItem.status === 'running' ? (
          <>
            <span className="font-medium text-[var(--text-secondary)] shrink-0">
              {getToolLabel(singleItem.toolName, singleLabelArgs)} 执行中…
              {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                <span className="font-normal text-[var(--text-muted)]">
                  {' '}
                  · {singleItem.nestedTools.length} 步
                </span>
              )}
            </span>
            {singleInputSummary && (
              <span className="font-mono text-[11px] text-[var(--text-muted)] truncate min-w-0">
                {singleInputSummary}
              </span>
            )}
          </>
        ) : (
          <>
            <span
              className={
                singleItem.failed
                  ? 'font-medium text-[var(--text-secondary)] shrink-0'
                  : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors shrink-0'
              }
            >
              {getToolLabel(singleItem.toolName, singleLabelArgs)}
              {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                <span className="opacity-80">
                  {' '}
                  · {singleItem.nestedTools.length} 步
                </span>
              )}
            </span>
            <StatusTag failed={singleItem.failed} status={singleItem.status} subtle />
            {singleInputSummary && (
              <span className="font-mono text-[10.5px] text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] truncate min-w-0">
                {singleInputSummary}
              </span>
            )}
            {groupDuration && (
              <span className="text-[10.5px] font-normal text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] tabular-nums flex-shrink-0">
                {groupDuration}
              </span>
            )}
          </>
        )
      ) : isSingleThinking ? (
        <>
          <span
            className={
              singleItem.status === 'running'
                ? 'font-medium text-[var(--text-secondary)] truncate'
                : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors truncate'
            }
          >
            {singleItem.status === 'running' ? '正在深度思考…' : '已完成深度思考'}
          </span>
          {groupDuration && (
            <span className="text-[10.5px] font-normal text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] tabular-nums flex-shrink-0">
              · {groupDuration}
            </span>
          )}
        </>
      ) : (
        <>
          <span
            className={
              stats.hasActive || group.failedCount > 0
                ? 'font-medium text-[var(--text-secondary)] truncate'
                : 'font-normal text-[var(--text-muted)] group-hover/step:text-[var(--text-secondary)] transition-colors truncate'
            }
          >
            {summary?.text}
            {toolPreview && (
              <span className="font-normal opacity-80">{toolPreview}</span>
            )}
          </span>
          {groupDuration && (
            <span className="text-[10.5px] font-normal text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)] tabular-nums flex-shrink-0">
              · {groupDuration}
            </span>
          )}
          {group.failedCount > 0 && (
            <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
              {group.failedCount} 项失败
            </span>
          )}
        </>
      )}
      {showInlineProcessingBadge && (
        <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-brand)] flex-shrink-0 ml-0.5">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" />
          <span>处理中</span>
        </span>
      )}
      {singleHasExpandableBody && (
        <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] flex-shrink-0 ml-0.5">
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${open ? 'rotate-0' : '-rotate-90'}`}
          />
        </span>
      )}
    </>
  );

  const canZoomSingleItem = Boolean(singleItem && (isSingleThinking || hasToolDetailContent(singleItem)));

  const groupBody = (
    <div
      className={turnHeader || flush ? 'min-w-0 select-none' : 'pl-11 pr-2 my-0.5 min-w-0 select-none'}
      data-process-group=""
    >
      <div className="group/step-row inline-flex items-center gap-1 max-w-full">
        {singleHasExpandableBody ? (
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            className={`group/step inline-flex items-center gap-1.5 max-w-full min-w-0 py-0.5 px-2 ${flush ? '' : '-ml-2'} rounded-[var(--radius-sm)] text-[11.5px] text-[var(--text-muted)] bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)] hover:text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--bg-surface-2)_90%,transparent)] transition-colors cursor-pointer text-left`}
          >
            {headerInner}
          </button>
        ) : (
          <div
            className={`inline-flex items-center gap-1.5 max-w-full min-w-0 py-0.5 px-2 ${flush ? '' : '-ml-2'} rounded-[var(--radius-sm)] text-[11.5px] text-[var(--text-muted)] bg-[color-mix(in_srgb,var(--bg-surface-2)_52%,transparent)] text-left`}
          >
            {headerInner}
          </div>
        )}
        {canZoomSingleItem && (
          <button
            type="button"
            onClick={() => setZoomIndex(0)}
            title="放大查看"
            aria-label="放大查看"
            className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] opacity-50 group-hover/step-row:opacity-90 hover:!opacity-100 hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-[color,background-color,opacity] cursor-pointer flex-shrink-0"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
        )}
      </div>

      {singleHasExpandableBody && (
        <CollapsibleContent open={open} className="pt-1">
          <div className="ml-1.5 pl-3 border-l border-[var(--border-strong)] max-w-2xl space-y-1.5">
            {isSingleTool ? (
              <SingleToolContent item={singleItem} open={open} onZoom={() => setZoomIndex(0)} />
            ) : isSingleThinking ? (
              <SingleThinkingContent item={singleItem} open={open} onZoom={() => setZoomIndex(0)} />
            ) : (
              group.items.map((item, idx) =>
                item.kind === 'thinking' ? (
                  <ThinkingDetailRow key={item.key} item={item} onZoom={() => setZoomIndex(idx)} />
                ) : (
                  <ToolDetailRow key={item.key} item={item} onZoom={() => setZoomIndex(idx)} />
                ),
              )
            )}
          </div>
        </CollapsibleContent>
      )}

      {zoomIndex !== null && (
        <ProcessStepDetailDialog
          open
          items={group.items}
          initialIndex={zoomIndex}
          onOpenChange={(next) => {
            if (!next) setZoomIndex(null);
          }}
        />
      )}
    </div>
  );

  if (!turnHeader) return groupBody;

  return (
    <div className="flex items-start gap-3">
      <div className="mt-0.5 select-none shrink-0">
        <BotAvatarIcon
          avatar={turnHeader.activeBot?.avatar}
          name={turnHeader.activeBot?.name || 'Bot'}
          size="md"
        />
      </div>
      <div className="flex-1 min-w-0 max-w-[760px] space-y-1">
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] select-none">
          <span className="font-semibold text-[var(--text-primary)]">
            {turnHeader.activeBot?.name || '智能体'}
          </span>
          {turnHeader.streaming ? (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-brand)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)] animate-pulse" />
              <span>处理中</span>
            </span>
          ) : hasTurnTimestamp ? (
            <>
              <span className="text-[10px]">·</span>
              <span className="tabular-nums">
                {typeof turnHeader.timestamp === 'number' ? (
                  <EntryTimestamp ts={turnHeader.timestamp} fallback={turnHeader.timestampFallback} />
                ) : (
                  turnHeader.timestampLabel
                )}
              </span>
            </>
          ) : null}
        </div>
        {groupBody}
      </div>
    </div>
  );
};
