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
import { formatProcessDuration, getToolLabel, type ProcessGroupItem } from '../../lib/processGroup';
import {
  formatToolCombinedCopyText,
  hasToolArgsContent,
  toolArgsIncompleteNotice,
} from '../../lib/toolDisplay';
import { store } from '../../store/state';
import { useProcessDetailFetch } from './useProcessDetailFetch';
import { cn } from '../../lib/utils';
import {
  NestedToolsList,
  StatusTag,
  ToolInputSection,
  ToolStepIcon,
  copyFeedbackState,
  useCopyFeedback,
} from './ToolInvocationPanel';
import { useI18n } from '../../lib/i18n';
import { useToolLabelsVersion } from '../../plugins';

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
  const { t } = useI18n();
  useToolLabelsVersion();
  const safeInitial = items.length > 0 ? Math.min(Math.max(0, initialIndex), items.length - 1) : 0;
  const [activeIndex, setActiveIndex] = useState(safeInitial);
  const [wrapOutput, setWrapOutput] = useState(true);
  const { copiedKey, failedKey, copyText } = useCopyFeedback();
  const copyAllState = copyFeedbackState(copiedKey, failedKey, 'modal-all');
  const copyInputState = copyFeedbackState(copiedKey, failedKey, 'modal-input');
  const copyOutputState = copyFeedbackState(copiedKey, failedKey, 'modal-output');

  useEffect(() => {
    if (open) {
      setActiveIndex(safeInitial);
    }
  }, [open, safeInitial]);

  const item = items[activeIndex];
  const cid = item ? item.conversationId || store.get().threads.conversationId : '';
  // 延迟正文 / 延迟入参的补拉都在这个 hook 里：同一条步骤只请求一次，失败或 miss 都不自动重发（#567 P1）。
  const {
    text: resolvedThinkingOrText,
    args: resolvedArgs,
    argsIncomplete,
    argsUnavailable,
    loading,
    error,
    retry,
  } = useProcessDetailFetch({
    open,
    items,
    item,
    conversationId: cid,
  });

  if (!item) return null;

  const isThinking = item.kind === 'thinking';
  const titleText = isThinking ? t('chat.stepDialog.thinking') : getToolLabel(item.toolName, resolvedArgs ?? item.toolArgs ?? item.toolArgsPreview);
  const durationText =
    item.status !== 'running' && item.status !== 'pending' ? formatProcessDuration(item.durationMs) : '';
  const hasMultiple = items.length > 1;
  const argsNotice = isThinking
    ? null
    : toolArgsIncompleteNotice({
        toolArgsChars: item.toolArgsChars,
        toolArgsTruncated: item.toolArgsTruncated,
        unavailable: argsUnavailable,
      });
  // 参数不完整时「复制全文」只复制输出：把截断预览复制出去等于给了用户假参数（#567 P2）。
  const copyAllPayload = isThinking
    ? resolvedThinkingOrText
    : formatToolCombinedCopyText({
        toolName: item.toolName,
        toolArgs: argsIncomplete ? undefined : resolvedArgs,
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
          ? t('chat.stepDialog.stepOfTotal', { index: activeIndex + 1, total: items.length })
          : isThinking
            ? t('chat.stepDialog.thinkingSub')
            : t('chat.stepDialog.toolSub')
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
                  onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>{t('chat.stepDialog.prev')}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={activeIndex >= items.length - 1}
                  onClick={() => setActiveIndex((i) => Math.min(items.length - 1, i + 1))}
                >
                  <span>{t('chat.stepDialog.next')}</span>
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
              <span>{wrapOutput ? t('chat.stepDialog.wrapOn') : t('chat.stepDialog.wrapOff')}</span>
            </Button>
            {copyAllPayload && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => copyText(copyAllPayload, 'modal-all')}
                title={copyAllState === 'failed' ? t('common.copyFailedHint') : undefined}
              >
                {copyAllState === 'copied' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : copyAllState === 'failed' ? null : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>
                  {copyAllState === 'copied'
                    ? t('chat.copy.copied')
                    : copyAllState === 'failed'
                      ? t('common.copyFailed')
                      : t('chat.copy.copyAll')}
                </span>
              </Button>
            )}
          </div>
        </div>
      }
      footer={
        <div className="flex items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('chat.preview.close')}
          </Button>
        </div>
      }
    >
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain detail-scrollbar divide-y divide-[var(--border-subtle)]">
        {!isThinking && (hasToolArgsContent(resolvedArgs, item.toolArgsChars) || argsIncomplete) && (
          <div className="bg-[color-mix(in_srgb,var(--bg-surface-2)_42%,var(--bg-surface))]">
            <ToolInputSection
              toolName={item.toolName}
              toolArgs={resolvedArgs}
              loadingArgs={loading && !resolvedArgs}
              spacious
              incomplete={argsIncomplete}
              onCopyInput={(val) => copyText(val, 'modal-input')}
              copied={copyInputState === 'copied'}
              failed={copyInputState === 'failed'}
            />
            {argsNotice && (
              <div className="flex items-center gap-2 px-4 pb-2.5 text-[11px] text-[var(--text-muted)]">
                <span>{argsNotice}</span>
                <button type="button" onClick={retry} className="underline hover:opacity-80 cursor-pointer">
                  {t('chat.md.retry')}
                </button>
              </div>
            )}
          </div>
        )}

        {!isThinking && item.nestedTools && item.nestedTools.length > 0 && (
          <div className="px-4 py-3 bg-[var(--bg-surface)]">
            <div className="text-[11px] font-medium text-[var(--text-secondary)] mb-1.5">{t('chat.stepDialog.substepsHeader')}</div>
            <NestedToolsList nestedTools={item.nestedTools} compact={false} />
          </div>
        )}

        {error ? (
          <div className="px-5 py-4 text-xs text-rose-700 dark:text-rose-300 bg-rose-500/8 flex items-center gap-2">
            <span>{error}</span>
            <button
              type="button"
              onClick={retry}
              className="underline hover:opacity-80 cursor-pointer"
            >
              {t('chat.md.retry')}
            </button>
          </div>
        ) : (
          <div className="px-4 py-3 space-y-2">
            {!isThinking && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] select-none">
                <span>{item.failed ? t('chat.stepDialog.errorOutput') : t('chat.stepDialog.output')}</span>
                {resolvedThinkingOrText.trim() && (
                  <button
                    type="button"
                    onClick={() => copyText(resolvedThinkingOrText, 'modal-output')}
                    title={copyOutputState === 'failed' ? t('common.copyFailedHint') : undefined}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                  >
                    {copyOutputState === 'copied' ? (
                      <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                    ) : copyOutputState === 'failed' ? null : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>
                      {copyOutputState === 'copied'
                        ? t('chat.copy.copied')
                        : copyOutputState === 'failed'
                          ? t('common.copyFailed')
                          : t('chat.stepDialog.copyOutput')}
                    </span>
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
                {isThinking ? t('chat.stepDialog.loadingThinking') : t('chat.stepDialog.loadingOutput')}
              </div>
            ) : (
              <div className="text-xs text-[var(--text-muted)] py-1">
                {isThinking ? t('chat.stepDialog.emptyThinking') : t('chat.stepDialog.emptyOutput')}
              </div>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
};
