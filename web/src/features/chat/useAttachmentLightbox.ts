import { useCallback, useState } from 'react';
import type { ThreadAttachment } from '../../types';
import type { LightboxImage } from '../dialogs/ImageLightbox';

/**
 * 弹窗内部的图片放大大图状态。
 *
 * 主对话的灯箱挂在 `ChatArea` 上，弹窗（任务 / 分身执行控制台）渲染在自己的 React 树里、拿不到那份状态：
 * `AttachmentList` 的缩略图照样带 `cursor-zoom-in` 和「点击查看大图」提示，点了却没有反应。弹窗自己持有
 * 一份就够，不把状态提到全局，也不改主对话已有的灯箱路径。
 */
export interface AttachmentLightboxState {
  images: LightboxImage[];
  index: number;
}

/** 与 `AttachmentList` 的 `onOpenLightbox` 同形：只收图片附件，下标按图片子序列。 */
export type OpenAttachmentLightbox = (options: { images?: ThreadAttachment[]; index: number }) => void;
/** Markdown 正文单张图片：`MessageRenderer` 的 `onOpenImage`。 */
export type OpenLightboxImage = (url: string, alt?: string) => void;

export interface AttachmentLightbox {
  state: AttachmentLightboxState | null;
  openAttachments: OpenAttachmentLightbox;
  openImage: OpenLightboxImage;
  changeIndex: (index: number | null) => void;
}

export function useAttachmentLightbox(): AttachmentLightbox {
  const [state, setState] = useState<AttachmentLightboxState | null>(null);

  const openAttachments = useCallback<OpenAttachmentLightbox>(({ images, index }) => {
    const list = (images ?? []).filter((item) => item.kind === 'image' && Boolean(item.url));
    if (index < 0 || index >= list.length) return;
    setState({ images: list.map((item) => ({ url: item.url, name: item.name })), index });
  }, []);

  const openImage = useCallback<OpenLightboxImage>((url, alt) => {
    if (!url) return;
    setState({ images: [{ url, name: alt || undefined }], index: 0 });
  }, []);

  const changeIndex = useCallback((index: number | null) => {
    if (index === null) setState(null);
    else setState((prev) => (prev ? { ...prev, index } : null));
  }, []);

  return { state, openAttachments, openImage, changeIndex };
}
