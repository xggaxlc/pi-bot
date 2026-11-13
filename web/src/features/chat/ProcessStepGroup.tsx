import React, { useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import { getToolLabel, type ProcessGroupItem, type ProcessGroupView } from '../../lib/processGroup';

function ToolStepIcon({ toolName }: { toolName?: string }) {
  switch (toolName) {
    case 'bash':
    case 'powershell':
      return <Terminal className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />;
    case 'read':
    case 'read_file':
    case 'write':
    case 'edit':
    case 'list_dir':
      return <FileText className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />;
    case 'web_search':
    case 'web_fetch':
      return <Globe className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />;
    default:
      return <Wrench className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />;
  }
}

function StatusTag({ failed }: { failed?: boolean }) {
  if (failed) {
    return (
      <span className="inline-flex items-center text-[10px] text-red-600 bg-red-50 px-1.5 py-0.2 rounded font-normal flex-shrink-0">
        失败
      </span>
    );
  }
  return (
    <span className="inline-flex items-center text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.2 rounded font-normal flex-shrink-0">
      完成
    </span>
  );
}

function ToolDetailRow({ item }: { item: ProcessGroupItem }) {
  const [detailOpen, setDetailOpen] = useState(false);

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setDetailOpen((prev) => !prev)}
        className="w-full flex items-center justify-between gap-2 py-1 px-2 -ml-2 rounded-md hover:bg-zinc-100/80 transition-colors text-left cursor-pointer"
      >
        <div className="flex items-center gap-1.5 min-w-0 text-xs text-zinc-600">
          <ToolStepIcon toolName={item.toolName} />
          <span className="font-medium truncate">{getToolLabel(item.toolName)}</span>
          <StatusTag failed={item.failed} />
        </div>
        <span className="inline-flex items-center gap-0.5 text-[11px] text-zinc-400 flex-shrink-0">
          <span>{detailOpen ? '收起' : '详情'}</span>
          {detailOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        </span>
      </button>

      {detailOpen && (
        <div className="mt-1 p-2.5 rounded-lg bg-zinc-900 text-zinc-300 font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
          {item.text}
        </div>
      )}
    </div>
  );
}

function formatGroupSummary(group: ProcessGroupView): string {
  const { thinkingCount, toolCount } = group;
  if (thinkingCount > 0 && toolCount > 0) {
    return `已完成思考与 ${toolCount} 次操作`;
  }
  if (toolCount > 0) {
    return `已执行 ${toolCount} 次操作`;
  }
  return `${thinkingCount} 段思考过程`;
}

export interface ProcessStepGroupProps {
  group: ProcessGroupView;
}

/**
 * 时间线上的「中间过程折叠组」：把连续的 thinking-only 回合与工具调用收拢为一行轻量摘要，
 * 避免每个中间步骤单独占一个头像气泡或厚重卡片。
 */
export const ProcessStepGroup: React.FC<ProcessStepGroupProps> = ({ group }) => {
  const [open, setOpen] = useState(false);

  const singleItem = group.items.length === 1 ? group.items[0] : null;
  const isSingleTool = singleItem?.kind === 'tool';
  const isSingleThinking = singleItem?.kind === 'thinking';

  const renderLeadIcon = () => {
    if (group.failedCount > 0) {
      return <AlertCircle className="w-3.5 h-3.5 text-red-500 flex-shrink-0" />;
    }
    if (isSingleTool) {
      return <ToolStepIcon toolName={singleItem.toolName} />;
    }
    if (group.toolCount > 0) {
      return <Wrench className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />;
    }
    return <Sparkles className="w-3.5 h-3.5 text-amber-500/80 flex-shrink-0" />;
  };

  const toolPreview =
    !singleItem && group.toolLabels.length > 0
      ? ` · ${group.toolLabels.slice(0, 3).join('、')}${group.toolLabels.length > 3 ? '…' : ''}`
      : '';

  return (
    <div className="pl-11 pr-2 my-0.5 min-w-0 select-none" data-process-group="">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1.5 max-w-full py-1 px-2 -ml-2 rounded-lg text-xs text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100/80 transition-colors cursor-pointer text-left"
      >
        {renderLeadIcon()}
        {isSingleTool ? (
          <>
            <span className="font-medium text-zinc-600 truncate">
              {getToolLabel(singleItem.toolName)}
            </span>
            <StatusTag failed={singleItem.failed} />
          </>
        ) : isSingleThinking ? (
          <span className="font-medium text-zinc-600 truncate">已完成深度思考</span>
        ) : (
          <>
            <span className="font-medium text-zinc-600 truncate">
              {formatGroupSummary(group)}
              {toolPreview && (
                <span className="font-normal text-zinc-400">{toolPreview}</span>
              )}
            </span>
            {group.failedCount > 0 && (
              <span className="inline-flex items-center text-[10px] text-red-600 bg-red-50 px-1.5 py-0.2 rounded font-normal flex-shrink-0">
                {group.failedCount} 项失败
              </span>
            )}
          </>
        )}
        <span className="inline-flex items-center gap-0.5 text-[11px] text-zinc-400 flex-shrink-0 ml-0.5">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      {open && (
        <div className="mt-1 ml-1.5 pl-3 border-l-2 border-zinc-200/80 max-w-2xl space-y-1.5">
          {isSingleTool ? (
            <div className="p-2.5 rounded-lg bg-zinc-900 text-zinc-300 font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
              {singleItem.text}
            </div>
          ) : isSingleThinking ? (
            <div className="py-1 text-xs text-zinc-500 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono max-h-56 overflow-y-auto select-text">
              {singleItem.text}
            </div>
          ) : (
            group.items.map((item) =>
              item.kind === 'thinking' ? (
                <div key={item.key} className="py-1 space-y-0.5">
                  <div className="flex items-center gap-1 text-[11px] text-zinc-400">
                    <Sparkles className="w-3 h-3 text-amber-500/80" />
                    <span>思考过程</span>
                  </div>
                  <div className="text-xs text-zinc-500 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono max-h-48 overflow-y-auto select-text">
                    {item.text}
                  </div>
                </div>
              ) : (
                <ToolDetailRow key={item.key} item={item} />
              ),
            )
          )}
        </div>
      )}
    </div>
  );
};
