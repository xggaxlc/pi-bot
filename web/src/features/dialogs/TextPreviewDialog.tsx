import React from 'react';
import { Pencil } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { Surface } from '../../ui/Surface';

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

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

/** 只读文本预览弹窗：内容区限高可滚动，供被截断的摘要展开查看全文。 */
export const TextPreviewDialog: React.FC<TextPreviewDialogProps> = ({
  open,
  onOpenChange,
  title,
  content,
  onEdit,
  images,
}) => {
  const { t } = useI18n();
  const handleEdit = () => {
    onEdit?.();
    onOpenChange(false);
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      maxWidthClassName="max-w-lg"
      contentClassName={MOBILE_SHEET_CLASS}
      footer={
        <div className="flex items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
          {onEdit && (
            <Button variant="primary" size="sm" onClick={handleEdit}>
              <Pencil className="w-3 h-3" />
              <span>{t('common.edit')}</span>
            </Button>
          )}
        </div>
      }
    >
      <Surface variant="sunken" className="max-h-[58vh] overflow-y-auto select-text rounded-[var(--radius-md)] px-3.5 py-2.5">
        {images && images.length > 0 && (
          <div className="mb-2.5 flex flex-col gap-2">
            {images.map((image) => (
              <img
                key={image.url}
                src={image.url}
                alt={image.name}
                loading="lazy"
                className="max-w-full max-h-[40vh] w-auto h-auto rounded-[var(--radius-sm)] object-contain self-start"
              />
            ))}
          </div>
        )}
        <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-primary)]">
          {content}
        </div>
      </Surface>
    </DialogShell>
  );
};
