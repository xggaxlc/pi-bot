import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ExtensionActionPayload } from '../../types';
import {
  buildSandboxedSrcdoc,
  clampIframeHeight,
  IFRAME_SANDBOX_ATTR,
  MAX_IFRAME_HTML_BYTES,
  parseIframeMessage,
  readDocumentThemeSnapshot,
  utf8ByteLength,
  type IframeThemeSnapshot,
} from '../../lib/sandboxedIframe';
import { useI18n } from '../../lib/i18n';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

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
  if (typeof window !== 'undefined' && typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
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
 * - Pure `postMessage` bridge authenticated by `event.source === iframe.contentWindow`, `event.origin === 'null'`, + random channel nonce
 * - Unmounts and alerts if the sandboxed iframe ever navigates away from its initial `srcdoc`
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
  const { t } = useI18n();
  const [height, setHeight] = useState<number>(() => clampIframeHeight(initialHeight));
  const [ready, setReady] = useState(false);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const readyRef = useRef(false);
  const loadCountRef = useRef(0);

  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    setHeight(clampIframeHeight(initialHeight));
  }, [initialHeight]);

  const initialThemeRef = useRef<IframeThemeSnapshot | null>(null);
  if (initialThemeRef.current === null) {
    initialThemeRef.current = readDocumentThemeSnapshot();
  }

  const oversize =
    typeof html !== 'string' || html.length === 0 || utf8ByteLength(html) > MAX_IFRAME_HTML_BYTES;

  const srcdoc = useMemo(() => {
    if (oversize) return '';
    return buildSandboxedSrcdoc({
      html,
      channel,
      theme: initialThemeRef.current!.theme,
      cssVars: initialThemeRef.current!.cssVars,
    });
  }, [html, channel, oversize]);

  // Reset handshake and navigation counter whenever the rendered srcdoc changes.
  useIsomorphicLayoutEffect(() => {
    readyRef.current = false;
    loadCountRef.current = 0;
    setReady(false);
    setNavigatedAway(false);
  }, [srcdoc]);

  const sendInit = useCallback(
    (win: Window) => {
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
    },
    [channel, id],
  );

  // Listen for channel-authenticated postMessage events from this exact iframe instance.
  useIsomorphicLayoutEffect(() => {
    if (oversize || navigatedAway || typeof window === 'undefined') return;
    const handleMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win || event.origin !== 'null') return;
      const parsed = parseIframeMessage(event.data, channel);
      if (!parsed) return;

      if (parsed.type === 'pi-bot:ready') {
        readyRef.current = true;
        setReady(true);
        sendInit(win);
      } else if (parsed.type === 'pi-bot:resize') {
        setHeight(parsed.height);
      } else if (parsed.type === 'pi-bot:action') {
        if (disabledRef.current || !onActionRef.current) return;
        void onActionRef.current(parsed.payload);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [channel, navigatedAway, oversize, sendInit]);

  // Push reactive `data` / `disabled` updates once the iframe bridge signals ready.
  useEffect(() => {
    if (!ready || oversize || navigatedAway) return;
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
  }, [ready, oversize, navigatedAway, channel, data, disabled]);

  // Observe host light/dark mode & CSS variable mutations and sync into the iframe.
  useEffect(() => {
    if (oversize || navigatedAway || typeof document === 'undefined' || typeof window === 'undefined') return;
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
      attributeFilter: ['class', 'data-theme', 'data-theme-preset', 'style'],
    });

    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener?.('change', pushTheme);

    return () => {
      observer?.disconnect();
      media?.removeEventListener?.('change', pushTheme);
    };
  }, [channel, navigatedAway, oversize]);

  const handleLoad = useCallback(() => {
    loadCountRef.current += 1;
    if (loadCountRef.current > 1) {
      readyRef.current = false;
      setReady(false);
      setNavigatedAway(true);
      return;
    }
    if (!readyRef.current) {
      const win = iframeRef.current?.contentWindow;
      if (win) {
        readyRef.current = true;
        setReady(true);
        sendInit(win);
      }
    }
  }, [sendInit]);

  if (oversize) {
    return (
      <div
        role="alert"
        data-ext-iframe-error={id}
        className="rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-300"
      >
        {t('ws.ext.iframeBlockedSize')}
      </div>
    );
  }

  if (navigatedAway) {
    return (
      <div
        role="alert"
        data-ext-iframe-error={id}
        className="rounded-[var(--radius-md)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300"
      >
        {t('ws.ext.iframeBlockedNav')}
      </div>
    );
  }

  return (
    <div
      data-ext-iframe-wrap={id}
      className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
    >
      <iframe
        ref={iframeRef}
        title={title || t('ws.ext.iframeTitle', { id })}
        sandbox={IFRAME_SANDBOX_ATTR}
        srcDoc={srcdoc}
        onLoad={handleLoad}
        referrerPolicy="no-referrer"
        data-ext-iframe={id}
        style={{ height: `${height}px` }}
        className="w-full block border-0 bg-transparent"
      />
    </div>
  );
};
