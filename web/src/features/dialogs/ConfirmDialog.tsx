import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, Trash2, X } from 'lucide-react';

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

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  confirmText = '确认删除',
  cancelText = '取消',
  variant = 'danger',
  loading = false,
  onConfirm,
}) => {
  const handleConfirm = async () => {
    try {
      await onConfirm();
    } catch {
      // onConfirm 失败：保持打开（以前也是不关框），原因由调用方显示在 description 里；
      // 这里接住只是不让它变成未处理的 Promise 拒绝。
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-sm bg-white rounded-2xl p-4 sm:p-5 shadow-2xl border border-zinc-200/90 z-50 animate-in zoom-in-95 duration-150 focus:outline-none">
          <div className="flex items-start gap-3.5">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${
                variant === 'danger'
                  ? 'bg-rose-50 text-rose-600 border border-rose-100'
                  : 'bg-amber-50 text-amber-600 border border-amber-100'
              }`}
            >
              {variant === 'danger' ? (
                <Trash2 className="w-4 h-4" />
              ) : (
                <AlertTriangle className="w-4 h-4" />
              )}
            </div>

            <div className="flex-1 min-w-0 pt-0.5">
              <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight">
                {title}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-zinc-500 mt-1.5 leading-relaxed">
                {description}
              </Dialog.Description>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="w-6 h-6 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 transition-colors -mr-1 -mt-1"
                aria-label="关闭"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex items-center justify-end gap-2 mt-5 pt-3 border-t border-zinc-100">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              disabled={loading}
              className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200 transition-colors"
            >
              {cancelText}
            </button>
            <button
              type="button"
              onClick={handleConfirm}
              disabled={loading}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-medium text-white transition-all shadow-xs flex items-center gap-1.5 ${
                variant === 'danger'
                  ? 'bg-rose-600 hover:bg-rose-700 active:bg-rose-800'
                  : 'bg-zinc-900 hover:bg-zinc-800'
              } ${loading ? 'opacity-70 cursor-not-allowed' : ''}`}
            >
              {loading && <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" />}
              <span>{confirmText}</span>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
