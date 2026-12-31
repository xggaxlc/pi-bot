import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileText, Globe, Maximize2, Paperclip, Terminal, Wrench } from 'lucide-react';
import {
  getToolLabel,
  type ProcessGroupItem,
  type ProcessNestedToolItem,
} from '../../lib/processGroup';
import {
  formatToolArgsCopyText,
  formatToolCombinedCopyText,
  formatToolInputView,
  hasToolArgsContent,
} from '../../lib/toolDisplay';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';
import { useToolLabelsVersion } from '../../plugins';
import { copyText as writeClipboard } from '../../lib/clipboard';

export function ToolStepIcon({ toolName }: { toolName?: string }) {
  switch (toolName) {
    case 'bash':
    case 'powershell':
    case 'remote_bash':
    case 'bg_job_start':
      return <Terminal className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    case 'read':
    case 'read_file':
    case 'write':
    case 'edit':
    case 'list_dir':
    case 'grep':
    case 'glob':
    case 'acp_delete':
    case 'acp_move':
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

export function StatusTag({
  failed,
  status,
  subtle = false,
}: {
  failed?: boolean;
  status?: ProcessGroupItem['status'];
  subtle?: boolean;
}) {
  const { t } = useI18n();
  if (status === 'running') {
    return (
      <span className="inline-flex items-center text-[10px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0 animate-pulse">
        {t('chat.toolPanel.running')}
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className="inline-flex items-center text-[10px] text-[var(--text-muted)] bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
        {t('chat.toolPanel.pending')}
      </span>
    );
  }
  if (failed) {
    return (
      <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
        {t('chat.toolPanel.failed')}
      </span>
    );
  }
  return (
    <span
      className={
        subtle
          ? 'inline-flex items-center text-[10px] text-[var(--text-muted)] bg-[color-mix(in_srgb,var(--bg-surface-2)_85%,transparent)] border border-[var(--border-subtle)] px-1.5 py-0.5 rounded-[var(--radius-xs)] font-normal leading-none flex-shrink-0'
          : 'inline-flex items-center text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0'
      }
    >
      {t('chat.toolPanel.done')}
    </span>
  );
}

function parseNestedArgsForLabel(raw?: string): Record<string, unknown> | undefined {
  if (!raw || raw[0] !== '{') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function NestedToolsList({
  nestedTools,
  compact = true,
}: {
  nestedTools?: readonly ProcessNestedToolItem[];
  compact?: boolean;
}) {
  useToolLabelsVersion();
  if (!nestedTools || nestedTools.length === 0) return null;
  return (
    <div
      className={cn(
        'border-l border-[var(--border-subtle)] space-y-1',
        compact ? 'mt-1 ml-2 pl-2.5' : 'mt-1 pl-3',
      )}
      data-nested-tools=""
    >
      {nestedTools.map((sub) => (
        <div key={sub.key} className="min-w-0 text-[11px] text-[var(--text-secondary)]">
          <div className="flex items-center gap-1.5 min-w-0">
            <ToolStepIcon toolName={sub.name} />
            <span className="font-medium text-[var(--text-primary)] truncate">
              {getToolLabel(sub.name, parseNestedArgsForLabel(sub.args))}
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
            <div
              className={cn(
                'mt-0.5 pl-5 font-mono text-[10.5px] text-[var(--text-muted)] select-text',
                compact ? 'truncate' : 'whitespace-pre-wrap [overflow-wrap:anywhere]',
              )}
            >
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

type CopyFeedbackState = 'copied' | 'failed' | null;

/** 浮层里「已复制 / 复制失败」短态的停留时长（毫秒）。失败停留稍久一点，让用户来得及看见。 */
const COPY_FEEDBACK_MS = { copied: 1600, failed: 1800 } as const;

/**
 * 复制按钮的短态反馈：`copiedKey` / `failedKey` 指出哪个 key 刚刚成功 / 失败，到时自清。
 *
 * 真正的写入交给 `lib/clipboard` 的 `copyText`：非安全上下文（局域网 http 地址）没有
 * `navigator.clipboard`，那里直接走 execCommand 兜底，所以点了不再「没反应」；
 * 失败时返回 `false` 而不是静默 —— 调用点据此显示「复制失败」，不再谎报「已复制」。
 */
export function useCopyFeedback() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const copyText = (value: string, key = 'default') => {
    if (!value) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    void writeClipboard(value).then((ok) => {
      setCopiedKey(ok ? key : null);
      setFailedKey(ok ? null : key);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedKey(null);
        setFailedKey(null);
      }, ok ? COPY_FEEDBACK_MS.copied : COPY_FEEDBACK_MS.failed);
    });
  };

  return { copiedKey, failedKey, copyText };
}

/** 按 key 取短态：三个状态互斥，省得每个调用点自己拼两份 key。 */
export function copyFeedbackState(
  copiedKey: string | null,
  failedKey: string | null,
  key: string,
): CopyFeedbackState {
  if (copiedKey === key) return 'copied';
  if (failedKey === key) return 'failed';
  return null;
}

export function ToolInputSection({
  toolName,
  toolArgs,
  loadingArgs = false,
  spacious = false,
  onCopyInput,
  copied = false,
  failed = false,
  incomplete = false,
}: {
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  loadingArgs?: boolean;
  spacious?: boolean;
  onCopyInput?: (text: string) => void;
  copied?: boolean;
  /** 刚刚复制失败：按钮改显「复制失败」，title 提示手动选中（`lib/clipboard` 回报的真实结果）。 */
  failed?: boolean;
  /**
   * 手里这份参数不完整（截断预览 / 只拿到长度）：**不提供复制**。
   * 复制出去的若是截断值，用户会以为那是真参数（#567 P2）。
   */
  incomplete?: boolean;
}) {
  const { t } = useI18n();
  const inputView = formatToolInputView(toolName, toolArgs);
  if (!inputView) {
    if (!loadingArgs) return null;
    return (
      <div className="px-3 py-2 text-[11px] font-mono text-[var(--text-muted)]">
        {t('chat.toolPanel.loadingArgs')}
      </div>
    );
  }

  const copyPayload = incomplete ? '' : formatToolArgsCopyText(toolName, toolArgs);

  if (inputView.kind === 'shell') {
    return (
      <div className={cn('space-y-1.5', spacious ? 'px-4 py-3' : 'px-3 py-2')}>
        <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] select-none">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <span className="font-medium text-[var(--text-secondary)]">{t('chat.toolPanel.execCmd')}</span>
            {inputView.machine && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]">
                @{inputView.machine}
              </span>
            )}
            {inputView.workdir && (
              <span className="font-mono text-[10px] truncate max-w-[18rem]" title={inputView.workdir}>
                {inputView.workdir}
              </span>
            )}
            {inputView.timeoutSec !== undefined && (
              <span className="text-[10px] tabular-nums">{t('chat.toolPanel.timedOut')} {inputView.timeoutSec}s</span>
            )}
          </div>
          {onCopyInput && copyPayload && (
            <button
              type="button"
              onClick={() => onCopyInput(copyPayload)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title={failed ? t('common.copyFailedHint') : undefined}
            >
              {copied ? <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> : failed ? null : <Copy className="w-3 h-3" />}
              <span>{copied ? t('chat.copy.copied') : failed ? t('common.copyFailed') : t('chat.toolPanel.copyCmd')}</span>
            </button>
          )}
        </div>
        <div
          className={cn(
            'flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[var(--text-primary)] select-text detail-scrollbar overscroll-contain',
            spacious ? 'text-[12.5px] leading-[1.6] max-h-[34dvh] overflow-auto' : 'text-[11.5px] leading-[1.55] max-h-36 overflow-auto',
          )}
        >
          <span aria-hidden="true" className="text-[var(--accent-brand)] font-semibold select-none shrink-0">
            $
          </span>
          <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-inherit">
            {inputView.command}
          </pre>
        </div>
        {inputView.extras.length > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-[var(--text-muted)] font-mono">
            {inputView.extras.map((extra) => (
              <span key={extra.key} className="truncate max-w-full">
                {extra.key}={extra.value}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (inputView.kind === 'code') {
    return (
      <div className={cn('space-y-1.5', spacious ? 'px-4 py-3' : 'px-3 py-2')}>
        <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] select-none">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="font-medium text-[var(--text-secondary)]">
              {inputView.path ? t('chat.toolPanel.writeFile') : t('chat.toolPanel.execCode')}
            </span>
            {inputView.path && (
              <span className="font-mono text-[var(--text-primary)] truncate" title={inputView.path}>
                {inputView.path}
              </span>
            )}
            {inputView.language && !inputView.path && (
              <span className="px-1.5 py-0.5 rounded-[var(--radius-xs)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono">
                {inputView.language}
              </span>
            )}
          </div>
          {onCopyInput && copyPayload && (
            <button
              type="button"
              onClick={() => onCopyInput(copyPayload)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
              title={failed ? t('common.copyFailedHint') : undefined}
            >
              {copied ? <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> : failed ? null : <Copy className="w-3 h-3" />}
              <span>{copied ? t('chat.copy.copied') : failed ? t('common.copyFailed') : t('chat.toolPanel.copyArgs')}</span>
            </button>
          )}
        </div>
        <pre
          className={cn(
            'm-0 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-[var(--text-primary)] whitespace-pre-wrap [overflow-wrap:anywhere] select-text detail-scrollbar overscroll-contain',
            spacious ? 'text-[12px] leading-[1.6] max-h-[34dvh] overflow-auto' : 'text-[11px] leading-[1.55] max-h-36 overflow-auto',
          )}
        >
          {inputView.code}
        </pre>
      </div>
    );
  }

  return (
    <div className={cn('space-y-1.5', spacious ? 'px-4 py-3' : 'px-3 py-2')}>
      <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)] select-none">
        <span className="font-medium text-[var(--text-secondary)]">{t('chat.toolPanel.callArgs')}</span>
        {onCopyInput && copyPayload && (
          <button
            type="button"
            onClick={() => onCopyInput(copyPayload)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            title={failed ? t('common.copyFailedHint') : undefined}
          >
            {copied ? <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> : failed ? null : <Copy className="w-3 h-3" />}
            <span>{copied ? t('chat.copy.copied') : failed ? t('common.copyFailed') : t('chat.toolPanel.copyArgs')}</span>
          </button>
        )}
      </div>
      <div
        data-tool-args-list=""
        className={cn(
          'rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)] select-text detail-scrollbar overscroll-contain',
          spacious ? 'max-h-[34dvh] overflow-auto' : 'max-h-36 overflow-auto',
        )}
      >
        {inputView.entries.map((param) => (
          <div
            key={param.key}
            className={cn(
              'px-2.5 py-1.5 font-mono',
              spacious ? 'text-[12px]' : 'text-[11px]',
              param.multiline ? 'space-y-1' : 'flex items-baseline gap-2',
            )}
          >
            <span className="text-[var(--text-muted)] shrink-0">{param.key}</span>
            <span className="min-w-0 flex-1 text-[var(--text-primary)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              {param.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export interface ToolInvocationPanelProps {
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolArgsChars?: number;
  /** 入参不完整（截断预览 / 只有长度）：不提供复制，并显示 `argsNotice`。 */
  argsIncomplete?: boolean;
  /** 参数状态说明（截断提示 / 「参数暂不可用，可重试」）。 */
  argsNotice?: string | null;
  output: string;
  loading?: boolean;
  error?: string | null;
  retrySlot?: React.ReactNode;
  failed?: boolean;
  status?: ProcessGroupItem['status'];
  nestedTools?: readonly ProcessNestedToolItem[];
  onEnlarge?: () => void;
  embedded?: boolean;
  showNestedTools?: boolean;
}

/**
 * 统一的工具调用详情面板：承接输入参数（命令/路径/JSON）与输出结果，自适应主题色板，
 * 并内置复制与放大入口，消弭浅色模式下黑底裸块与换行断字问题。
 */
export const ToolInvocationPanel: React.FC<ToolInvocationPanelProps> = ({
  toolName,
  toolArgs,
  toolArgsChars,
  argsIncomplete = false,
  argsNotice = null,
  output,
  loading = false,
  error = null,
  retrySlot,
  failed = false,
  status,
  nestedTools,
  onEnlarge,
  embedded = false,
  showNestedTools = false,
}) => {
  const { t } = useI18n();
  const { copiedKey, failedKey, copyText } = useCopyFeedback();
  const copyAllState = copyFeedbackState(copiedKey, failedKey, 'all');
  const copyInputState = copyFeedbackState(copiedKey, failedKey, 'input');
  const copyOutputState = copyFeedbackState(copiedKey, failedKey, 'output');
  // 入参不完整时也要渲染参数区（否则截断/延迟状态只剩一片空白，用户看不出还有内容）。
  const hasInput = hasToolArgsContent(toolArgs, toolArgsChars) || argsIncomplete;
  const hasOutputText = Boolean(output.trim());
  const combinedCopyText = formatToolCombinedCopyText({
    toolName,
    // 截断值不进「复制」内容：复制出去的必须是真参数（或干脆只有输出）。
    toolArgs: argsIncomplete ? undefined : toolArgs,
    output: hasOutputText ? output : undefined,
  });

  return (
    <div
      data-tool-panel=""
      className={cn(
        'min-w-0 overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)]',
        embedded
          ? 'border-t border-[var(--border-subtle)]'
          : 'rounded-[var(--radius-md)] border border-[var(--border-subtle)] shadow-xs',
      )}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_72%,var(--bg-surface))] select-none">
        <div className="flex items-center gap-1.5 min-w-0 text-[11px] text-[var(--text-secondary)]">
          <ToolStepIcon toolName={toolName} />
          <span className="font-medium truncate">
            {hasInput && hasOutputText ? t('chat.toolPanel.inputAndOutput') : hasInput ? t('chat.toolPanel.callInput') : t('chat.stepDialog.output')}
          </span>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          {combinedCopyText && (
            <button
              type="button"
              onClick={() => copyText(combinedCopyText, 'all')}
              title={copyAllState === 'failed' ? t('common.copyFailedHint') : undefined}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              {copyAllState === 'copied' ? (
                <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
              ) : copyAllState === 'failed' ? null : (
                <Copy className="w-3 h-3" />
              )}
              <span>
                {copyAllState === 'copied'
                  ? t('chat.copy.copied')
                  : copyAllState === 'failed'
                    ? t('common.copyFailed')
                    : t('chat.md.copy')}
              </span>
            </button>
          )}
          {onEnlarge && (
            <button
              type="button"
              onClick={onEnlarge}
              aria-label={t('chat.md.enlargeAria')}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>{t('chat.md.enlarge')}</span>
            </button>
          )}
        </div>
      </div>

      {hasInput && (
        <div
          className={cn(
            'bg-[color-mix(in_srgb,var(--bg-surface-2)_42%,var(--bg-surface))]',
            (hasOutputText || loading || Boolean(error) || (showNestedTools && Boolean(nestedTools?.length))) &&
              'border-b border-[var(--border-subtle)]',
          )}
        >
          <ToolInputSection
            toolName={toolName}
            toolArgs={toolArgs}
            loadingArgs={loading && (!toolArgs || Object.keys(toolArgs).length === 0)}
            onCopyInput={(val) => copyText(val, 'input')}
            copied={copyInputState === 'copied'}
            failed={copyInputState === 'failed'}
            incomplete={argsIncomplete}
          />
          {argsNotice && (
            <div className="flex items-center gap-2 px-3 pb-2 text-[11px] text-[var(--text-muted)]">
              <span>{argsNotice}</span>
              {retrySlot}
            </div>
          )}
        </div>
      )}

      {showNestedTools && nestedTools && nestedTools.length > 0 && (
        <div
          className={cn(
            'px-3 py-2 bg-[var(--bg-surface)]',
            (hasOutputText || loading || Boolean(error)) && 'border-b border-[var(--border-subtle)]',
          )}
        >
          <NestedToolsList nestedTools={nestedTools} compact={false} />
        </div>
      )}

      {error ? (
        <div className="px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 bg-rose-500/8 flex items-center gap-2">
          <span>{error}</span>
          {retrySlot}
        </div>
      ) : hasOutputText ? (
        <div>
          {hasInput && (
            <div className="flex items-center justify-between gap-2 px-3 pt-2 pb-1 text-[10.5px] text-[var(--text-muted)] select-none">
              <span>{failed ? t('chat.stepDialog.errorOutput') : t('chat.stepDialog.output')}</span>
              <button
                type="button"
                onClick={() => copyText(output, 'output')}
                title={copyOutputState === 'failed' ? t('common.copyFailedHint') : undefined}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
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
            </div>
          )}
          <pre
            className={cn(
              'm-0 px-3 font-mono text-[11.5px] leading-[1.6] max-h-56 overflow-auto detail-scrollbar overscroll-contain whitespace-pre-wrap [overflow-wrap:anywhere] select-text',
              hasInput ? 'pb-2.5 pt-0.5' : 'py-2.5',
              failed ? 'text-rose-700 dark:text-rose-300 bg-rose-500/5' : 'text-[var(--text-primary)]',
            )}
          >
            {output}
          </pre>
        </div>
      ) : loading ? (
        <div className="px-3 py-2.5 font-mono text-[11px] text-[var(--text-muted)]">
          {t('chat.toolPanel.loadingDetail')}
        </div>
      ) : hasInput && status !== 'running' && status !== 'pending' && !nestedTools?.length ? (
        <div className="px-3 py-1.5 text-[11px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {t('chat.stepDialog.emptyOutput')}
        </div>
      ) : !hasInput && nestedTools?.length ? (
        <div className="px-3 py-2 text-[11px] text-[var(--text-muted)]">
          {t('chat.toolPanel.substepsDone')}
        </div>
      ) : null}
    </div>
  );
};
