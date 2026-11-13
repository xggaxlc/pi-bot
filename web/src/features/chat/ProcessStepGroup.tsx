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
import type { BotConfig } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';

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
      return <FileText className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    case 'web_search':
    case 'web_fetch':
      return <Globe className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
    default:
      return <Wrench className="w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0" />;
  }
}

function StatusTag({ failed }: { failed?: boolean }) {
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

function ToolDetailRow({ item }: { item: ProcessGroupItem }) {
  const [detailOpen, setDetailOpen] = useState(false);

  return (
    <div className="min-w-0 pl-3">
      <div className="relative">
        <span
          aria-hidden="true"
          className={`absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full border border-[var(--bg-surface)] ${
            item.failed ? 'bg-rose-500' : 'bg-[var(--border-strong)]'
          }`}
        />
        <button
          type="button"
          onClick={() => setDetailOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
        >
          <div className="flex items-center gap-1.5 min-w-0 text-xs text-[var(--text-secondary)]">
            <ToolStepIcon toolName={item.toolName} />
            <span className="font-medium text-[var(--text-primary)] truncate">{getToolLabel(item.toolName)}</span>
            <StatusTag failed={item.failed} />
          </div>
          <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
            <span>{detailOpen ? '收起' : '详情'}</span>
            {detailOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </span>
        </button>
      </div>

      {detailOpen && (
        <div className="mt-1 p-2.5 rounded-[var(--radius-md)] bg-[#191816] text-stone-300 border border-[var(--border-subtle)] font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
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

function ThinkingDetailRow({ item }: { item: ProcessGroupItem }) {
  const [detailOpen, setDetailOpen] = useState(false);

  return (
    <div className="min-w-0 pl-3">
      <div className="relative">
        <span
          aria-hidden="true"
          className="absolute left-[-5px] top-1/2 -translate-y-1/2 w-2 h-2 rounded-full bg-amber-500/80 border border-[var(--bg-surface)]"
        />
        <button
          type="button"
          onClick={() => setDetailOpen((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] transition-colors text-left cursor-pointer"
        >
          <div className="flex items-center gap-1.5 min-w-0 text-xs text-[var(--text-secondary)]">
            <Sparkles className="w-3.5 h-3.5 text-amber-500/90 flex-shrink-0" />
            <span className="font-medium text-[var(--text-primary)] truncate">思考过程</span>
          </div>
          <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] flex-shrink-0">
            <span>{detailOpen ? '收起' : '详情'}</span>
            {detailOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </span>
        </button>
      </div>

      {detailOpen && (
        <div className="mt-1 p-2.5 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] font-mono text-xs leading-relaxed max-h-48 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] select-text">
          {item.text}
        </div>
      )}
    </div>
  );
}

export interface ProcessStepGroupProps {
  group: ProcessGroupView;
  /** 齐左对齐（无左侧头像列，如协作任务详情弹窗），不加 `pl-11` 缩进。 */
  flush?: boolean;
  /** 当此过程组是本轮助手回复的第一个可见块时，由它承载头像与名字，避免总结条悬在头像上方。 */
  turnHeader?: {
    activeBot: BotConfig | null;
    timestampLabel?: string;
    streaming?: boolean;
  };
}

/**
 * 时间线上的「中间过程折叠组」：把连续的 thinking-only 回合与工具调用收拢为一行轻量时间线轨道摘要，
 * 避免每个中间步骤单独占一个头像气泡或厚重卡片。
 */
export const ProcessStepGroup: React.FC<ProcessStepGroupProps> = ({ group, flush = false, turnHeader }) => {
  const [open, setOpen] = useState(false);

  const singleItem = group.items.length === 1 ? group.items[0] : null;
  const isSingleTool = singleItem?.kind === 'tool';
  const isSingleThinking = singleItem?.kind === 'thinking';

  const renderLeadIcon = () => {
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
    !singleItem && group.toolLabels.length > 0
      ? ` · ${group.toolLabels.slice(0, 3).join('、')}${group.toolLabels.length > 3 ? '…' : ''}`
      : '';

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
          <>
            <span className="font-medium text-[var(--text-secondary)] truncate">
              {getToolLabel(singleItem.toolName)}
            </span>
            <StatusTag failed={singleItem.failed} />
          </>
        ) : isSingleThinking ? (
          <span className="font-medium text-[var(--text-secondary)] truncate">已完成深度思考</span>
        ) : (
          <>
            <span className="font-medium text-[var(--text-secondary)] truncate">
              {formatGroupSummary(group)}
              {toolPreview && (
                <span className="font-normal text-[var(--text-muted)]">{toolPreview}</span>
              )}
            </span>
            {group.failedCount > 0 && (
              <span className="inline-flex items-center text-[10px] text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/20 px-1.5 py-0.5 rounded-[var(--radius-xs)] font-medium leading-none flex-shrink-0">
                {group.failedCount} 项失败
              </span>
            )}
          </>
        )}
        <span className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] flex-shrink-0 ml-0.5">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      {open && (
        <div className="mt-1 ml-1.5 pl-3 border-l border-[var(--border-strong)] max-w-2xl space-y-1.5">
          {isSingleTool ? (
            <div className="p-2.5 rounded-[var(--radius-md)] bg-[#191816] text-stone-300 border border-[var(--border-subtle)] font-mono text-[11px] leading-relaxed max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">
              {singleItem.text}
            </div>
          ) : isSingleThinking ? (
            <div className="py-1 text-xs text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere] font-mono max-h-56 overflow-y-auto select-text">
              {singleItem.text}
            </div>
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
              <span>输出中</span>
            </span>
          ) : turnHeader.timestampLabel ? (
            <>
              <span className="text-[10px]">·</span>
              <span className="tabular-nums">{turnHeader.timestampLabel}</span>
            </>
          ) : null}
        </div>
        {groupBody}
      </div>
    </div>
  );
};
