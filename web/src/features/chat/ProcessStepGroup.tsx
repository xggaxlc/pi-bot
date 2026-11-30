import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Paperclip,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  formatProcessDuration,
  getToolLabel,
  type ProcessGroupItem,
  type ProcessGroupView,
  type ProcessNestedToolItem,
} from '../../lib/processGroup';
import type { BotConfig } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { EntryTimestamp } from '../../components/EntryTimestamp';
import { api } from '../../lib/api';
import { entryContentPath, thinkingPath } from '../../lib/entryThinking';
import { patchEntryText, patchEntryThinking } from '../../app/appStore';
import { store } from '../../store/state';

function ToolStepIcon({ toolName }: { toolName?: string }) {
  switch (toolName) {
    case 'bash':
    case 'powershell':
      return <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    case 'read':
    case 'read_file':
    case 'write':
    case 'edit':
    case 'list_dir':
    case 'grep':
    case 'glob':
      return <FileText className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    case 'web_search':
    case 'web_fetch':
      return <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    case 'send_file':
      return <Paperclip className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    default:
      return <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
  }
}

function StatusTag({ failed, status }: { failed?: boolean; status?: ProcessGroupItem['status'] }) {
  if (status === 'running') {
    return (
      <span className="inline-flex items-center text-[10px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0 animate-pulse">
        执行中
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className="inline-flex items-center text-[10px] text-[var(--text-muted)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
        等待中
      </span>
    );
  }
  if (failed) {
    return (
      <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
        失败
      </span>
    );
  }
  return (
    <span className="inline-flex items-center text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
      完成
    </span>
  );
}

function NestedToolsList({ nestedTools }: { nestedTools?: readonly ProcessNestedToolItem[] }) {
  if (!nestedTools || nestedTools.length === 0) return null;
  return (
    <div className="mt-1 ml-2 pl-2.5 border-l border-[var(--border-subtle)] space-y-1" data-nested-tools="">
      {nestedTools.map((sub) => (
        <div key={sub.key} className="min-w-0 text-[11px] text-[var(--text-secondary)]">
          <div className="flex items-center gap-1.5 min-w-0">
            <ToolStepIcon toolName={sub.name} />
            <span className="font-medium text-[var(--text-primary)] truncate">
              {getToolLabel(sub.name)}
            </span>
            <StatusTag
              failed={sub.status === 'error'}
              status={sub.status === 'error' ? 'done' : sub.status}
            />
            {typeof sub.durationMs === 'number' && (
              <span className="text-[10px] text-[var(--text-muted)] tabular-nums flex-shrink-0">
                {sub.durationMs}ms
              </span>
            )}
          </div>
          {sub.args && (
            <div className="mt-0.5 pl-5 font-mono text-[10.5px] text-[var(--text-muted)] truncate select-text">
              {sub.args}
            </div>
          )}
          {sub.error && (
            <div className="mt-0.5 pl-5 text-[10.5px] text-rose-600 dark:text-rose-400 break-words select-text">
              {sub.error}
            </div>
          )}
        </div>
      ))}
    </div>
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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const cid = item.conversationId || store.get().threads.conversationId;
  const inline = mode === 'thinking' ? (item.text ?? '').trim() : item.text ?? '';
  const hasInline = Boolean((item.text ?? '').trim());
  const canFetchText =
    mode === 'thinking' || (typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0);
  const resolvedText = hasInline ? inline : (fetched ?? '');

  useEffect(() => {
    setFetched(null);
    setError(null);
    setLoading(false);
    setRetryNonce(0);
  }, [item.entryId, cid, mode]);

  useEffect(() => {
    if (!open || !enabled) return;
    if (item.status === 'running' || item.status === 'pending') return;
    if (hasInline || fetched !== null || !canFetchText) return;
    const entryId = item.entryId;
    if (!entryId || !cid) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const path = mode === 'thinking' ? thinkingPath(cid, entryId) : entryContentPath(cid, entryId);
    void api<{ thinking?: string; text?: string }>(path)
      .then((result) => {
        if (cancelled) return;
        if (mode === 'thinking') {
          const text = result?.thinking ?? '';
          setFetched(text);
          patchEntryThinking(entryId, text, cid);
        } else {
          const text = result?.text ?? '';
          setFetched(text);
          patchEntryText(entryId, text, cid);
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
  }, [open, enabled, mode, item.status, hasInline, fetched, canFetchText, item.entryId, cid, retryNonce]);

  const retry = () => {
    setError(null);
    setRetryNonce((n) => n + 1);
  };

  return { resolvedText, loading, error, retry };
}

function ToolDetailRow({ item }: { item: ProcessGroupItem }) {
  const [detailOpen, setDetailOpen] = useState(false);
  const hasDeferred = typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0;
  // 只有**真有内容可看**时才给「详情」入口。以前这里把「已完成」也算成可展开的理由，
  // 于是没有输出（被中断 / 超时的 bash 之类）的完成项也能点开，展开后只剩一个带 padding 的空黑块。
  const hasDetail = Boolean(item.text?.trim()) || hasDeferred || Boolean(item.nestedTools?.length);
  const canToggleDetail = hasDetail;
  const durationText =
    item.status !== 'running' && item.status !== 'pending' ? formatProcessDuration(item.durationMs) : '';
  const { resolvedText, loading: textLoading, error: textError, retry: retryText } = useDeferredEntryField({
    open: detailOpen,
    mode: 'text',
    item,
    enabled: hasDeferred,
  });

  const dotColor = item.failed
    ? 'bg-rose-500'
    : item.status === 'running'
      ? 'bg-amber-500 animate-pulse'
      : item.status === 'pending'
        ? 'bg-[color-mix(in_srgb,var(--text-muted)_40%,transparent)]'
        : 'bg-[var(--border-strong)]';

  return (
    <div className="min-w-0 pl-3">
      <div className="relative">
        <span
          aria-hidden="true"
          className={`absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full border border-[var(--bg-surface)] ${dotColor}`}
        />
        {canToggleDetail ? (
          <button
            type="button"
            onClick={() => setDetailOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
          >
            <div className="flex items-center gap-1.5 min-w-0 text-xs text-[var(--text-secondary)]">
              <ToolStepIcon toolName={item.toolName} />
              <span className="font-medium text-[var(--text-primary)] truncate">{getToolLabel(item.toolName)}</span>
              <StatusTag failed={item.failed} status={item.status} />
            </div>
            <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
              {durationText && <span className="tabular-nums">{durationText}</span>}
              <span className="inline-flex items-center gap-0.5">
                <span>{detailOpen ? '收起' : '详情'}</span>
                {detailOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              </span>
            </span>
          </button>
        ) : (
          <div className="w-full flex items-center justify-between gap-2 py-1 px-2 min-w-0 text-xs text-[var(--text-secondary)]">
            <div className="flex items-center gap-1.5 min-w-0">
              <ToolStepIcon toolName={item.toolName} />
              <span className="font-medium text-[var(--text-primary)] truncate">{getToolLabel(item.toolName)}</span>
              <StatusTag failed={item.failed} status={item.status} />
            </div>
            {durationText && (
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums flex-shrink-0">{durationText}</span>
            )}
          </div>
        )}
      </div>

      <NestedToolsList nestedTools={item.nestedTools} />

      {detailOpen && hasDetail && (
        <div className="mt-1 p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] border border-[var(--border-code,rgba(255,255,255,0.1))] font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
          {textError ? (
            <span className="inline-flex items-center gap-2 text-rose-300">
              <span>{textError}</span>
              <button type="button" onClick={retryText} className="underline hover:opacity-80 cursor-pointer">
                重试
              </button>
            </span>
          ) : (
            resolvedText || (textLoading ? '正在加载详情…' : item.nestedTools?.length ? '已记录以上子步骤调用' : '')
          )}
        </div>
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
    const currentLabel = getToolLabel(runningTools[runningTools.length - 1]!.toolName);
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

function SingleThinkingContent({ item }: { item: ProcessGroupItem }) {
  const {
    resolvedText: thinkingText,
    loading: thinkingLoading,
    error: thinkingError,
    retry: retryThinking,
  } = useDeferredEntryField({
    open: true,
    mode: 'thinking',
    item,
  });
  return (
    <div className="py-1 text-xs text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] font-mono max-h-56 overflow-y-auto select-text">
      {thinkingError ? (
        <span className="inline-flex items-center gap-2">
          <span>{thinkingError}</span>
          <button
            type="button"
            onClick={retryThinking}
            className="underline text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
          >
            重试
          </button>
        </span>
      ) : (
        thinkingText || (thinkingLoading ? '正在加载思考…' : '')
      )}
    </div>
  );
}

function SingleToolContent({ item }: { item: ProcessGroupItem }) {
  const hasDeferred = typeof item.textChars === 'number' && Number.isFinite(item.textChars) && item.textChars > 0;
  const { resolvedText, loading, error, retry } = useDeferredEntryField({
    open: true,
    mode: 'text',
    item,
    enabled: hasDeferred,
  });
  return (
    <div className="space-y-1.5">
      <NestedToolsList nestedTools={item.nestedTools} />
      {error ? (
        <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-code,#191816)] text-rose-300 border border-[var(--border-code,rgba(255,255,255,0.1))] font-mono text-[11px] leading-relaxed">
          <span className="inline-flex items-center gap-2">
            <span>{error}</span>
            <button type="button" onClick={retry} className="underline hover:opacity-80 cursor-pointer">
              重试
            </button>
          </span>
        </div>
      ) : resolvedText ? (
        <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] border border-[var(--border-code,rgba(255,255,255,0.1))] font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
          {resolvedText}
        </div>
      ) : loading ? (
        <div className="p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-code,#191816)] text-[var(--text-code-muted,#a8a29e)] border border-[var(--border-code,rgba(255,255,255,0.1))] font-mono text-[11px] leading-relaxed">
          正在加载详情…
        </div>
      ) : !item.nestedTools?.length && (item.status === 'running' || item.status === 'pending') ? (
        // 已完成又没有输出：没有可展示的内容，渲染层不留空容器。
        <div className="py-1 text-xs text-[var(--text-muted)]">
          {item.status === 'running' ? '正在执行…' : '等待执行…'}
        </div>
      ) : null}
    </div>
  );
}

function ThinkingDetailRow({ item }: { item: ProcessGroupItem }) {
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
      <div className="relative">
        <span
          aria-hidden="true"
          className={`absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full border border-[var(--bg-surface)] ${
            isRunning ? 'bg-amber-500 animate-pulse' : 'bg-amber-500/80'
          }`}
        />
        <button
          type="button"
          onClick={() => setDetailOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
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
              {detailOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            </span>
          </span>
        </button>
      </div>

      {detailOpen && (
        <div className="mt-1 p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] font-mono text-xs leading-relaxed max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] select-text">
          {thinkingError ? (
            <span className="inline-flex items-center gap-2">
              <span>{thinkingError}</span>
              <button
                type="button"
                onClick={retryThinking}
                className="underline text-[var(--accent-brand)] hover:opacity-80 cursor-pointer"
              >
                重试
              </button>
            </span>
          ) : (
            thinkingText || (thinkingLoading ? '正在加载思考…' : '')
          )}
        </div>
      )}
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

  const singleItem = group.items.length === 1 ? group.items[0] : null;
  const isSingleTool = singleItem?.kind === 'tool';
  const isSingleThinking = singleItem?.kind === 'thinking';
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
      return <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    }
    return <Sparkles className="w-3.5 h-3.5 text-amber-500/90 flex-shrink-0" />;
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

  const groupBody = (
    <div
      className={turnHeader || flush ? 'min-w-0 select-none' : 'pl-11 pr-2 my-0.5 min-w-0 select-none'}
      data-process-group=""
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex items-center gap-1.5 max-w-full py-1 px-2.5 ${flush ? '' : '-ml-2'} rounded-[var(--radius-sm)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer text-left`}
      >
        {renderLeadIcon()}
        {isSingleTool ? (
          singleItem.status === 'running' ? (
            <span className="font-medium text-[var(--text-secondary)] truncate">
              {getToolLabel(singleItem.toolName)} 执行中…
              {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                <span className="font-normal text-[var(--text-muted)]">
                  {' '}
                  · {singleItem.nestedTools.length} 步
                </span>
              )}
            </span>
          ) : (
            <>
              <span className="font-medium text-[var(--text-secondary)] truncate">
                {getToolLabel(singleItem.toolName)}
                {singleItem.nestedTools && singleItem.nestedTools.length > 0 && (
                  <span className="font-normal text-[var(--text-muted)]">
                    {' '}
                    · {singleItem.nestedTools.length} 步
                  </span>
                )}
              </span>
              <StatusTag failed={singleItem.failed} status={singleItem.status} />
              {groupDuration && (
                <span className="text-[11px] font-normal text-[var(--text-muted)] tabular-nums flex-shrink-0">
                  {groupDuration}
                </span>
              )}
            </>
          )
        ) : isSingleThinking ? (
          <>
            <span className="font-medium text-[var(--text-secondary)] truncate">
              {singleItem.status === 'running' ? '正在深度思考…' : '已完成深度思考'}
            </span>
            {groupDuration && (
              <span className="text-[11px] font-normal text-[var(--text-muted)] tabular-nums flex-shrink-0">
                · {groupDuration}
              </span>
            )}
          </>
        ) : (
          <>
            <span className="font-medium text-[var(--text-secondary)] truncate">
              {summary?.text}
              {toolPreview && (
                <span className="font-normal text-[var(--text-muted)]">{toolPreview}</span>
              )}
            </span>
            {groupDuration && (
              <span className="text-[11px] font-normal text-[var(--text-muted)] tabular-nums flex-shrink-0">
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
        <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] flex-shrink-0 ml-0.5">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      {open && (
        <div className="mt-1 ml-1.5 pl-3 border-l border-[var(--border-strong)] max-w-2xl space-y-1.5">
          {isSingleTool ? (
            <SingleToolContent item={singleItem} />
          ) : isSingleThinking ? (
            <SingleThinkingContent item={singleItem} />
          ) : (
            group.items.map((item) =>
              item.kind === 'thinking' ? (
                <ThinkingDetailRow key={item.key} item={item} />
              ) : (
                <ToolDetailRow key={item.key} item={item} />
              ),
            )
          )}
        </div>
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
