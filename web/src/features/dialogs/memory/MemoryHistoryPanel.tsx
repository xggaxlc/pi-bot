import React, { useState } from 'react';
import { Maximize2, RotateCcw } from 'lucide-react';
import type { MemoryEventItem } from '../../../lib/api';
import { Button } from '../../../ui/Button';
import { useI18n } from '../../../lib/i18n';
import { DialogShell } from '../../../ui/DialogShell';
import { Surface } from '../../../ui/Surface';
import { cn, formatEventTime, isUndoableOp, opLabel, sourceLabel } from './memoryHelpers';

interface MemoryHistoryPanelProps {
  history: MemoryEventItem[];
  historyError: string | null;
  undoingId: number | null;
  onUndo: (event: MemoryEventItem) => void;
  onBackToEntries: () => void;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

export const MemoryHistoryPanel: React.FC<MemoryHistoryPanelProps> = ({
  history,
  historyError,
  undoingId,
  onUndo,
  onBackToEntries,
}) => {
  const { t } = useI18n();
  const [detailItem, setDetailItem] = useState<MemoryEventItem | null>(null);
  const detailBadge = detailItem ? opLabel(detailItem.op) : null;
  const detailCanUndo = detailItem ? isUndoableOp(detailItem.op) : false;
  const detailBefore = detailItem?.before.trim() ?? '';
  const detailAfter = detailItem?.after.trim() ?? '';
  const hasBothVersions = Boolean(detailBefore && detailAfter && detailBefore !== detailAfter);

  const openDetailIfNotSelecting = (item: MemoryEventItem) => {
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
    setDetailItem(item);
  };

  return (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-2.5 bg-[color-mix(in_srgb,var(--bg-canvas)_40%,transparent)]">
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
            <p className="text-xs text-[var(--text-secondary)]">{t('dialogs.memory.historyEmpty')}</p>
            <Button variant="outline" size="sm" onClick={onBackToEntries}>
              {t('dialogs.memory.backToList')}
            </Button>
          </Surface>
        ) : (
          history.map((item) => {
            const badge = opLabel(item.op);
            const canUndo = isUndoableOp(item.op);
            const preview = item.after.trim() || item.before.trim();
            const hasDetail = Boolean(item.after.trim() || item.before.trim());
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

                  <div className="flex items-center gap-1.5">
                    {hasDetail && (
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label={t('dialogs.memory.zoomDetailAria')}
                        onClick={() => setDetailItem(item)}
                      >
                        <Maximize2 className="size-3" />
                        <span>{t('dialogs.memory.viewFull')}</span>
                      </Button>
                    )}
                    {canUndo && (
                      <Button
                        variant="outline"
                        size="xs"
                        loading={undoingId === item.id}
                        onClick={() => onUndo(item)}
                      >
                        <RotateCcw className="size-3" />
                        <span>{undoingId === item.id ? t('dialogs.memory.undoing') : t('dialogs.memory.undo')}</span>
                      </Button>
                    )}
                  </div>
                </div>

                {preview && (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={t('dialogs.memory.zoomFullAria')}
                    onClick={() => openDetailIfNotSelecting(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setDetailItem(item);
                      }
                    }}
                    className="rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--border-subtle)_70%,transparent)] bg-[var(--bg-surface-2)] px-2.5 py-2 cursor-pointer hover:border-[var(--border-strong)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)]"
                  >
                    <pre className="max-h-28 overflow-y-auto text-[11px] leading-[1.55] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-words select-text">
                      {preview}
                    </pre>
                  </div>
                )}
              </Surface>
            );
          })
        )}
      </div>

      <DialogShell
        open={Boolean(detailItem)}
        onOpenChange={(open) => {
          if (!open) setDetailItem(null);
        }}
        title={detailBadge?.label ?? t('dialogs.memory.detailTitle')}
        description={detailItem ? `${sourceLabel(detailItem.source)} · ${formatEventTime(detailItem.ts)}` : undefined}
        maxWidthClassName="max-w-2xl"
        contentClassName={MOBILE_SHEET_CLASS}
        bodyClassName="space-y-3"
        footer={
          <div className="flex items-center justify-end gap-2 pb-safe">
            <Button variant="outline" size="sm" onClick={() => setDetailItem(null)}>
              {t('common.close')}
            </Button>
            {detailItem && detailCanUndo && (
              <Button
                variant="primary"
                size="sm"
                loading={undoingId === detailItem.id}
                onClick={() => {
                  onUndo(detailItem);
                  setDetailItem(null);
                }}
              >
                <RotateCcw className="size-3" />
                <span>{undoingId === detailItem.id ? t('dialogs.memory.undoing') : t('dialogs.memory.undo')}</span>
              </Button>
            )}
          </div>
        }
      >
        {hasBothVersions ? (
          <>
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('dialogs.memory.afterLabel')}</div>
              <Surface
                variant="sunken"
                className="max-h-[38vh] overflow-y-auto overscroll-contain select-text rounded-[var(--radius-md)] px-3.5 py-2.5"
              >
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                  {detailAfter}
                </pre>
              </Surface>
            </div>
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('dialogs.memory.beforeLabel')}</div>
              <Surface
                variant="sunken"
                className="max-h-[28vh] overflow-y-auto overscroll-contain select-text rounded-[var(--radius-md)] px-3.5 py-2.5"
              >
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-secondary)]">
                  {detailBefore}
                </pre>
              </Surface>
            </div>
          </>
        ) : (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              {detailAfter ? t('dialogs.memory.afterContent') : t('dialogs.memory.beforeContent')}
            </div>
            <Surface
              variant="sunken"
              className="max-h-[56vh] overflow-y-auto overscroll-contain select-text rounded-[var(--radius-md)] px-3.5 py-2.5"
            >
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                {detailAfter || detailBefore}
              </pre>
            </Surface>
          </div>
        )}
      </DialogShell>
    </>
  );
};
