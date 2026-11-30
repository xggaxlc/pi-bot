import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Sparkles,
  WrapText,
} from 'lucide-react';
import { DialogShell } from '../../ui/DialogShell';
import { Button } from '../../ui/Button';
import { api } from '../../lib/api';
import { entryContentPath, thinkingPath } from '../../lib/entryThinking';
import { formatProcessDuration, getToolLabel, type ProcessGroupItem } from '../../lib/processGroup';
import { formatToolCombinedCopyText, hasToolArgsContent } from '../../lib/toolDisplay';
import { patchEntryText, patchEntryThinking } from '../../app/appStore';
import { store } from '../../store/state';
import { cn } from '../../lib/utils';
import {
  NestedToolsList,
  StatusTag,
  ToolInputSection,
  ToolStepIcon,
  useCopyFeedback,
} from './ToolInvocationPanel';

export interface ProcessStepDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly ProcessGroupItem[];
  initialIndex?: number;
}

const MODAL_CONTENT_CLASS =
  'w-[min(94vw,58rem)] h-[min(86dvh,48rem)] max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:h-[90dvh] max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/**
 * 放大查看思考过程与工具调用详情的大窗口：
 * 支持宽视图阅读输入/输出、按需补全延迟正文与入参、切换自动换行与同组前后步骤切换。
 */
export const ProcessStepDetailDialog: React.FC<ProcessStepDetailDialogProps> = ({
  open,
  onOpenChange,
  items,
  initialIndex = 0,
}) => {
  const safeInitial = items.length > 0 ? Math.min(Math.max(0, initialIndex), items.length - 1) : 0;
  const [activeIndex, setActiveIndex] = useState(safeInitial);
  const [wrapOutput, setWrapOutput] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [fetchedTextByKey, setFetchedTextByKey] = useState<Record<string, string>>({});
  const [fetchedArgsByKey, setFetchedArgsByKey] = useState<Record<string, Record<string, unknown>>>({});
  const { copiedKey, copyText } = useCopyFeedback();

  useEffect(() => {
    if (open) {
      setActiveIndex(safeInitial);
      setError(null);
    }
  }, [open, safeInitial]);

  const item = items[activeIndex];
  const cid = item ? item.conversationId || store.get().threads.conversationId : '';

  const resolvedThinkingOrText = item
    ? item.text?.trim()
      ? item.text
      : (fetchedTextByKey[item.key] ?? item.text ?? '')
    : '';

  const resolvedArgs = item
    ? item.toolArgs && Object.keys(item.toolArgs).length > 0
      ? item.toolArgs
      : fetchedArgsByKey[item.key]
    : undefined;

  const hasDeferredText = Boolean(
    item &&
      (item.kind === 'thinking'
        ? !item.text?.trim() && Boolean(item.entryId)
        : !item.text?.trim() && typeof item.textChars === 'number' && item.textChars > 0),
  );
  const hasDeferredArgs = Boolean(
    item &&
      item.kind === 'tool' &&
      !resolvedArgs &&
      typeof item.toolArgsChars === 'number' &&
      item.toolArgsChars > 0,
  );

  useEffect(() => {
    if (!open || !item) return;
    if (item.status === 'running' || item.status === 'pending') return;
    const entryId = item.entryId;
    if (!entryId || !cid) return;

    const alreadyFetchedText = fetchedTextByKey[item.key] !== undefined;
    const needText = item.kind === 'thinking'
      ? !item.text?.trim() && !alreadyFetchedText
      : hasDeferredText && !alreadyFetchedText;
    const needArgs = item.kind === 'tool' && hasDeferredArgs && fetchedArgsByKey[item.key] === undefined;
    if (!needText && !needArgs) return;

    let cancelled = false;
    setLoading(true);
    setError(null);
    const path = item.kind === 'thinking' ? thinkingPath(cid, entryId) : entryContentPath(cid, entryId);
    void api<{ thinking?: string; text?: string; toolArgs?: Record<string, unknown> }>(path)
      .then((res) => {
        if (cancelled) return;
        if (item.kind === 'thinking') {
          const text = res?.thinking ?? '';
          setFetchedTextByKey((prev) => ({ ...prev, [item.key]: text }));
          patchEntryThinking(entryId, text, cid);
        } else {
          const text = res?.text ?? '';
          const nextArgs =
            res?.toolArgs && typeof res.toolArgs === 'object' && !Array.isArray(res.toolArgs)
              ? res.toolArgs
              : undefined;
          setFetchedTextByKey((prev) => ({ ...prev, [item.key]: text }));
          if (nextArgs) {
            setFetchedArgsByKey((prev) => ({ ...prev, [item.key]: nextArgs }));
          }
          patchEntryText(entryId, text, cid, nextArgs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(item.kind === 'thinking' ? '思考内容加载失败，请稍后重试' : '工具详情加载失败，请稍后重试');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, item, cid, hasDeferredText, hasDeferredArgs, fetchedTextByKey, fetchedArgsByKey, retryNonce]);

  if (!item) return null;

  const isThinking = item.kind === 'thinking';
  const titleText = isThinking ? '思考过程' : getToolLabel(item.toolName);
  const durationText =
    item.status !== 'running' && item.status !== 'pending' ? formatProcessDuration(item.durationMs) : '';
  const hasMultiple = items.length > 1;
  const copyAllPayload = isThinking
    ? resolvedThinkingOrText
    : formatToolCombinedCopyText({
        toolName: item.toolName,
        toolArgs: resolvedArgs,
        output: resolvedThinkingOrText,
      });

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-4xl"
      contentClassName={MODAL_CONTENT_CLASS}
      bodyClassName="p-0 flex flex-col bg-[var(--bg-surface)]"
      title={
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {isThinking ? (
            <Sparkles className={cn('w-4 h-4 text-amber-500 flex-shrink-0', item.status === 'running' && 'animate-pulse')} />
          ) : (
            <ToolStepIcon toolName={item.toolName} />
          )}
          <span className="truncate">{titleText}</span>
          {!isThinking && <StatusTag failed={item.failed} status={item.status} />}
          {isThinking && item.status === 'running' && (
            <StatusTag status="running" />
          )}
          {durationText && (
            <span className="text-xs font-normal text-[var(--text-muted)] tabular-nums">
              {durationText}
            </span>
          )}
        </div>
      }
      description={
        hasMultiple
          ? `第 ${activeIndex + 1} 步，共 ${items.length} 步`
          : isThinking
            ? '完整思考推理记录'
            : '工具调用参数与完整输出'
      }
      subheader={
        <div className="flex items-center justify-between gap-2 px-5 py-2 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,var(--bg-surface))] flex-wrap">
          <div className="flex items-center gap-1.5">
            {hasMultiple && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={activeIndex <= 0}
                  onClick={() => {
                    setError(null);
                    setActiveIndex((i) => Math.max(0, i - 1));
                  }}
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>上一步</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={activeIndex >= items.length - 1}
                  onClick={() => {
                    setError(null);
                    setActiveIndex((i) => Math.min(items.length - 1, i + 1));
                  }}
                >
                  <span>下一步</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </Button>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setWrapOutput((prev) => !prev)}
            >
              <WrapText className="w-3.5 h-3.5" />
              <span>{wrapOutput ? '自动换行：开' : '自动换行：关'}</span>
            </Button>
            {copyAllPayload && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => copyText(copyAllPayload, 'modal-all')}
              >
                {copiedKey === 'modal-all' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{copiedKey === 'modal-all' ? '已复制' : '复制全文'}</span>
              </Button>
            )}
          </div>
        </div>
      }
      footer={
        <div className="flex items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain detail-scrollbar divide-y divide-[var(--border-subtle)]">
        {!isThinking && hasToolArgsContent(resolvedArgs, item.toolArgsChars) && (
          <div className="bg-[color-mix(in_srgb,var(--bg-surface-2)_42%,var(--bg-surface))]">
            <ToolInputSection
              toolName={item.toolName}
              toolArgs={resolvedArgs}
              loadingArgs={loading && !resolvedArgs}
              spacious
              onCopyInput={(val) => copyText(val, 'modal-input')}
              copied={copiedKey === 'modal-input'}
            />
          </div>
        )}

        {!isThinking && item.nestedTools && item.nestedTools.length > 0 && (
          <div className="px-4 py-3 bg-[var(--bg-surface)]">
            <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5">子步骤记录</div>
            <NestedToolsList nestedTools={item.nestedTools} compact={false} />
          </div>
        )}

        {error ? (
          <div className="px-5 py-4 text-xs text-rose-700 dark:text-rose-300 bg-rose-500/8 flex items-center gap-2">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setRetryNonce((n) => n + 1);
              }}
              className="underline hover:opacity-80 cursor-pointer"
            >
              重试
            </button>
          </div>
        ) : (
          <div className="px-4 py-3 space-y-2">
            {!isThinking && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] select-none">
                <span>{item.failed ? '错误输出' : '输出结果'}</span>
                {resolvedThinkingOrText.trim() && (
                  <button
                    type="button"
                    onClick={() => copyText(resolvedThinkingOrText, 'modal-output')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    {copiedKey === 'modal-output' ? (
                      <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedKey === 'modal-output' ? '已复制' : '复制输出'}</span>
                  </button>
                )}
              </div>
            )}
            {resolvedThinkingOrText.trim() ? (
              <pre
                className={cn(
                  'm-0 font-mono text-[12.5px] leading-[1.65] select-text rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-3 detail-scrollbar overscroll-contain',
                  wrapOutput ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre overflow-x-auto',
                  item.failed && !isThinking ? 'text-rose-700 dark:text-rose-300' : 'text-[var(--text-primary)]',
                )}
              >
                {resolvedThinkingOrText}
              </pre>
            ) : loading ? (
              <div className="font-mono text-xs text-[var(--text-muted)] py-2">
                {isThinking ? '正在加载思考内容…' : '正在加载完整输出…'}
              </div>
            ) : (
              <div className="text-xs text-[var(--text-muted)] py-1">
                {isThinking ? '暂无可展示的思考内容' : '无输出结果'}
              </div>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
};
