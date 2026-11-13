import React from 'react';
import { RotateCcw } from 'lucide-react';
import type { MemoryEventItem } from '../../../lib/api';
import { cn, formatEventTime, isUndoableOp, opLabel, sourceLabel } from './memoryHelpers';

interface MemoryHistoryPanelProps {
  history: MemoryEventItem[];
  historyError: string | null;
  undoingId: number | null;
  onUndo: (event: MemoryEventItem) => void;
  onBackToEntries: () => void;
}

export const MemoryHistoryPanel: React.FC<MemoryHistoryPanelProps> = ({
  history,
  historyError,
  undoingId,
  onUndo,
  onBackToEntries,
}) => (
  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-2.5">
    {historyError && (
      <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
        {historyError}
      </div>
    )}

    {history.length === 0 ? (
      <div className="py-14 text-center space-y-2 rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/40">
        <p className="text-xs text-zinc-500">暂无写入或修改记录。</p>
        <button
          type="button"
          onClick={onBackToEntries}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-zinc-700 bg-white border border-zinc-200 hover:bg-zinc-50 cursor-pointer"
        >
          <span>返回条目列表</span>
        </button>
      </div>
    ) : (
      history.map((item) => {
        const badge = opLabel(item.op);
        const canUndo = isUndoableOp(item.op);
        const preview = (item.after || item.before || '').trim();
        return (
          <div
            key={item.id}
            className="rounded-xl border border-zinc-200/80 bg-white p-3 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={cn('px-2 py-0.5 rounded-full text-[10.5px] font-medium border', badge.tone)}>
                  {badge.label}
                </span>
                <span className="text-[11px] text-zinc-500">{sourceLabel(item.source)}</span>
                <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
                  {formatEventTime(item.ts)}
                </span>
              </div>

              {canUndo && (
                <button
                  type="button"
                  disabled={undoingId === item.id}
                  onClick={() => onUndo(item)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200/80 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="size-3" />
                  <span>{undoingId === item.id ? '撤销中…' : '回滚至此变更前'}</span>
                </button>
              )}
            </div>

            {preview && (
              <p className="text-[11px] text-zinc-600 line-clamp-2 font-mono bg-zinc-50 rounded-lg px-2.5 py-1.5 whitespace-pre-wrap">
                {preview}
              </p>
            )}
          </div>
        );
      })
    )}
  </div>
);
