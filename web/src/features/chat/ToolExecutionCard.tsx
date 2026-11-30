import React, { useEffect, useState } from 'react';
import { Terminal, FileText, Globe, Paperclip, Wrench, ChevronDown, ChevronRight } from 'lucide-react';
import { getToolLabel } from '../../lib/processGroup';
import { api } from '../../lib/api';
import { entryContentPath } from '../../lib/entryThinking';
import { patchEntryText } from '../../app/appStore';

interface ToolExecutionCardProps {
  toolName?: string;
  text: string;
  textChars?: number;
  entryId?: string;
  conversationId?: string;
  status?: 'running' | 'success' | 'error';
}

export const ToolExecutionCard: React.FC<ToolExecutionCardProps> = ({
  toolName = 'tool',
  text,
  textChars,
  entryId,
  conversationId,
  status = 'success',
}) => {
  const [open, setOpen] = useState(false);
  const [fetchedText, setFetchedText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setFetchedText(null);
    setError(null);
    setLoading(false);
    setRetryNonce(0);
  }, [conversationId, entryId]);

  const hasDeferred = typeof textChars === 'number' && Number.isFinite(textChars) && textChars > 0;
  const hasInline = text.trim().length > 0;
  // 只在**真有输出内容**时才给「详情」入口，与 `ProcessStepGroup` 的 `ToolDetailRow` 同一原则：
  // 没有输出的工具条目（被中断 / 超时的调用）以前也能点开，展开后只剩一个带 padding 的空黑块。
  const hasDetail = hasInline || hasDeferred;
  const expanded = open && hasDetail;
  const resolvedText = hasInline ? text : (fetchedText ?? '');

  useEffect(() => {
    if (!expanded) return;
    if (hasInline || fetchedText !== null || !hasDeferred) return;
    if (!conversationId || !entryId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api<{ text?: string }>(entryContentPath(conversationId, entryId))
      .then((result) => {
        if (cancelled) return;
        const nextText = result?.text ?? '';
        setFetchedText(nextText);
        patchEntryText(entryId, nextText, conversationId);
      })
      .catch(() => {
        if (!cancelled) setError('工具详情加载失败，请稍后重试');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, hasInline, fetchedText, hasDeferred, conversationId, entryId, retryNonce]);

  const getToolIcon = () => {
    switch (toolName) {
      case 'bash':
      case 'powershell':
        return <Terminal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />;
      case 'read':
      case 'read_file':
      case 'write':
      case 'edit':
      case 'list_dir':
      case 'grep':
      case 'glob':
        return <FileText className="w-3.5 h-3.5 text-[var(--text-secondary)]" />;
      case 'web_search':
      case 'web_fetch':
        return <Globe className="w-3.5 h-3.5 text-[var(--text-secondary)]" />;
      case 'send_file':
        return <Paperclip className="w-3.5 h-3.5 text-[var(--text-secondary)]" />;
      default:
        return <Wrench className="w-3.5 h-3.5 text-[var(--text-secondary)]" />;
    }
  };

  const toolLabel = getToolLabel(toolName);

  const header = (
    <div className="flex items-center gap-2 text-[var(--text-primary)] min-w-0">
      {getToolIcon()}
      <span className="font-medium truncate">{toolLabel}</span>
      {status === 'success' ? (
        <span className="inline-flex items-center text-[10px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
          完成
        </span>
      ) : status === 'running' ? (
        <span className="inline-flex items-center text-[10px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none animate-pulse flex-shrink-0">
          执行中
        </span>
      ) : (
        <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
          失败
        </span>
      )}
    </div>
  );

  return (
    <div className="my-1.5 w-full max-w-xl min-w-0 text-xs select-none">
      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_75%,transparent)] overflow-hidden shadow-xs min-w-0">
        {hasDetail ? (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
          >
            {header}

            <div className="flex items-center gap-1 text-[11px] text-[var(--text-muted)] flex-shrink-0">
              <span>{open ? '收起' : '详情'}</span>
              {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </div>
          </button>
        ) : (
          // 没有输出：静态行，不给「详情」，也不留下可展开的空容器。
          <div className="w-full flex items-center px-3 py-1.5 text-left">{header}</div>
        )}

        {expanded && (
          <div className="p-3 bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] font-mono text-[11px] leading-relaxed border-t border-[var(--border-code,rgba(255,255,255,0.1))] max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
            {error ? (
              <span className="inline-flex items-center gap-2 text-rose-300">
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
              </span>
            ) : (
              resolvedText || (loading ? '正在加载详情…' : '')
            )}
          </div>
        )}
      </div>
    </div>
  );
};
