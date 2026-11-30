import React, { Suspense, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Code2, Copy, Download, Eye, Loader2 } from 'lucide-react';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { attachmentDownloadHref } from '../../lib/attachments';
import { MessageRenderer } from './MessageRenderer';

export type PreviewKind = 'html' | 'svg' | 'markdown' | 'video' | 'json' | 'text';

export interface PreviewAttachment {
  name: string;
  url?: string;
  bytes?: number;
}

export interface FilePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  attachment: PreviewAttachment | null;
  /** 仅用于测试或已有文本内容的场景，提供时跳过 fetch。 */
  initialContent?: string;
}

/** 文本类预览内容大小上限（1 MB），避免大文件把浏览器渲染线程卡死；视频走流式播放不受此限。 */
export const MAX_PREVIEW_BYTES = 1 * 1024 * 1024;

export const VIDEO_PREVIEW_EXTS = ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'avi'] as const;

const TEXT_PREVIEW_EXTS = [
  'txt', 'jsonl', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'toml', 'log',
  'diff', 'patch', 'py', 'ts', 'tsx', 'js', 'jsx', 'go', 'rs', 'java', 'c', 'h', 'cpp',
  'hpp', 'sql', 'css', 'sh', 'bash', 'zsh', 'ini', 'env',
] as const;

const PREVIEW_EXT_KIND = new Map<string, PreviewKind>([
  ['html', 'html'],
  ['htm', 'html'],
  ['svg', 'svg'],
  ['md', 'markdown'],
  ['markdown', 'markdown'],
  ['json', 'json'],
  ...VIDEO_PREVIEW_EXTS.map((ext): [string, PreviewKind] => [ext, 'video']),
  ...TEXT_PREVIEW_EXTS.map((ext): [string, PreviewKind] => [ext, 'text']),
]);

const KIND_LABELS: Record<PreviewKind, string> = {
  html: 'HTML 沙盒预览',
  svg: 'SVG 沙盒预览',
  markdown: 'Markdown 渲染预览',
  video: '视频预览',
  json: 'JSON 格式化预览',
  text: '文本预览',
};

/** 根据文件名扩展名判断预览类型；图片和不支持在线预览的二进制文档返回 `null`。 */
export function previewKindFor(name: string): PreviewKind | null {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return PREVIEW_EXT_KIND.get(ext) ?? null;
}

/** 将 SVG 包裹在居中的浅色棋盘格文档里，配合 `sandbox=""` 禁用脚本后安全渲染。 */
export function wrapSvgDocument(svg: string): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8" />',
    '<style>',
    'html, body { margin: 0; padding: 0; width: 100%; height: 100%; }',
    'body {',
    '  display: flex;',
    '  align-items: center;',
    '  justify-content: center;',
    '  min-height: 100%;',
    '  padding: 16px;',
    '  box-sizing: border-box;',
    '  background-color: #f8fafc;',
    '  background-image:',
    '    linear-gradient(45deg, #e2e8f0 25%, transparent 25%),',
    '    linear-gradient(-45deg, #e2e8f0 25%, transparent 25%),',
    '    linear-gradient(45deg, transparent 75%, #e2e8f0 75%),',
    '    linear-gradient(-45deg, transparent 75%, #e2e8f0 75%);',
    '  background-size: 16px 16px;',
    '  background-position: 0 0, 0 8px, 8px -8px, -8px 0;',
    '}',
    'svg { max-width: 100%; max-height: 100%; height: auto; display: block; }',
    '</style>',
    '</head>',
    `<body>${svg}</body>`,
    '</html>',
  ].join('\n');
}

/** 合法 JSON 做 2 空格缩进美化；解析失败时回退原文本。 */
export function formatJsonPreview(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** 与 `src/media/outbound-specs.ts` 的 `formatBytes` 保持一致（字节 → 可读大小）。 */
export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 102.4)) / 10} GB`;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length;
}

type ViewTab = 'preview' | 'source';
type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; content: string }
  | { status: 'video' }
  | { status: 'error'; message: string };

const VIEW_MODE_OPTIONS: ReadonlyArray<{ value: ViewTab; label: string; icon: React.ReactNode }> = [
  { value: 'preview', label: '效果预览', icon: <Eye className="w-3 h-3" /> },
  { value: 'source', label: '源码', icon: <Code2 className="w-3 h-3" /> },
];

export const FilePreviewDialog: React.FC<FilePreviewDialogProps> = ({
  open,
  onOpenChange,
  attachment,
  initialContent,
}) => {
  const [viewTab, setViewTab] = useState<ViewTab>('preview');
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' });
  const [videoError, setVideoError] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const name = attachment?.name ?? '';
  const url = attachment?.url;
  const bytes = attachment?.bytes;
  const kind = attachment ? previewKindFor(name) : null;
  const isVideo = kind === 'video';
  const tooLarge = !isVideo && typeof bytes === 'number' && bytes > MAX_PREVIEW_BYTES;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open || !attachment) return;
    setViewTab('preview');
    setVideoError(false);
    setCopied(false);

    if (isVideo || initialContent !== undefined || kind === null || !url || tooLarge) {
      return;
    }

    const controller = new AbortController();
    setLoadState({ status: 'loading' });

    void (async () => {
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`加载预览失败（HTTP ${res.status}）`);
        }
        const contentLengthHeader = res.headers.get('content-length');
        if (contentLengthHeader) {
          const declared = Number(contentLengthHeader);
          if (Number.isFinite(declared) && declared > MAX_PREVIEW_BYTES) {
            void res.body?.cancel();
            throw new Error(`文件过大（${formatAttachmentSize(declared)}），超过 1 MB 在线预览上限，请直接下载查看。`);
          }
        }
        const text = await res.text();
        if (utf8ByteLength(text) > MAX_PREVIEW_BYTES) {
          throw new Error('文件内容超过 1 MB 在线预览上限，请直接下载查看。');
        }
        if (!controller.signal.aborted) {
          setLoadState({ status: 'ready', content: text });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error && err.message ? err.message : '无法加载文件内容，请下载后查看。';
        setLoadState({ status: 'error', message });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [open, attachment, url, kind, isVideo, tooLarge, initialContent]);

  if (!attachment) return null;

  let effectiveState: LoadState;
  if (kind === null) {
    effectiveState = { status: 'error', message: '暂不支持在线预览此文件类型，请下载后查看。' };
  } else if (isVideo) {
    if (!url) {
      effectiveState = { status: 'error', message: '文件链接不可用。' };
    } else if (videoError) {
      effectiveState = { status: 'error', message: '当前浏览器暂不支持直接播放此视频格式，请下载后观看。' };
    } else {
      effectiveState = { status: 'video' };
    }
  } else if (initialContent !== undefined) {
    effectiveState = { status: 'ready', content: initialContent };
  } else if (!url) {
    effectiveState = { status: 'error', message: '文件链接不可用。' };
  } else if (tooLarge) {
    effectiveState = {
      status: 'error',
      message: `文件过大（${formatAttachmentSize(bytes)}），超过 1 MB 在线预览上限，请直接下载查看。`,
    };
  } else {
    effectiveState = loadState;
  }

  const readyContent = effectiveState.status === 'ready' ? effectiveState.content : null;
  const hasViewToggle = effectiveState.status === 'ready' && (kind === 'html' || kind === 'svg' || kind === 'markdown');
  const viewToggleHint =
    kind === 'svg'
      ? '脚本已禁用（沙盒隔离）'
      : kind === 'html'
        ? '沙盒隔离渲染'
        : '支持 GFM 表格与代码高亮';
  const sizeText = formatAttachmentSize(bytes);
  const subtitle = [sizeText, kind ? KIND_LABELS[kind] : null].filter(Boolean).join(' · ');

  const handleCopy = async () => {
    if (readyContent === null) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(readyContent);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = readyContent;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch (err) {
      console.error('Failed to copy preview content:', err);
    }
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={<span className="block truncate">{attachment.name}</span>}
      description={subtitle || undefined}
      maxWidthClassName="max-w-[56rem]"
      contentClassName="w-[min(94vw,56rem)]"
      subheader={
        hasViewToggle ? (
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2">
            <SegmentedControl<ViewTab>
              size="xs"
              aria-label="预览模式"
              value={viewTab}
              onChange={setViewTab}
              options={VIEW_MODE_OPTIONS}
            />
            <span className="text-[11px] text-[var(--text-muted)]">{viewToggleHint}</span>
          </div>
        ) : undefined
      }
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          {readyContent !== null && (
            <Button variant="secondary" size="sm" onClick={handleCopy}>
              {copied ? <Check className="w-3.5 h-3.5 text-[var(--accent-brand-fill,var(--accent-brand))]" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </Button>
          )}
          {url && (
            <a
              href={attachmentDownloadHref(url, attachment.name)}
              download={attachment.name}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>下载</span>
            </a>
          )}
        </div>
      }
    >
      {effectiveState.status === 'loading' && (
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
          <span>正在加载预览…</span>
        </div>
      )}

      {effectiveState.status === 'error' && (
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-6 py-8 text-center">
          <AlertTriangle className="h-6 w-6 text-amber-500" />
          <p className="max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">{effectiveState.message}</p>
          {url && (
            <a
              href={attachmentDownloadHref(url, attachment.name)}
              download={attachment.name}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>下载文件</span>
            </a>
          )}
        </div>
      )}

      {effectiveState.status === 'video' && url && (
        <div
          data-video-preview=""
          className="flex items-center justify-center overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-black"
        >
          <video
            key={url}
            src={url}
            controls
            playsInline
            preload="metadata"
            aria-label={`预览视频 ${attachment.name}`}
            onError={() => setVideoError(true)}
            className="w-full max-h-[70vh] object-contain"
          />
        </div>
      )}

      {effectiveState.status === 'ready' && kind === 'markdown' && viewTab === 'preview' && (
        <div
          data-markdown-preview=""
          className="max-h-[65vh] overflow-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4"
        >
          <ErrorBoundary title="Markdown 预览加载失败">
            <Suspense
              fallback={
                <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
                  <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
                  <span>正在加载 Markdown 渲染器…</span>
                </div>
              }
            >
              <MessageRenderer
                content={effectiveState.content}
                showThinking={false}
                parseThink={false}
              />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {effectiveState.status === 'ready' && kind === 'html' && viewTab === 'preview' && (
        <iframe
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={effectiveState.content}
          title={attachment.name}
          className="w-full h-[65vh] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-white"
        />
      )}

      {effectiveState.status === 'ready' && kind === 'svg' && viewTab === 'preview' && (
        <iframe
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={wrapSvgDocument(effectiveState.content)}
          title={attachment.name}
          className="w-full h-[65vh] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-white"
        />
      )}

      {effectiveState.status === 'ready' &&
        (kind === 'json' ||
          kind === 'text' ||
          ((kind === 'html' || kind === 'svg' || kind === 'markdown') && viewTab === 'source')) && (
          <pre className="max-h-[65vh] overflow-auto select-text whitespace-pre-wrap break-words rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
            {kind === 'json' ? formatJsonPreview(effectiveState.content) : effectiveState.content}
          </pre>
        )}
    </DialogShell>
  );
};
