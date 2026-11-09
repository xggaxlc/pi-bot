import React from 'react';
import { Download, File, FileArchive, FileCode2, FileText } from 'lucide-react';
import type { ThreadAttachment } from '../types';
import { Hint } from './Tooltip';

/**
 * 统一的附件展示，用户上传（`attachments.ts` 方向）和 Bot 主动投递（`send_file` / `app.bot-file`）用同一份渲染：
 *
 * - `kind === 'image'` 且有 url → 内联缩略图，点击开灯箱（灯箱状态由外层持有，这里只回调）。
 * - 其他 → 文件卡片：类型图标 + 文件名 + 可读大小 + 下载入口。**不做预览**（D113：只有图片预览，
 *   不引入 markdown / pdf.js / rehype-raw，非图片一律下载）。
 *
 * 后端仍然决定什么能上传 / 投递；这里只负责显示，所以未知类型退化成通用文件图标。
 */

/** 与 `src/outbound-files.ts` 的 `formatBytes` 保持一致（字节 → 可读大小）。 */
export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz']);
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'kt', 'swift',
  'rb', 'php', 'lua', 'sql', 'css', 'scss', 'sh', 'bash', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'diff',
  'patch',
]);
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'rtf']);

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

function iconFor(name: string): React.FC<{ className?: string }> {
  const ext = extensionOf(name);
  if (ARCHIVE_EXTS.has(ext)) return FileArchive;
  if (CODE_EXTS.has(ext)) return FileCode2;
  if (TEXT_EXTS.has(ext) || ext === 'pdf') return FileText;
  return File;
}

export interface AttachmentListProps {
  attachments: ThreadAttachment[];
  /** `end` = 用户气泡（右对齐），`start` = Bot / 轨迹卡片（左对齐）。 */
  align?: 'start' | 'end';
  entryId?: string;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  className?: string;
}

export const AttachmentList: React.FC<AttachmentListProps> = ({
  attachments,
  align = 'start',
  entryId,
  onOpenLightbox,
  className = '',
}) => {
  if (!attachments || attachments.length === 0) return null;
  const imageAttachments = attachments.filter((item) => item.kind === 'image' && item.url);

  return (
    <ul
      className={`flex flex-wrap gap-2 ${align === 'end' ? 'justify-end' : 'justify-start'} ${className}`}
      data-attachment-list={attachments.length}
    >
      {attachments.map((att, attIdx) => {
        const isImage = att.kind === 'image' && Boolean(att.url);
        if (isImage) {
          const imageIndex = imageAttachments.findIndex((item) => item === att);
          return (
            <li key={`${att.url}-${attIdx}`} className="max-w-[280px]">
              <Hint label="点击查看大图">
                <button
                  type="button"
                  onClick={() => {
                    if (imageIndex >= 0 && onOpenLightbox) {
                      onOpenLightbox({ entryId, images: imageAttachments, index: imageIndex });
                    }
                  }}
                  className="cursor-zoom-in block"
                  aria-label={`查看图片 ${att.name}`}
                >
                  <img
                    src={att.url}
                    alt={att.name}
                    className="max-h-48 max-w-full rounded-xl border border-zinc-200/80 object-cover shadow-2xs hover:opacity-95 transition-opacity"
                    loading="lazy"
                  />
                </button>
              </Hint>
            </li>
          );
        }

        const Icon = iconFor(att.name);
        const size = formatAttachmentSize(att.bytes);
        // 非图片：卡片 + 下载。`download` 让浏览器用原名保存（接口的 Content-Disposition 是 attachment）。
        return (
          <li key={`${att.url}-${attIdx}`} className="max-w-[280px]">
            <a
              href={att.url}
              download={att.name}
              data-attachment-file={att.name}
              className="flex items-center gap-2.5 rounded-xl border border-zinc-200/80 bg-white/90 px-2.5 py-2 text-xs text-zinc-700 shadow-2xs hover:border-zinc-300 hover:bg-white transition-colors"
              title={`下载 ${att.name}`}
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-500">
                <Icon className="w-4 h-4" />
              </span>
              <span className="min-w-0 flex flex-col leading-tight">
                <span className="truncate font-medium text-zinc-800">{att.name}</span>
                <span className="text-[10px] text-zinc-400 tabular-nums">{size ? `${size} · 下载` : '下载'}</span>
              </span>
              <Download className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
            </a>
          </li>
        );
      })}
    </ul>
  );
};
