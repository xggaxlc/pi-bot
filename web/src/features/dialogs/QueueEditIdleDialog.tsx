import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';

export interface QueueEditIdleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  previewText: string;
  attachmentCount: number;
  hasSavedDraft: boolean;
  onKeepInComposer: () => void;
  onDiscard: () => void;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/**
 * 编辑原排队消息期间智能体已变为空闲，用户点「取消编辑」时弹出此确认：
 * 绝不替用户把已撤出的消息静默发出，而是交由用户决定「继续编辑 / 放弃 / 保留在输入框」。
 */
export const QueueEditIdleDialog: React.FC<QueueEditIdleDialogProps> = ({
  open,
  onOpenChange,
  previewText,
  attachmentCount,
  hasSavedDraft,
  onKeepInComposer,
  onDiscard,
}) => {
  const { t } = useI18n();
  const summary = previewText.trim();
  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-md"
      contentClassName={MOBILE_SHEET_CLASS}
      title={
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 border bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20">
            <AlertTriangle className="w-4 h-4" />
          </div>
          <span className="truncate">{t('dialogs.queueIdle.title')}</span>
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('dialogs.queueIdle.continueEdit')}
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              onDiscard();
              onOpenChange(false);
            }}
          >
            {hasSavedDraft ? t('dialogs.queueIdle.discardDraft') : t('dialogs.queueIdle.discardMsg')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              onKeepInComposer();
              onOpenChange(false);
            }}
          >
            {t('dialogs.queueIdle.keepInComposer')}
          </Button>
        </div>
      }
    >
      <div className="space-y-2 text-xs text-[var(--text-secondary)] leading-relaxed">
        <p>
          {t('dialogs.queueIdle.body')}
        </p>
        {(summary || attachmentCount > 0) && (
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-2 text-[11px] text-[var(--text-primary)] space-y-1">
            {summary && <p className="line-clamp-3 break-words whitespace-pre-wrap">{summary}</p>}
            {attachmentCount > 0 && (
              <p className="text-[var(--text-muted)]">{t('dialogs.queueIdle.attachments', { count: attachmentCount })}</p>
            )}
          </div>
        )}
      </div>
    </DialogShell>
  );
};
