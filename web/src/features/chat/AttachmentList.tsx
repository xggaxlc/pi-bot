import React, { useRef, useState } from 'react';
import { AlertTriangle, Download, Eye, File, FileArchive, FileCode2, FileSpreadsheet, FileText, Film, Maximize2, Trash2 } from 'lucide-react';
import type { ThreadAttachment } from '../../types';
import { api } from '../../lib/api';
import { attachmentDownloadHref } from '../../lib/attachments';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { Hint } from '../../components/Tooltip';
import { FilePreviewDialog, VIDEO_PREVIEW_EXTS, formatAttachmentSize, previewKindFor } from './FilePreviewDialog';
import { useI18n } from '../../lib/i18n';

export { formatAttachmentSize };

/**
 * 统一的附件展示，用户上传（`attachments.ts` 方向）和 Bot 主动投递（`send_file` / `app.bot-file`）用同一份渲染：
 *
 * - `kind === 'image'` 且有 url → 内联缩略图，点击开灯箱（灯箱状态由外层持有，这里只回调）。
 * - `kind === 'video'`（或视频扩展名）且有 url → 内联视频播放器卡（`preload="metadata"`），支持页内播放、放大预览弹窗与 1-click 下载。
 * - 其他 → 文件卡片：类型图标 + 文件名 + 可读大小 + 下载入口；可预览的 Markdown / 文本 / 代码 / JSON / HTML / SVG
 *   额外提供「预览」弹窗入口，下载仍保留 1-click 直达。
 *
 * 删除（D115）：后端只接受「会话 + 条目 + 附件序号」，所以只有知道 `conversationId` 且条目是 `app.bot-file`
 * （`deletable`）时才给入口 —— 拿不到定位信息就一律不显示，失败时给出后端的中文原因，绝不静默。
 *
 * 后端仍然决定什么能上传 / 投递；这里只负责显示，所以未知类型退化成通用文件图标。
 */

const VIDEO_EXTS = new Set<string>(VIDEO_PREVIEW_EXTS);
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

interface FileVisual {
  Icon: FileIcon;
  badgeClass: string;
}

const FILE_VISUALS: Array<[Set<string>, FileVisual]> = [
  [
    VIDEO_EXTS,
    {
      Icon: Film,
      badgeClass: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/25',
    },
  ],
  [
    SPREADSHEET_EXTS,
    {
      Icon: FileSpreadsheet,
      badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
    },
  ],
  [
    ARCHIVE_EXTS,
    {
      Icon: FileArchive,
      badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/25',
    },
  ],
  [
    CODE_EXTS,
    {
      Icon: FileCode2,
      badgeClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/25',
    },
  ],
  [
    TEXT_AND_DOC_EXTS,
    {
      Icon: FileText,
      badgeClass: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/25',
    },
  ],
];

const DEFAULT_FILE_VISUAL: FileVisual = {
  Icon: File,
  badgeClass: 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
};

const BOT_DEFAULT_FILE_VISUAL: FileVisual = {
  Icon: File,
  badgeClass:
    'bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill,var(--accent-brand))] border-[color-mix(in_srgb,var(--accent-brand)_25%,transparent)]',
};

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

function visualFor(name: string, isBot: boolean): FileVisual {
  const ext = extensionOf(name);
  for (const [exts, visual] of FILE_VISUALS) {
    if (exts.has(ext)) return visual;
  }
  return isBot ? BOT_DEFAULT_FILE_VISUAL : DEFAULT_FILE_VISUAL;
}

export interface AttachmentListProps {
  attachments: ThreadAttachment[];
  /** `end` = 用户气泡（右对齐），`start` = Bot / 轨迹卡片（左对齐）。 */
  align?: 'start' | 'end';
  /** `bot` 用于 Bot 主动投递的 `app.bot-file`，强调交付卡识别度与可点击感。 */
  variant?: 'default' | 'bot';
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
  variant = 'default',
  entryId,
  onOpenLightbox,
  className = '',
  conversationId,
  deletable = false,
  onDeleted,
}) => {
  const { t } = useI18n();
  /** 本地记下已删除的**原始序号**：服务端已经把附件摘掉，重取会话时也看不到它。 */
  const [removed, setRemoved] = useState<Record<number, true>>({});
  const [videoErrors, setVideoErrors] = useState<Record<number, true>>({});
  const videoRefs = useRef<Record<number, HTMLVideoElement | null>>({});
  const [target, setTarget] = useState<{ index: number; name: string } | null>(null);
  const [previewTarget, setPreviewTarget] = useState<ThreadAttachment | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isBot = variant === 'bot';
  const canDelete = Boolean(deletable && conversationId && entryId);
  const rows = (attachments ?? [])
    .map((att, index) => ({ att, index }))
    .filter(({ index }) => !removed[index]);
  const imageRows = rows.filter(({ att }) => att.kind === 'image' && att.url);
  // 「下载」胶囊统一走主题品牌填充与反色文字 token（静置 --accent-brand-fill on --accent-brand-soft，
  // 悬停 --accent-brand-fg on --accent-brand-fill），所有预设浅/深均保证 WCAG AA >= 4.5:1。
  const downloadPillClass = isBot
    ? 'inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand-soft)] px-2 py-1 text-[11px] sm:px-2.5 font-semibold text-[var(--accent-brand-fill)] transition-colors group-hover/download:bg-[var(--accent-brand-fill)] group-hover/download:text-[var(--accent-brand-fg)]'
    : 'inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors group-hover/download:text-[var(--text-primary)]';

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
      setError(err instanceof Error ? err.message : t('chat.attach.deleteFailed'));
    } finally {
      setBusy(false);
      setTarget(null);
    }
  };

  // 缩略图右上角的圆钮共用一个底座：黑底白图标 + backdrop-blur，无 hover 设备常显、桌面端悬浮才出现。
  // 显隐按输入设备能力（`@media (hover: hover)`）而不是视口断点：≥640px 的触屏（横屏手机 / 平板）
  // 以前会「透明但仍可点」。`after:-inset-1` 在视觉 24px 不变的前提下把命中区扩到约 32px。
  const imageActionClass =
    'relative flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-white/90 border border-white/20 backdrop-blur-xs shadow-xs transition-colors cursor-pointer after:absolute after:-inset-1 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100';

  const imageDownloadButton = (index: number, name: string, url: string) => (
    <Hint label={t('chat.attach.downloadAria', { name })}>
      <a
        href={attachmentDownloadHref(url, name)}
        download={name}
        data-attachment-download={index}
        aria-label={t('chat.attach.downloadAria', { name })}
        onClick={(event) => event.stopPropagation()}
        className={`${imageActionClass} hover:bg-[var(--accent-brand)] hover:border-[var(--accent-brand)] hover:text-[var(--accent-brand-fg)]`}
      >
        <Download className="w-3 h-3" />
      </a>
    </Hint>
  );

  const imageDeleteButton = (index: number, name: string) => (
    <Hint label={t('chat.attach.deleteAria', { name })}>
      <button
        type="button"
        data-attachment-delete={index}
        aria-label={t('chat.attach.deleteAria', { name })}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          setTarget({ index, name });
        }}
        className={`${imageActionClass} hover:bg-rose-600 hover:border-rose-500 hover:text-white`}
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </Hint>
  );

  if (rows.length === 0 && !error) return null;

  return (
    <div className={`min-w-0 max-w-full ${className}`.trim()}>
      <ul
        className={`flex flex-wrap gap-2.5 min-w-0 max-w-full ${align === 'end' ? 'justify-end' : 'justify-start'}`}
        data-attachment-list={rows.length}
      >
        {rows.map(({ att, index }) => {
          const isImage = att.kind === 'image' && Boolean(att.url);
          if (isImage) {
            const imageIndex = imageRows.findIndex((row) => row.index === index);
            const thumbClasses =
              imageRows.length === 1
                ? 'w-36 h-36 sm:w-40 sm:h-40 object-cover block'
                : 'w-24 h-24 sm:w-28 sm:h-28 object-cover block';
            const imageFrameClass = isBot
              ? 'cursor-zoom-in block overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] shadow-sm hover:border-[var(--accent-brand)] hover:opacity-95 transition-all'
              : 'cursor-zoom-in block overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] shadow-xs hover:opacity-95 transition-opacity';
            return (
              <li key={`${att.url}-${index}`} className="group relative shrink-0 min-w-0 max-w-full">
                <Hint label={t('chat.attach.zoomTitle')}>
                  <button
                    type="button"
                    onClick={() => {
                      if (imageIndex >= 0 && onOpenLightbox) {
                        onOpenLightbox({ entryId, images: imageRows.map((row) => row.att), index: imageIndex });
                      }
                    }}
                    className={imageFrameClass}
                    aria-label={t('chat.attach.viewImageAria', { name: att.name })}
                  >
                    <img
                      src={att.url!}
                      alt={att.name}
                      className={thumbClasses}
                      loading="lazy"
                    />
                  </button>
                </Hint>
                <span className="absolute right-1.5 top-1.5 flex items-center gap-2">
                  {imageDownloadButton(index, att.name, att.url!)}
                  {canDelete && imageDeleteButton(index, att.name)}
                </span>
              </li>
            );
          }

          const isVideo =
            (att.kind === 'video' || (att.kind !== 'text' && previewKindFor(att.name) === 'video')) && Boolean(att.url);
          if (isVideo) {
            const { Icon, badgeClass } = visualFor(att.name, isBot);
            const ext = extensionOf(att.name);
            const size = formatAttachmentSize(att.bytes);
            const metaLabel = [ext ? ext.toUpperCase() : '', size].filter(Boolean).join(' · ') || t('chat.attach.video');
            const videoCardClass = isBot
              ? 'overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] border-l-[3px] border-l-[var(--accent-brand)] bg-[var(--bg-elevated)] shadow-sm'
              : 'overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-xs';
            const hasVideoError = videoErrors[index] === true;
            return (
              <li key={`${att.url}-${index}`} className="group relative w-full min-w-0 max-w-full sm:max-w-[420px]">
                <div className={videoCardClass} data-attachment-variant={isBot ? 'bot' : 'default'} data-attachment-video={att.name}>
                  <div className="relative bg-black">
                    {hasVideoError ? (
                      <div className="flex min-h-[120px] flex-col items-center justify-center gap-1.5 bg-[var(--bg-surface-2)] px-4 py-5 text-center">
                        <AlertTriangle className="h-5 w-5 text-amber-500" />
                        <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                          {t('chat.attach.videoUnsupported')}
                        </p>
                      </div>
                    ) : (
                      <video
                        ref={(el) => {
                          videoRefs.current[index] = el;
                        }}
                        src={att.url!}
                        controls
                        playsInline
                        preload="metadata"
                        aria-label={t('chat.attach.videoAria', { name: att.name })}
                        onError={() => setVideoErrors((prev) => ({ ...prev, [index]: true }))}
                        className="block w-full max-h-[260px] object-contain bg-black"
                      />
                    )}
                  </div>
                  <div className="flex items-stretch border-t border-[var(--border-subtle)]">
                    <a
                      href={attachmentDownloadHref(att.url, att.name)}
                      download={att.name}
                      data-attachment-file={att.name}
                      className="group/download flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                      title={t('chat.attach.downloadAria', { name: att.name })}
                    >
                      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border ${badgeClass}`}>
                        <Icon className="w-3.5 h-3.5" />
                      </span>
                      <span className="min-w-0 flex flex-1 flex-col leading-tight">
                        <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">{att.name}</span>
                        <span className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)] tabular-nums">{metaLabel}</span>
                      </span>
                      <span className={downloadPillClass}>
                        <Download className="w-3.5 h-3.5 shrink-0" />
                        <span className="hidden sm:inline">{t('chat.attach.download')}</span>
                      </span>
                    </a>
                    <Hint label={t('chat.attach.previewZoomAria', { name: att.name })}>
                      <button
                        type="button"
                        data-attachment-preview={att.name}
                        aria-label={t('chat.attach.previewAria', { name: att.name })}
                        onClick={() => {
                          videoRefs.current[index]?.pause();
                          setPreviewTarget(att);
                        }}
                        className="flex min-w-11 shrink-0 items-center justify-center gap-1 border-l border-[var(--border-subtle)] px-2.5 text-[11.5px] sm:px-3 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)]"
                      >
                        <Maximize2 className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">{t('chat.attach.preview')}</span>
                      </button>
                    </Hint>
                    {canDelete && (
                      <Hint label={t('chat.attach.deleteAria', { name: att.name })}>
                        <button
                          type="button"
                          data-attachment-delete={index}
                          aria-label={t('chat.attach.deleteAria', { name: att.name })}
                          onClick={(event) => {
                            event.stopPropagation();
                            event.preventDefault();
                            setTarget({ index, name: att.name });
                          }}
                          className="flex shrink-0 items-center justify-center border-l border-[var(--border-subtle)] min-w-11 px-3 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)]"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </Hint>
                    )}
                  </div>
                </div>
              </li>
            );
          }

          const { Icon, badgeClass } = visualFor(att.name, isBot);
          const ext = extensionOf(att.name);
          const size = formatAttachmentSize(att.bytes);
          const metaLabel = [ext ? ext.toUpperCase() : '', size].filter(Boolean).join(' · ') || t('chat.attach.file');
          const canPreview = Boolean(att.url && previewKindFor(att.name) !== null);
          const hasDownloadUrl = Boolean(att.url);
          const cardClass = isBot
            ? 'flex items-stretch overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-subtle)] border-l-[3px] border-l-[var(--accent-brand)] bg-[var(--bg-elevated)] shadow-sm transition-colors hover:border-y-[var(--border-strong)] hover:border-r-[var(--border-strong)]'
            : 'flex items-stretch overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-xs transition-colors hover:border-[var(--border-strong)]';

          // 非图片：类型色标 + 文件名/元信息 + 显眼下载动作；可预览与删除按钮内嵌右侧分段栏，避免悬浮圆钮压边。
          // 移动端（`sm:` 以下）三块动作区只留图标：文字标签占掉的宽度本来会把 `flex-1` 的文件名压成「PLA…」，
          // 图标态靠 `aria-label` / `title` 与 `min-w-11` 保住可读性与 44px 点击区；`sm:` 以上文案与间距照旧。
          // `sm:` 是视口断点不是容器断点：260px 的 min-width 在窄容器（侧栏 / 窄消息列）里会压过 max-w-full 横向溢出，
          // 所以下限只给到 200px。
          return (
            <li key={`${att.url}-${index}`} className="group relative min-w-0 max-w-full sm:min-w-[200px] sm:max-w-[420px]">
              <div className={cardClass} data-attachment-variant={isBot ? 'bot' : 'default'}>
                <a
                  href={attachmentDownloadHref(att.url, att.name)}
                  download={att.name}
                  data-attachment-file={att.name}
                  className="group/download flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 sm:gap-3 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
                  title={t('chat.attach.downloadAria', { name: att.name })}
                >
                  <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border sm:h-9 sm:w-9 ${badgeClass}`}>
                    <Icon className="w-4 h-4" />
                  </span>
                  <span className="min-w-0 flex flex-1 flex-col leading-tight">
                    <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">{att.name}</span>
                    <span className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)] tabular-nums">{metaLabel}</span>
                  </span>
                  {hasDownloadUrl && (
                    <span className={downloadPillClass}>
                      <Download className="w-3.5 h-3.5 shrink-0" />
                      <span className="hidden sm:inline">{t('chat.attach.download')}</span>
                    </span>
                  )}
                </a>
                {canPreview && (
                  <Hint label={t('chat.attach.previewAria', { name: att.name })}>
                    <button
                      type="button"
                      data-attachment-preview={att.name}
                      aria-label={t('chat.attach.previewAria', { name: att.name })}
                      onClick={() => setPreviewTarget(att)}
                      className="flex min-w-11 shrink-0 items-center justify-center gap-1 border-l border-[var(--border-subtle)] px-2.5 text-[11.5px] sm:px-3 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)]"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">{t('chat.attach.preview')}</span>
                    </button>
                  </Hint>
                )}
                {canDelete && (
                  <Hint label={t('chat.attach.deleteAria', { name: att.name })}>
                    <button
                      type="button"
                      data-attachment-delete={index}
                      aria-label={t('chat.attach.deleteAria', { name: att.name })}
                      onClick={(event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        setTarget({ index, name: att.name });
                      }}
                      className="flex shrink-0 items-center justify-center border-l border-[var(--border-subtle)] min-w-11 px-3 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-brand)]"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </Hint>
                )}
              </div>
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
        title={t('chat.attach.deleteTitle')}
        description={
          <>
            {t('chat.attach.deleteDescBefore')}<span className="font-medium text-[var(--text-primary)]">{target?.name}</span>{t('chat.attach.deleteDescAfter')}
          </>
        }
        confirmText={busy ? t('chat.attach.deleting') : t('chat.attach.deleteBtn')}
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
