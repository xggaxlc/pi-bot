import React, { useState } from 'react';
import { Terminal, FileText, Globe, Wrench, CheckCircle2, AlertCircle, ChevronDown, ChevronRight } from 'lucide-react';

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

  const getToolIcon = () => {
    switch (toolName) {
      case 'bash':
      case 'powershell':
        return <Terminal className="w-3.5 h-3.5 text-zinc-600" />;
      case 'read':
      case 'read_file':
      case 'write':
      case 'edit':
      case 'list_dir':
        return <FileText className="w-3.5 h-3.5 text-zinc-600" />;
      case 'web_search':
      case 'web_fetch':
        return <Globe className="w-3.5 h-3.5 text-zinc-600" />;
      default:
        return <Wrench className="w-3.5 h-3.5 text-zinc-600" />;
    }
  };

  const getToolLabel = () => {
    switch (toolName) {
      case 'bash':
        return '终端命令调用';
      case 'read':
      case 'read_file':
        return '文件读取';
      case 'write':
      case 'edit':
        return '文件写入/编辑';
      case 'list_dir':
        return '目录扫描';
      case 'web_search':
        return '联网检索';
      case 'assign_task':
      case 'delegate_task':
        return '任务委派调度';
      default:
        return toolName;
    }
  };

  return (
    <div className="my-1.5 w-full max-w-xl min-w-0 text-xs select-none">
      <div className="rounded-lg border border-zinc-200/90 bg-zinc-50/90 overflow-hidden shadow-2xs min-w-0">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-zinc-100/70 transition-colors text-left cursor-pointer"
        >
          <div className="flex items-center gap-2 text-zinc-700 min-w-0">
            {getToolIcon()}
            <span className="font-medium truncate">{getToolLabel()}</span>
            {status === 'success' ? (
              <span className="inline-flex items-center text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.2 rounded font-normal flex-shrink-0">
                完成
              </span>
            ) : status === 'running' ? (
              <span className="inline-flex items-center text-[10px] text-amber-600 bg-amber-50 px-1.5 py-0.2 rounded font-normal animate-pulse flex-shrink-0">
                执行中
              </span>
            ) : (
              <span className="inline-flex items-center text-[10px] text-red-600 bg-red-50 px-1.5 py-0.2 rounded font-normal flex-shrink-0">
                失败
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 text-[11px] text-zinc-400 flex-shrink-0">
            <span>{open ? '收起' : '详情'}</span>
            {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </div>
        </button>

        {open && (
          <div className="p-3 bg-zinc-900 text-zinc-300 font-mono text-[11px] leading-relaxed border-t border-zinc-200 max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
            {text}
          </div>
        )}
      </div>
    </div>
  );
};
