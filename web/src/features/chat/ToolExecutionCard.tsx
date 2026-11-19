import React, { useState } from 'react';
import { Terminal, FileText, Globe, Paperclip, Wrench, ChevronDown, ChevronRight } from 'lucide-react';
import { getToolLabel } from '../../lib/processGroup';

interface ToolExecutionCardProps {
  toolName?: string;
  text: string;
  status?: 'running' | 'success' | 'error';
}

export const ToolExecutionCard: React.FC<ToolExecutionCardProps> = ({
  toolName = 'tool',
  text,
  status = 'success',
}) => {
  const [open, setOpen] = useState(false);
  // 只在**真有输出内容**时才给「详情」入口，与 `ProcessStepGroup` 的 `ToolDetailRow` 同一原则：
  // 没有输出的工具条目（被中断 / 超时的调用）以前也能点开，展开后只剩一个带 padding 的空黑块。
  const hasDetail = text.trim().length > 0;
  const expanded = open && hasDetail;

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
      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/75 overflow-hidden shadow-xs min-w-0">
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
          <div className="p-3 bg-[#191816] text-stone-300 font-mono text-[11px] leading-relaxed border-t border-[var(--border-subtle)] max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
            {text}
          </div>
        )}
      </div>
    </div>
  );
};
