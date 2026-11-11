import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Pencil, X } from 'lucide-react';

interface TextPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** 原始文本，按原样保留换行与空白。 */
  content: string;
  /**
   * 提供时展示「编辑」按钮。点击后先调用 onEdit（调用方负责切换到编辑态），
   * 再关闭弹窗；不传则只有「关闭」。
   */
  onEdit?: () => void;
  /** 可选的大图预览，渲染在文本上方；不传或空数组则不渲染。 */
  images?: Array<{ name: string; url: string }>;
}

/** 只读文本预览弹窗：内容区限高可滚动，供被截断的摘要展开查看全文。 */
export const TextPreviewDialog: React.FC<TextPreviewDialogProps> = ({
  open,
  onOpenChange,
  title,
  content,
  onEdit,
  images,
}) => {
  const handleEdit = () => {
    onEdit?.();
    onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[90vw] max-w-lg bg-white rounded-xl p-5 shadow-2xl border border-zinc-200/90 z-50 animate-in zoom-in-95 duration-150 focus:outline-none">
          <div className="flex items-start justify-between gap-3 pb-3 border-b border-zinc-100">
            <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight">
              {title}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors -mr-1 -mt-1"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <Dialog.Description asChild>
            <div className="mt-3 max-h-[60vh] overflow-y-auto select-text bg-zinc-50 border border-zinc-200 rounded-xl px-3 py-2">
              {images && images.length > 0 && (
                <div className="mb-2 flex flex-col gap-2">
                  {images.map((image) => (
                    <img
                      key={image.url}
                      src={image.url}
                      alt={image.name}
                      loading="lazy"
                      className="max-w-full max-h-[40vh] w-auto h-auto rounded-lg object-contain self-start"
                    />
                  ))}
                </div>
              )}
              <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-zinc-800">
                {content}
              </div>
            </div>
          </Dialog.Description>

          <div className="flex items-center justify-end gap-2 mt-4 pt-3 border-t border-zinc-100">
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200 transition-colors"
              >
                关闭
              </button>
            </Dialog.Close>
            {onEdit && (
              <button
                type="button"
                onClick={handleEdit}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-medium text-white bg-zinc-900 hover:bg-zinc-800 shadow-xs transition-colors"
              >
                <Pencil className="w-3 h-3" />
                编辑
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
