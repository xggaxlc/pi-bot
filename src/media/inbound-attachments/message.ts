import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { SavedAttachment, UserContent } from './types.js';

/** Splits the short bubble text from the path note the model sees. */
export const ATTACHMENT_NOTE_MARK = '\n\n这些文件已经在磁盘上。';
export const ATTACHMENT_GUIDE_TEXT =
  '文本和图片可用 read 按路径读取。PDF/PPT/Word/Excel 等各类文档在磁盘上，可使用 bash 工具配合 python3（已内置 pdfplumber、pptx、docx）读取；扫描版 PDF 可用 pdftoppm 转为 PNG 后用 read 查看。';

export function displayMessage(text: string, _files?: Array<{ name: string; kind: 'image' | 'text' | 'file' }>): string {
  return text.trim();
}

export function modelContent(text: string, saved: SavedAttachment[]): { display: string; content: UserContent } {
  const display = displayMessage(text, saved);
  if (saved.length === 0) return { display, content: text };
  const lines = saved.map((file) => {
    const size = formatSize(file.bytes);
    if (file.kind === 'image') return `- 图片 ${file.name}（${file.mime}，${size}）：${file.path}`;
    return `- 文件 ${file.name}（${file.mime}，${size}）：${file.path}`;
  });
  const note = `${display}${ATTACHMENT_NOTE_MARK}${ATTACHMENT_GUIDE_TEXT}\n${lines.join('\n')}`;
  const images = saved.filter((file) => file.kind === 'image' && file.data);
  if (images.length === 0) return { display, content: note };
  const content: Array<TextContent | ImageContent> = [
    { type: 'text', text: note },
    ...images.map((file) => ({ type: 'image' as const, data: file.data!, mimeType: file.mime })),
  ];
  return { display, content };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}
