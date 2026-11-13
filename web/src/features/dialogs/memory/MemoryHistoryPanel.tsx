import React from 'react';
import { RotateCcw } from 'lucide-react';
import type { MemoryEventItem } from '../../../lib/api';
import { Button } from '../../../ui/Button';
import { Surface } from '../../../ui/Surface';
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
  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-2.5 bg-[var(--bg-canvas)]/40">
    {historyError && (
      <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
        {historyError}
      </div>
    )}

    {history.length === 0 ? (
      <Surface
        variant="inset"
        className="py-14 text-center space-y-2 border-dashed border-[var(--border-strong)]"
      >
        <p className="text-xs text-[var(--text-secondary)]">暂无写入或修改记录。</p>
        <Button variant="outline" size="sm" onClick={onBackToEntries}>
          返回条目列表
        </Button>
      </Surface>
    ) : (
      history.map((item) => {
        const badge = opLabel(item.op);
        const canUndo = isUndoableOp(item.op);
        const preview = (item.after || item.before || '').trim();
        return (
          <Surface key={item.id} variant="surface" className="p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={cn('px-2 py-0.5 rounded-full text-[10.5px] font-medium border', badge.tone)}>
                  {badge.label}
                </span>
                <span className="text-[11px] text-[var(--text-secondary)]">{sourceLabel(item.source)}</span>
                <span className="text-[11px] text-[var(--text-muted)] font-mono tabular-nums">
                  {formatEventTime(item.ts)}
                </span>
              </div>

              {canUndo && (
                <Button
                  variant="outline"
                  size="xs"
                  loading={undoingId === item.id}
                  onClick={() => onUndo(item)}
                >
                  <RotateCcw className="size-3" />
                  <span>{undoingId === item.id ? '撤销中…' : '回滚至此变更前'}</span>
                </Button>
              )}
            </div>

            {preview && (
              <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 font-mono bg-[var(--bg-surface-2)] rounded-[var(--radius-sm)] px-2.5 py-1.5 whitespace-pre-wrap">
                {preview}
              </p>
            )}
          </Surface>
        );
      })
    )}
  </div>
);
