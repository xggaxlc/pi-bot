import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Code2, Copy, Download, Eye, Loader2 } from 'lucide-react';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { attachmentDownloadHref } from '../../lib/attachments';

export type PreviewKind = 'html' | 'svg' | 'json' | 'text';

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

/** 预览内容大小上限（1 MB），避免大文件把浏览器渲染线程卡死。 */
export const MAX_PREVIEW_BYTES = 1 * 1024 * 1024;

const TEXT_PREVIEW_EXTS = [
  'txt', 'md', 'markdown', 'jsonl', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'toml', 'log',
  'diff', 'patch', 'py', 'ts', 'tsx', 'js', 'jsx', 'go', 'rs', 'java', 'c', 'h', 'cpp',
  'hpp', 'sql', 'css', 'sh', 'bash', 'zsh', 'ini', 'env',
] as const;

const PREVIEW_EXT_KIND = new Map<string, PreviewKind>([
  ['html', 'html'],
  ['htm', 'html'],
  ['svg', 'svg'],
  ['json', 'json'],
  ...TEXT_PREVIEW_EXTS.map((ext): [string, PreviewKind] => [ext, 'text']),
]);

const KIND_LABELS: Record<PreviewKind, string> = {
  html: 'HTML 沙盒预览',
  svg: 'SVG 沙盒预览',
  json: 'JSON 格式化预览',
  text: '文本预览',
};

/** 根据文件名扩展名判断预览类型；图片和二进制文档返回 `null`。 */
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

/** 与 `src/outbound-files.ts` 的 `formatBytes` 保持一致（字节 → 可读大小）。 */
export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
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
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const name = attachment?.name ?? '';
  const url = attachment?.url;
  const bytes = attachment?.bytes;
  const kind = attachment ? previewKindFor(name) : null;
  const tooLarge = typeof bytes === 'number' && bytes > MAX_PREVIEW_BYTES;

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
    setCopied(false);

    if (initialContent !== undefined || kind === null || !url || tooLarge) {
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
  }, [open, attachment, url, kind, tooLarge, initialContent]);

  if (!attachment) return null;

  let effectiveState: LoadState;
  if (kind === null) {
    effectiveState = { status: 'error', message: '暂不支持在线预览此文件类型，请下载后查看。' };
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
  const hasSandboxToggle = effectiveState.status === 'ready' && (kind === 'html' || kind === 'svg');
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
        hasSandboxToggle ? (
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2">
            <SegmentedControl<ViewTab>
              size="xs"
              aria-label="预览模式"
              value={viewTab}
              onChange={setViewTab}
              options={VIEW_MODE_OPTIONS}
            />
            <span className="text-[11px] text-[var(--text-muted)]">
              {kind === 'svg' ? '脚本已禁用（沙盒隔离）' : '沙盒隔离渲染'}
            </span>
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
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </Button>
          )}
          {url && (
            <a
              href={attachmentDownloadHref(url, attachment.name)}
              download={attachment.name}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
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
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>下载文件</span>
            </a>
          )}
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
        (kind === 'json' || kind === 'text' || ((kind === 'html' || kind === 'svg') && viewTab === 'source')) && (
          <pre className="max-h-[65vh] overflow-auto select-text whitespace-pre-wrap break-words rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
            {kind === 'json' ? formatJsonPreview(effectiveState.content) : effectiveState.content}
          </pre>
        )}
    </DialogShell>
  );
};
