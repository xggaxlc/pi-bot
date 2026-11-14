import React, { useState } from 'react';
import { Download, Eye, File, FileArchive, FileCode2, FileSpreadsheet, FileText, Trash2 } from 'lucide-react';
import type { ThreadAttachment } from '../../types';
import { api } from '../../lib/api';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { Hint } from '../../components/Tooltip';
import { FilePreviewDialog, previewKindFor } from './FilePreviewDialog';

/**
 * 统一的附件展示，用户上传（`attachments.ts` 方向）和 Bot 主动投递（`send_file` / `app.bot-file`）用同一份渲染：
 *
 * - `kind === 'image'` 且有 url → 内联缩略图，点击开灯箱（灯箱状态由外层持有，这里只回调）。
 * - 其他 → 文件卡片：类型图标 + 文件名 + 可读大小 + 下载入口；可预览的文本/代码/JSON/HTML/SVG
 *   额外提供沙盒「预览」弹窗入口，下载仍保留 1-click 直达。
 *
 * 删除（D115）：后端只接受「会话 + 条目 + 附件序号」，所以只有知道 `conversationId` 且条目是 `app.bot-file`
 * （`deletable`）时才给入口 —— 拿不到定位信息就一律不显示，失败时给出后端的中文原因，绝不静默。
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

const SPREADSHEET_EXTS = new Set(['xls', 'xlsx', 'csv', 'tsv', 'ods']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz']);
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'kt', 'swift',
  'rb', 'php', 'lua', 'sql', 'css', 'scss', 'sh', 'bash', 'zsh', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'diff',
  'patch', 'html', 'htm', 'svg', 'vue', 'svelte', 'graphql', 'prisma', 'proto', 'ini', 'env',
]);
const TEXT_AND_DOC_EXTS = new Set([
  'txt', 'md', 'markdown', 'log', 'rst', 'tex', 'eml',
  'doc', 'docx', 'ppt', 'pptx', 'rtf', 'odt', 'odp', 'epub', 'pdf',
]);

type FileIcon = React.FC<{ className?: string }>;

const ICON_GROUPS: Array<[Set<string>, FileIcon]> = [
  [SPREADSHEET_EXTS, FileSpreadsheet],
  [ARCHIVE_EXTS, FileArchive],
  [CODE_EXTS, FileCode2],
  [TEXT_AND_DOC_EXTS, FileText],
];

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

function iconFor(name: string): FileIcon {
  const ext = extensionOf(name);
  for (const [exts, Icon] of ICON_GROUPS) {
    if (exts.has(ext)) return Icon;
  }
  return File;
}

export interface AttachmentListProps {
  attachments: ThreadAttachment[];
  /** `end` = 用户气泡（右对齐），`start` = Bot / 轨迹卡片（左对齐）。 */
  align?: 'start' | 'end';
  entryId?: string;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  className?: string;
  /** 这条附件所属的会话；没有它就无法定位要删哪一个，删除入口也不显示。 */
  conversationId?: string | null;
  /** 只有 `app.bot-file` 条目允许删除（后端同样只接受这一种）。 */
  deletable?: boolean;
  /** 删除成功后的回调，父级可以据此刷新或收起空条目。 */
  onDeleted?: (entryId: string, index: number) => void;
}

export const AttachmentList: React.FC<AttachmentListProps> = ({
  attachments,
  align = 'start',
  entryId,
  onOpenLightbox,
  className = '',
  conversationId,
  deletable = false,
  onDeleted,
}) => {
  /** 本地记下已删除的**原始序号**：服务端已经把附件摘掉，重取会话时也看不到它。 */
  const [removed, setRemoved] = useState<Record<number, true>>({});
  const [target, setTarget] = useState<{ index: number; name: string } | null>(null);
  const [previewTarget, setPreviewTarget] = useState<ThreadAttachment | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const canDelete = Boolean(deletable && conversationId && entryId);
  const rows = (attachments ?? [])
    .map((att, index) => ({ att, index }))
    .filter(({ index }) => !removed[index]);
  const imageRows = rows.filter(({ att }) => att.kind === 'image' && att.url);

  const confirm = async () => {
    if (!target || !conversationId || !entryId) return;
    const index = target.index;
    setBusy(true);
    setError('');
    try {
      await api(
        `/api/threads/${encodeURIComponent(conversationId)}/entries/${encodeURIComponent(entryId)}/attachments/${index}`,
        { method: 'DELETE' },
      );
      setRemoved((prev) => ({ ...prev, [index]: true }));
      onDeleted?.(entryId, index);
    } catch (err) {
      // 后端的 message 是中文的（越界 / 不属于当前 Bot / 写入失败…），直接给用户看，不要吞掉。
      setError(err instanceof Error ? err.message : '删除附件失败');
    } finally {
      setBusy(false);
      setTarget(null);
    }
  };

  const deleteButton = (index: number, name: string) => (
    <Hint label={`删除附件 ${name}`}>
      <button
        type="button"
        data-attachment-delete={index}
        aria-label={`删除附件 ${name}`}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          setTarget({ index, name });
        }}
        className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--bg-elevated)]/95 text-[var(--text-secondary)] border border-[var(--border-subtle)] shadow-xs hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-500/30 hover:bg-rose-500/10 transition-colors cursor-pointer sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </Hint>
  );

  if (rows.length === 0 && !error) return null;

  return (
    <div className={className}>
      <ul
        className={`flex flex-wrap gap-2 ${align === 'end' ? 'justify-end' : 'justify-start'}`}
        data-attachment-list={rows.length}
      >
        {rows.map(({ att, index }) => {
          const isImage = att.kind === 'image' && Boolean(att.url);
          if (isImage) {
            const imageIndex = imageRows.findIndex((row) => row.index === index);
            const thumbSize =
              imageRows.length === 1 ? 'w-36 h-36 sm:w-40 sm:h-40' : 'w-24 h-24 sm:w-28 sm:h-28';
            return (
              <li key={`${att.url}-${index}`} className="group relative shrink-0">
                <Hint label="点击查看大图">
                  <button
                    type="button"
                    onClick={() => {
                      if (imageIndex >= 0 && onOpenLightbox) {
                        onOpenLightbox({ entryId, images: imageRows.map((row) => row.att), index: imageIndex });
                      }
                    }}
                    className="cursor-zoom-in block overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] shadow-xs hover:opacity-95 transition-opacity"
                    aria-label={`查看图片 ${att.name}`}
                  >
                    <img
                      src={att.url!}
                      alt={att.name}
                      className={`${thumbSize} block object-cover`}
                      loading="lazy"
                    />
                  </button>
                </Hint>
                {canDelete && (
                  <span className="absolute right-1.5 top-1.5">{deleteButton(index, att.name)}</span>
                )}
              </li>
            );
          }

          const Icon = iconFor(att.name);
          const size = formatAttachmentSize(att.bytes);
          const canPreview = Boolean(att.url && previewKindFor(att.name) !== null);
          // 非图片：卡片 + 下载；可预览格式附带沙盒预览入口。`download` 让浏览器用原名保存。
          return (
            <li key={`${att.url}-${index}`} className="group relative max-w-[300px]">
              <div className="flex items-stretch overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-xs">
                <a
                  href={att.url}
                  download={att.name}
                  data-attachment-file={att.name}
                  className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                  title={`下载 ${att.name}`}
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                    <Icon className="w-4 h-4" />
                  </span>
                  <span className="min-w-0 flex flex-1 flex-col leading-tight">
                    <span className="truncate font-medium text-[var(--text-primary)]">{att.name}</span>
                    <span className="text-[10px] text-[var(--text-muted)] tabular-nums">{size ? `${size} · 下载` : '下载'}</span>
                  </span>
                  <Download className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)]" />
                </a>
                {canPreview && (
                  <Hint label={`预览 ${att.name}`}>
                    <button
                      type="button"
                      data-attachment-preview={att.name}
                      aria-label={`预览 ${att.name}`}
                      onClick={() => setPreviewTarget(att)}
                      className="flex shrink-0 items-center gap-1 border-l border-[var(--border-subtle)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>预览</span>
                    </button>
                  </Hint>
                )}
              </div>
              {canDelete && <span className="absolute -right-1.5 -top-1.5 z-10">{deleteButton(index, att.name)}</span>}
            </li>
          );
        })}
      </ul>

      {error && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {error}
        </p>
      )}

      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setTarget(null);
        }}
        title="删除这个附件？"
        description={
          <>
            将删除「<span className="font-medium text-[var(--text-primary)]">{target?.name}</span>」。
            这条消息里不再显示它，磁盘上的文件也一并删除；历史记录不能恢复。
          </>
        }
        confirmText={busy ? '删除中…' : '删除'}
        loading={busy}
        onConfirm={confirm}
      />

      <FilePreviewDialog
        open={previewTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewTarget(null);
        }}
        attachment={previewTarget}
      />
    </div>
  );
};
