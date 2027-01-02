import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
import { getToolLabel } from '../../lib/processGroup';
import {
  getToolInputSummary,
  hasToolArgsContent,
  toolArgsIncompleteNotice,
  toolArgsNeedFetch,
} from '../../lib/toolDisplay';
import { api } from '../../lib/api';
import { entryContentPath } from '../../lib/entryThinking';
import { DIALOG_HOST_EXIT_MS, usePresence } from '../../lib/usePresence';
import { patchEntryText } from '../../app/appStore';
import { StatusTag, ToolInvocationPanel, ToolStepIcon } from './ToolInvocationPanel';
import { ProcessStepDetailDialog } from './ProcessStepDetailDialog';
import { CollapsibleContent } from './ProcessStepGroup';
import { useI18n } from '../../lib/i18n';
import { useToolLabelsVersion } from '../../plugins';

interface ToolExecutionCardProps {
  toolName?: string;
  text: string;
  textChars?: number;
  toolArgs?: Record<string, unknown>;
  toolArgsPreview?: Record<string, unknown>;
  toolArgsChars?: number;
  /** `toolArgs` 只是截断预览：不得当完整值展示/复制，需按需补拉（#567 P2）。 */
  toolArgsTruncated?: boolean;
  durationMs?: number;
  entryId?: string;
  conversationId?: string;
  status?: 'running' | 'success' | 'error';
}

export const ToolExecutionCard: React.FC<ToolExecutionCardProps> = ({
  toolName = 'tool',
  text,
  textChars,
  toolArgs,
  toolArgsPreview,
  toolArgsChars,
  toolArgsTruncated,
  durationMs,
  entryId,
  conversationId,
  status = 'success',
}) => {
  const { t } = useI18n();
  useToolLabelsVersion();
  const [open, setOpen] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const zoomPresence = usePresence(zoomOpen, DIALOG_HOST_EXIT_MS);
  const [fetchedText, setFetchedText] = useState<string | null>(null);
  const [fetchedArgs, setFetchedArgs] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // 补拉过但响应里没有入参：显示「参数暂不可用 + 重试」，不再静默留空壳（#567 P2）。
  const [argsMissed, setArgsMissed] = useState(false);
  // 同一条 entry 只自动请求一次；只有「重试」解锁（避免 miss 后自激重发）。
  const attemptedRef = useRef(false);

  useEffect(() => {
    attemptedRef.current = false;
    setFetchedText(null);
    setFetchedArgs(null);
    setError(null);
    setLoading(false);
    setArgsMissed(false);
    setRetryNonce(0);
  }, [conversationId, entryId]);

  const hasDeferredText = typeof textChars === 'number' && Number.isFinite(textChars) && textChars > 0;
  const hasDeferredArgs = toolArgsNeedFetch(toolArgs, toolArgsChars, toolArgsTruncated);
  const hasInline = text.trim().length > 0;
  // 截断预览有值但不是完整参数：不能当完整值展示/复制，仍要补拉。
  const hasInlineArgs = Boolean(toolArgs && toolArgsTruncated !== true && Object.keys(toolArgs).length > 0);
  const hasDetail =
    hasInline || hasDeferredText || hasToolArgsContent(toolArgs, toolArgsChars) || Boolean(toolArgsTruncated);
  const expanded = open && hasDetail;
  const resolvedText = hasInline ? text : (fetchedText ?? '');
  const resolvedArgs = hasInlineArgs ? toolArgs : (fetchedArgs ?? (toolArgsTruncated ? toolArgs : undefined));
  const needTextFetch = hasDeferredText && !hasInline && fetchedText === null;
  const needArgsFetch = hasDeferredArgs && !hasInlineArgs && fetchedArgs === null;
  const argsIncomplete = hasDeferredArgs && !hasInlineArgs && !fetchedArgs;
  const argsUnavailable = argsIncomplete && argsMissed;
  const argsNotice = toolArgsIncompleteNotice({
    toolArgsChars,
    toolArgsTruncated,
    unavailable: argsUnavailable,
  });

  useEffect(() => {
    if (!expanded) return;
    if (!needTextFetch && !needArgsFetch) return;
    if (!conversationId || !entryId) return;
    if (attemptedRef.current) return;
    attemptedRef.current = true;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api<{ text?: string; toolArgs?: Record<string, unknown> }>(entryContentPath(conversationId, entryId))
      .then((result) => {
        if (cancelled) return;
        const nextText = result?.text ?? '';
        const nextArgs =
          result?.toolArgs && typeof result.toolArgs === 'object' && !Array.isArray(result.toolArgs)
            ? result.toolArgs
            : undefined;
        setFetchedText(nextText);
        if (nextArgs) setFetchedArgs(nextArgs);
        else if (needArgsFetch) setArgsMissed(true);
        patchEntryText(entryId, nextText, conversationId, nextArgs);
      })
      .catch(() => {
        if (!cancelled) setError(t('chat.toolCard.detailFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, needTextFetch, needArgsFetch, conversationId, entryId, retryNonce]);

  const labelArgs = resolvedArgs ?? toolArgsPreview;
  const toolLabel = getToolLabel(toolName, labelArgs);
  const inputSummary = getToolInputSummary(toolName, labelArgs);
  const mappedStatus = status === 'running' ? 'running' : 'done';
  const isFailed = status === 'error';

  const header = (
    <div className="flex items-center gap-2 text-[var(--text-primary)] min-w-0 flex-1">
      <ToolStepIcon toolName={toolName} />
      <span className="font-medium shrink-0">{toolLabel}</span>
      <StatusTag failed={isFailed} status={mappedStatus} />
      {inputSummary && (
        <span className="font-mono text-[11px] text-[var(--text-muted)] truncate min-w-0">
          {inputSummary}
        </span>
      )}
    </div>
  );

  return (
    <div data-tool-card="" className="my-1.5 w-full max-w-2xl min-w-0 text-xs select-none">
      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_75%,transparent)] overflow-hidden shadow-xs min-w-0">
        {hasDetail ? (
          <div className="flex items-center min-w-0">
            <button
              type="button"
              onClick={() => setOpen(!open)}
              className="flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
            >
              {header}
              <div className="flex items-center gap-1 text-[11px] text-[var(--text-muted)] flex-shrink-0">
                <span>{open ? t('chat.toolCard.collapse') : t('chat.toolCard.details')}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform duration-150 ${open ? 'rotate-0' : '-rotate-90'}`}
                />
              </div>
            </button>
            <button
              type="button"
              onClick={() => setZoomOpen(true)}
              title={t('chat.md.enlargeAria')}
              aria-label={t('chat.md.enlargeAria')}
              className="inline-flex h-7 w-7 items-center justify-center mr-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer flex-shrink-0"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          // 没有输入或输出：静态行，不给「详情」，也不留下可展开的空容器。
          <div className="w-full flex items-center px-3 py-1.5 text-left">{header}</div>
        )}

        {hasDetail && (
          <CollapsibleContent open={open}>
            <ToolInvocationPanel
              embedded
              toolName={toolName}
              toolArgs={resolvedArgs}
              toolArgsChars={toolArgsChars}
              argsIncomplete={argsIncomplete}
              argsNotice={argsNotice}
              output={resolvedText}
              loading={loading}
              error={error}
              retrySlot={
                <button
                  type="button"
                  onClick={() => {
                    attemptedRef.current = false;
                    setArgsMissed(false);
                    setError(null);
                    setRetryNonce((n) => n + 1);
                  }}
                  className="underline hover:opacity-80 cursor-pointer"
                >
                  {t('chat.md.retry')}
                </button>
              }
              failed={isFailed}
              status={mappedStatus}
              onEnlarge={() => setZoomOpen(true)}
            />
          </CollapsibleContent>
        )}
      </div>

      {zoomPresence.present && (
        <ProcessStepDetailDialog
          open={zoomPresence.visible}
          onOpenChange={setZoomOpen}
          items={[
            {
              key: entryId || `card-${toolName}`,
              kind: 'tool',
              toolName,
              text: resolvedText,
              entryId,
              conversationId,
              textChars,
              toolArgs: resolvedArgs,
              ...(toolArgsPreview ? { toolArgsPreview } : {}),
              toolArgsChars,
              toolArgsTruncated: argsIncomplete ? toolArgsTruncated : undefined,
              failed: isFailed,
              status: mappedStatus,
              durationMs,
            },
          ]}
        />
      )}
    </div>
  );
};
