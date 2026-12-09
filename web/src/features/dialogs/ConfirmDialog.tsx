import React from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string | React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'default';
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
}

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  variant = 'danger',
  loading = false,
  onConfirm,
}) => {
  const { t } = useI18n();
  const handleConfirm = async () => {
    try {
      await onConfirm();
    } catch {
      // onConfirm 失败：保持打开，原因由调用方显示在 description 里
      return;
    }
    onOpenChange(false);
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-sm"
      contentClassName={MOBILE_SHEET_CLASS}
      title={
        <div className="flex items-center gap-2.5">
          <div
            className={cn(
              'w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 border',
              variant === 'danger'
                ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
                : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
            )}
          >
            {variant === 'danger' ? <Trash2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
          </div>
          <span className="truncate">{title}</span>
        </div>
      }
      footer={
        <div className="flex items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={loading}>
            {cancelText ?? t('common.cancel')}
          </Button>
          <Button
            variant={variant === 'danger' ? 'danger' : 'primary'}
            size="sm"
            loading={loading}
            onClick={() => void handleConfirm()}
          >
            {confirmText ?? t('dialogs.confirm.defaultConfirm')}
          </Button>
        </div>
      }
    >
      <div className="text-xs text-[var(--text-secondary)] leading-relaxed">{description}</div>
    </DialogShell>
  );
};
