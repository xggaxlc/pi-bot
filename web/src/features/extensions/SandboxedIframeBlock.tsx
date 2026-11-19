import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ExtensionActionPayload } from '../../types';
import {
  buildSandboxedSrcdoc,
  clampIframeHeight,
  IFRAME_SANDBOX_ATTR,
  MAX_IFRAME_HTML_BYTES,
  parseIframeMessage,
  readDocumentThemeSnapshot,
} from '../../lib/sandboxedIframe';

export interface SandboxedIframeBlockProps {
  id: string;
  title?: string;
  html: string;
  height?: number;
  data?: Record<string, unknown>;
  disabled?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}

function makeChannelNonce(reactId: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return `ch_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  return `ch_${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

/**
 * Sandboxed single-file `srcdoc` `<iframe>` fallback slot for advanced extension widgets.
 *
 * Security invariants:
 * - `sandbox="allow-scripts allow-forms"` (NO `allow-same-origin`, NO top navigation, NO popups)
 * - Strict inline CSP (`default-src 'none'; connect-src 'none'; form-action 'none'`)
 * - Pure `postMessage` bridge authenticated by `event.source === iframe.contentWindow` + random channel nonce
 * - Live light/dark theme & host CSS custom properties sync.
 */
export const SandboxedIframeBlock: React.FC<SandboxedIframeBlockProps> = ({
  id,
  title,
  html,
  height: initialHeight,
  data,
  disabled = false,
  onAction,
}) => {
  const reactId = useId();
  const channelRef = useRef<string | null>(null);
  if (channelRef.current === null) {
    channelRef.current = makeChannelNonce(reactId);
  }
  const channel = channelRef.current;

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number>(() => clampIframeHeight(initialHeight));
  const [ready, setReady] = useState(false);

  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    setHeight(clampIframeHeight(initialHeight));
  }, [initialHeight]);

  const initialThemeRef = useRef(readDocumentThemeSnapshot());

  const oversize = typeof html !== 'string' || html.length === 0 || html.length > MAX_IFRAME_HTML_BYTES;

  const srcdoc = useMemo(() => {
    if (oversize) return '';
    return buildSandboxedSrcdoc({
      html,
      channel,
      theme: initialThemeRef.current.theme,
      cssVars: initialThemeRef.current.cssVars,
    });
  }, [html, channel, oversize]);

  // Listen for channel-authenticated postMessage events from this exact iframe instance.
  useEffect(() => {
    if (oversize || typeof window === 'undefined') return;
    const handleMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const parsed = parseIframeMessage(event.data, channel);
      if (!parsed) return;

      if (parsed.type === 'pi-bot:ready') {
        setReady(true);
        const snap = readDocumentThemeSnapshot();
        win.postMessage(
          {
            type: 'pi-bot:init',
            channel,
            widgetId: id,
            theme: snap.theme,
            cssVars: snap.cssVars,
            data: dataRef.current ?? null,
            disabled: disabledRef.current,
          },
          '*',
        );
      } else if (parsed.type === 'pi-bot:resize') {
        setHeight(parsed.height);
      } else if (parsed.type === 'pi-bot:action') {
        if (disabledRef.current || !onActionRef.current) return;
        void onActionRef.current(parsed.payload);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [channel, id, oversize]);

  // Push reactive `data` / `disabled` updates once the iframe bridge signals ready.
  useEffect(() => {
    if (!ready || oversize) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: 'pi-bot:update',
        channel,
        data: data ?? null,
        disabled,
      },
      '*',
    );
  }, [ready, oversize, channel, data, disabled]);

  // Observe host light/dark mode & CSS variable mutations and sync into the iframe.
  useEffect(() => {
    if (oversize || typeof document === 'undefined' || typeof window === 'undefined') return;
    const pushTheme = () => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const snap = readDocumentThemeSnapshot();
      win.postMessage(
        {
          type: 'pi-bot:theme',
          channel,
          theme: snap.theme,
          cssVars: snap.cssVars,
        },
        '*',
      );
    };

    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => pushTheme())
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    });

    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener?.('change', pushTheme);

    return () => {
      observer?.disconnect();
      media?.removeEventListener?.('change', pushTheme);
    };
  }, [channel, oversize]);

  if (oversize) {
    return (
      <div
        data-ext-iframe-error={id}
        className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-300"
      >
        自定义 HTML 视图为空或超过 128 KiB 上限，已拦截加载。
      </div>
    );
  }

  return (
    <div
      data-ext-iframe-wrap={id}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
    >
      <iframe
        ref={iframeRef}
        title={title || `扩展自定义视图 ${id}`}
        sandbox={IFRAME_SANDBOX_ATTR}
        srcDoc={srcdoc}
        referrerPolicy="no-referrer"
        data-ext-iframe={id}
        style={{ height: `${height}px` }}
        className="w-full block border-0 bg-transparent"
      />
    </div>
  );
};
