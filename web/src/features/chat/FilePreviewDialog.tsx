import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Code2, Copy, Download, Eye, Loader2 } from 'lucide-react';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { attachmentDownloadHref } from '../../lib/attachments';
import { markAuthRequired } from '../../lib/auth';
import { copyText } from '../../lib/clipboard';
import { DIALOG_EXIT_MS, usePresenceValue } from '../../lib/usePresence';
import { buildPreviewHtmlSrcdoc } from './lib/sandboxedIframe';
import { MessageRenderer } from './MessageRenderer';
import { type MessageKey, t as translate, useI18n } from '../../lib/i18n';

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

const KIND_LABEL_KEYS: Record<PreviewKind, MessageKey> = {
  html: 'chat.preview.kind.html',
  svg: 'chat.preview.kind.svg',
  markdown: 'chat.preview.kind.markdown',
  video: 'chat.preview.kind.video',
  json: 'chat.preview.kind.json',
  text: 'chat.preview.kind.text',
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

/** Streams a preview response as UTF-8 text and aborts early as soon as byte size exceeds `maxBytes`. */
export async function readPreviewTextWithLimit(res: Response, maxBytes = MAX_PREVIEW_BYTES): Promise<string> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void res.body?.cancel();
      throw new Error(translate('chat.preview.tooLarge', { size: formatAttachmentSize(declared) }));
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(translate('chat.preview.contentTooLarge'));
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // reader may already be released or cancelled
      }
    }
  }
  const text = await res.text();
  if (utf8ByteLength(text) > maxBytes) {
    throw new Error(translate('chat.preview.contentTooLarge'));
  }
  return text;
}

type ViewTab = 'preview' | 'source';
type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; content: string }
  | { status: 'video' }
  | { status: 'error'; message: string };

const VIEW_MODE_OPTION_KEYS: ReadonlyArray<{ value: ViewTab; labelKey: MessageKey; icon: React.ReactNode }> = [
  { value: 'preview', labelKey: 'chat.preview.tabPreview', icon: <Eye className="w-3 h-3" /> },
  { value: 'source', labelKey: 'chat.preview.tabSource', icon: <Code2 className="w-3 h-3" /> },
];

export const FilePreviewDialog: React.FC<FilePreviewDialogProps> = ({
  open,
  onOpenChange,
  attachment,
  initialContent,
}) => {
  const { t } = useI18n();
  const [viewTab, setViewTab] = useState<ViewTab>('preview');
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' });
  const [videoError, setVideoError] = useState(false);
  const [htmlNavigatedAway, setHtmlNavigatedAway] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<number | null>(null);
  const htmlLoadCountRef = useRef(0);

  const attachmentPresence = usePresenceValue(open ? attachment : null, DIALOG_EXIT_MS);
  const retainedAttachment = attachmentPresence.value ?? null;
  const hasAttachment = Boolean(retainedAttachment);
  const name = retainedAttachment?.name ?? '';
  const url = retainedAttachment?.url;
  const bytes = retainedAttachment?.bytes;
  const kind = retainedAttachment ? previewKindFor(name) : null;
  const isVideo = kind === 'video';
  const tooLarge = !isVideo && typeof bytes === 'number' && bytes > MAX_PREVIEW_BYTES;
  const loadedContent = initialContent !== undefined ? initialContent : loadState.status === 'ready' ? loadState.content : null;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    htmlLoadCountRef.current = 0;
    setHtmlNavigatedAway(false);
  }, [open, url, viewTab, loadedContent]);

  const previewHtmlSrcdoc = useMemo(
    () => (loadedContent !== null && kind === 'html' ? buildPreviewHtmlSrcdoc(loadedContent) : ''),
    [loadedContent, kind],
  );

  useEffect(() => {
    if (!open || !hasAttachment) return;
    setViewTab('preview');
    setVideoError(false);
    setCopyState('idle');

    if (isVideo || initialContent !== undefined || kind === null || !url || tooLarge) {
      return;
    }

    const controller = new AbortController();
    setLoadState({ status: 'loading' });

    void (async () => {
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          if (res.status === 401) {
            const body = await res.json().catch(() => null);
            if ((body as { code?: unknown } | null)?.code === 'unauthorized') {
              markAuthRequired();
            }
          }
          throw new Error(translate('chat.preview.httpError', { status: res.status }));
        }
        const text = await readPreviewTextWithLimit(res, MAX_PREVIEW_BYTES);
        if (!controller.signal.aborted) {
          setLoadState({ status: 'ready', content: text });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error && err.message ? err.message : translate('chat.preview.loadFailed');
        setLoadState({ status: 'error', message });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [open, hasAttachment, url, kind, isVideo, tooLarge, initialContent]);

  if (!attachmentPresence.present || !retainedAttachment) return null;

  let effectiveState: LoadState;
  if (kind === null) {
    effectiveState = { status: 'error', message: t('chat.preview.unsupported') };
  } else if (isVideo) {
    if (!url) {
      effectiveState = { status: 'error', message: t('chat.preview.linkUnavailable') };
    } else if (videoError) {
      effectiveState = { status: 'error', message: t('chat.attach.videoUnsupported') };
    } else {
      effectiveState = { status: 'video' };
    }
  } else if (initialContent !== undefined) {
    effectiveState = { status: 'ready', content: initialContent };
  } else if (!url) {
    effectiveState = { status: 'error', message: t('chat.preview.linkUnavailable') };
  } else if (tooLarge) {
    effectiveState = {
      status: 'error',
      message: t('chat.preview.tooLarge', { size: formatAttachmentSize(bytes) }),
    };
  } else {
    effectiveState = loadState;
  }

  const readyContent = effectiveState.status === 'ready' ? effectiveState.content : null;
  const hasViewToggle = effectiveState.status === 'ready' && (kind === 'html' || kind === 'svg' || kind === 'markdown');
  const viewToggleHint =
    kind === 'svg'
      ? t('chat.preview.hintSvg')
      : kind === 'html'
        ? t('chat.preview.hintHtml')
        : t('chat.preview.hintMd');
  const sizeText = formatAttachmentSize(bytes);
  const subtitle = [sizeText, kind ? t(KIND_LABEL_KEYS[kind]) : null].filter(Boolean).join(' · ');

  /**
   * 复制正文。**只报真实结果**：剪贴板写不进去（局域网 http 的非安全上下文、权限被拒、
   * execCommand 返回 false）时按钮显示「复制失败」并把原因摊在 footer 上，不再假装成功。
   */
  const handleCopy = async () => {
    if (readyContent === null) return;
    const ok = await copyText(readyContent);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopyState(ok ? 'copied' : 'failed');
    copyTimerRef.current = window.setTimeout(
      () => {
        setCopyState('idle');
        copyTimerRef.current = null;
      },
      ok ? 2000 : 5000,
    );
  };

  return (
    <DialogShell
      open={attachmentPresence.visible}
      onOpenChange={onOpenChange}
      mobileSheet
      title={<span className="block truncate">{retainedAttachment.name}</span>}
      description={subtitle || undefined}
      maxWidthClassName="max-w-[56rem]"
      contentClassName="w-[min(94vw,56rem)]"
      subheader={
        hasViewToggle ? (
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2">
            <SegmentedControl<ViewTab>
              size="xs"
              aria-label={t('chat.preview.modeAria')}
              value={viewTab}
              onChange={setViewTab}
              options={VIEW_MODE_OPTION_KEYS.map((o) => ({ value: o.value, label: t(o.labelKey), icon: o.icon }))}
            />
            <span className="text-[11px] text-[var(--text-muted)]">{viewToggleHint}</span>
          </div>
        ) : undefined
      }
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {copyState === 'failed' && (
            <span className="mr-auto text-[11px] text-amber-600 dark:text-amber-400">
              {t('chat.preview.copyFailedHint')}
            </span>
          )}
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('chat.preview.close')}
          </Button>
          {readyContent !== null && (
            <Button
              variant="secondary"
              size="sm"
              onClick={handleCopy}
              title={copyState === 'failed' ? t('chat.preview.copyFailedHint') : undefined}
            >
              {copyState === 'copied' ? (
                <Check className="w-3.5 h-3.5 text-[var(--accent-brand-fill,var(--accent-brand))]" />
              ) : copyState === 'failed' ? (
                <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span>
                {copyState === 'copied'
                  ? t('chat.preview.copied')
                  : copyState === 'failed'
                    ? t('chat.preview.copyFailed')
                    : t('chat.preview.copy')}
              </span>
            </Button>
          )}
          {url && (
            <a
              href={attachmentDownloadHref(url, name)}
              download={name}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('chat.attach.download')}</span>
            </a>
          )}
        </div>
      }
    >
      {effectiveState.status === 'loading' && (
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
          <span>{t('chat.preview.loading')}</span>
        </div>
      )}

      {effectiveState.status === 'error' && (
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-6 py-8 text-center">
          <AlertTriangle className="h-6 w-6 text-amber-500" />
          <p className="max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">{effectiveState.message}</p>
          {url && (
            <a
              href={attachmentDownloadHref(url, name)}
              download={name}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-fill,var(--accent-brand))] px-3 text-xs font-medium text-[var(--accent-brand-fg)] shadow-xs hover:brightness-110 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('chat.preview.downloadFile')}</span>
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
            aria-label={t('chat.preview.videoAria', { name: name })}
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
          <ErrorBoundary title="chat.preview.mdFailed">
            <Suspense
              fallback={
                <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
                  <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
                  <span>{t('chat.preview.mdLoading')}</span>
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

      {effectiveState.status === 'ready' && kind === 'html' && viewTab === 'preview' &&
        (htmlNavigatedAway ? (
          <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-6 py-8 text-center">
            <AlertTriangle className="h-6 w-6 text-amber-500" />
            <p className="max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">
              {t('ws.ext.iframeBlockedNav')}
            </p>
          </div>
        ) : (
          <iframe
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={previewHtmlSrcdoc}
            title={name}
            onLoad={() => {
              htmlLoadCountRef.current += 1;
              if (htmlLoadCountRef.current > 1) {
                setHtmlNavigatedAway(true);
              }
            }}
            className="w-full h-[65vh] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-white"
          />
        ))}

      {effectiveState.status === 'ready' && kind === 'svg' && viewTab === 'preview' && (
        <iframe
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={wrapSvgDocument(effectiveState.content)}
          title={name}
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
