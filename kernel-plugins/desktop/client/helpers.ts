import type {
  DesktopQualityMode,
  DesktopQualitySetting,
  DesktopSetupProgress,
  DesktopStartResult,
  DesktopStatus,
} from '../shared/types.js';
import { getDesktopCopy } from './i18n';

export const DEFAULT_DESKTOP_WIDTH = 640;
export const MIN_DESKTOP_WIDTH = 420;
export const MAX_PENDING_WEBP_FRAMES = 4;

export type WsConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

export interface DesktopSize {
  width: number;
  height: number;
}

export interface DesktopStatusBadge {
  label: string;
  pill: string;
  dot: string;
}

export interface RenderQueueTaskOptions {
  droppable?: boolean;
}

export interface BoundedRenderQueue {
  enqueue: (task: () => Promise<void> | void, options?: RenderQueueTaskOptions) => void;
  getPendingCount: () => number;
  getPendingDroppableCount: () => number;
  whenIdle: () => Promise<void>;
}

export interface DesktopLifecycleOutcome {
  status?: DesktopStatus;
  ok: boolean;
  error: string | null;
  shouldReconnect: boolean;
}

export interface NetworkConnectionLike {
  saveData?: boolean;
  effectiveType?: string;
  type?: string;
}

export interface DirtyRectFrame {
  format: 'webp' | 'rgba';
  x: number;
  y: number;
  width: number;
  height: number;
  payload: Uint8Array;
}

export interface DesktopShortcutPreset {
  id: string;
  label: string;
  keys: number[];
}

export const DESKTOP_SHORTCUTS: readonly DesktopShortcutPreset[] = [
  { id: 'esc', label: 'Esc', keys: [0xff1b] },
  { id: 'ctrl-c', label: 'Ctrl+C', keys: [0xffe3, 0x0063] },
  { id: 'ctrl-v', label: 'Ctrl+V', keys: [0xffe3, 0x0076] },
  { id: 'alt-tab', label: 'Alt+Tab', keys: [0xffe9, 0xff09] },
  { id: 'super', label: 'Super', keys: [0xffeb] },
] as const;

export function formatBandwidth(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '0 B/s';
  }
  if (bytesPerSec < 1024) {
    return `${Math.round(bytesPerSec)} B/s`;
  }
  if (bytesPerSec < 1024 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  }
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function resolveInitialDesktopQuality(
  conn?: NetworkConnectionLike | null,
  defaultQuality?: DesktopQualitySetting,
): DesktopQualityMode {
  if (defaultQuality === 'hd' || defaultQuality === 'saver') {
    return defaultQuality;
  }
  const info =
    conn !== undefined
      ? conn
      : typeof navigator !== 'undefined'
        ? ((navigator as unknown as { connection?: NetworkConnectionLike }).connection ?? null)
        : null;
  if (!info) return 'hd';
  if (info.saveData) return 'saver';
  if (info.type === 'cellular') return 'saver';
  if (
    info.effectiveType === 'slow-2g' ||
    info.effectiveType === '2g' ||
    info.effectiveType === '3g'
  ) {
    return 'saver';
  }
  return 'hd';
}

export function clampDesktopWidth(width: number, viewportWidth?: number): number {
  const vp =
    viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : 1440;
  const maxWidth = Math.max(480, Math.floor(vp * 0.72));
  if (!Number.isFinite(width)) return MIN_DESKTOP_WIDTH;
  return Math.min(maxWidth, Math.max(MIN_DESKTOP_WIDTH, Math.round(width)));
}

export function buildDesktopWsUrl(
  locationLike: { protocol: string; host: string },
  quality: DesktopQualityMode,
): string {
  const scheme = locationLike.protocol.startsWith('https') ? 'wss' : 'ws';
  return `${scheme}://${locationLike.host}/api/p/desktop/ws?quality=${encodeURIComponent(quality)}`;
}

export function parseDirtyRectFrame(buffer: ArrayBuffer): DirtyRectFrame | null {
  if (buffer.byteLength < 10) return null;
  const view = new DataView(buffer);
  if (view.getUint8(0) !== 0x01) return null;
  const formatCode = view.getUint8(1);
  let format: 'webp' | 'rgba';
  if (formatCode === 1) {
    format = 'webp';
  } else if (formatCode === 2) {
    format = 'rgba';
  } else {
    return null;
  }
  return {
    format,
    x: view.getUint16(2, false),
    y: view.getUint16(4, false),
    width: view.getUint16(6, false),
    height: view.getUint16(8, false),
    payload: new Uint8Array(buffer, 10),
  };
}

const SPECIAL_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  ContextMenu: 0xff67,
  NumLock: 0xff7f,
  CapsLock: 0xffe5,
  AltGraph: 0xfe03,
  Delete: 0xffff,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
};

export function domKeyToKeysym(key: string, code?: string): number | null {
  if (!key) return null;

  if (key === 'Shift') return code === 'ShiftRight' ? 0xffe2 : 0xffe1;
  if (key === 'Control') return code === 'ControlRight' ? 0xffe4 : 0xffe3;
  if (key === 'Alt') return code === 'AltRight' ? 0xffea : 0xffe9;
  if (key === 'Meta') return code === 'MetaRight' ? 0xffec : 0xffeb;

  if (key === ' ' || key === 'Spacebar') return 0x0020;

  const special = SPECIAL_KEYSYMS[key];
  if (special !== undefined) return special;

  const chars = Array.from(key);
  if (chars.length === 1) {
    const cp = chars[0].codePointAt(0);
    if (cp === undefined) return null;
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) {
      return cp;
    }
    if (cp > 0xff) {
      return 0x01000000 + cp;
    }
  }

  return null;
}

export function domButtonsToRfbMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1;
  if (buttons & 4) mask |= 2;
  if (buttons & 2) mask |= 4;
  return mask;
}

export function parseResolution(resolution?: string): DesktopSize {
  if (!resolution) return { width: 1280, height: 800 };
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(resolution.trim());
  if (!match) return { width: 1280, height: 800 };
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 1280, height: 800 };
  }
  return { width, height };
}

export function mapCanvasPointerCoords(
  canvas: {
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
    width: number;
    height: number;
  },
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
  const x = Math.max(
    0,
    Math.min(canvas.width - 1, Math.round(((clientX - rect.left) / rect.width) * canvas.width)),
  );
  const y = Math.max(
    0,
    Math.min(canvas.height - 1, Math.round(((clientY - rect.top) / rect.height) * canvas.height)),
  );
  return { x, y };
}

export function resolveDesktopStatusBadge(params: {
  paused: boolean;
  wsState: WsConnectionState;
  statusLoading: boolean;
  status: DesktopStatus | null;
  manuallyStopped: boolean;
  locale?: string;
}): DesktopStatusBadge {
  const { paused, wsState, statusLoading, status, manuallyStopped, locale } = params;
  const copy = getDesktopCopy(locale);

  if (paused) {
    return {
      label: copy.badgePaused,
      pill: 'pibot-desktop-badge pibot-desktop-badge--amber',
      dot: 'pibot-desktop-dot pibot-desktop-dot--amber',
    };
  }
  if (wsState === 'connected') {
    return {
      label: copy.badgeConnected,
      pill: 'pibot-desktop-badge pibot-desktop-badge--emerald',
      dot: 'pibot-desktop-dot pibot-desktop-dot--emerald',
    };
  }
  if (wsState === 'connecting') {
    return {
      label: copy.badgeConnecting,
      pill: 'pibot-desktop-badge pibot-desktop-badge--sky',
      dot: 'pibot-desktop-dot pibot-desktop-dot--sky pibot-desktop-dot--pulse',
    };
  }
  if (wsState === 'error') {
    return {
      label: copy.badgeError,
      pill: 'pibot-desktop-badge pibot-desktop-badge--rose',
      dot: 'pibot-desktop-dot pibot-desktop-dot--rose',
    };
  }
  if (statusLoading && !status) {
    return {
      label: copy.badgeChecking,
      pill: 'pibot-desktop-badge pibot-desktop-badge--neutral',
      dot: 'pibot-desktop-dot pibot-desktop-dot--pulse',
    };
  }
  if (status && !status.supported) {
    return {
      label: copy.badgeUnsupported,
      pill: 'pibot-desktop-badge pibot-desktop-badge--rose',
      dot: 'pibot-desktop-dot pibot-desktop-dot--rose',
    };
  }
  if (status && !status.installed) {
    return {
      label: copy.badgeNotInstalled,
      pill: 'pibot-desktop-badge pibot-desktop-badge--amber',
      dot: 'pibot-desktop-dot pibot-desktop-dot--amber',
    };
  }
  if (status && status.running && !manuallyStopped) {
    return {
      label: copy.badgeRunning,
      pill: 'pibot-desktop-badge pibot-desktop-badge--emerald',
      dot: 'pibot-desktop-dot pibot-desktop-dot--emerald',
    };
  }
  return {
    label: copy.badgeStopped,
    pill: 'pibot-desktop-badge pibot-desktop-badge--muted',
    dot: 'pibot-desktop-dot',
  };
}

export function resolveDesktopLifecycleAction(
  res: DesktopStartResult,
  fallbackError: string,
): DesktopLifecycleOutcome {
  if (!res.ok) {
    return {
      status: res.status,
      ok: false,
      error: res.status?.message || fallbackError,
      shouldReconnect: false,
    };
  }
  return {
    status: res.status,
    ok: true,
    error: null,
    shouldReconnect: true,
  };
}

export function shouldPollDesktopStatus(
  installed: boolean | undefined,
  setupState: DesktopSetupProgress['state'] | undefined,
): { poll: boolean; intervalMs: number } {
  const poll = installed === false || setupState === 'running';
  return {
    poll,
    intervalMs: setupState === 'running' ? 1500 : 2500,
  };
}

export function createBoundedRenderQueue(
  maxPendingDroppable = MAX_PENDING_WEBP_FRAMES,
): BoundedRenderQueue {
  let chain: Promise<void> = Promise.resolve();
  let pendingCount = 0;
  const droppableQueue: Array<{ cancelled: boolean }> = [];

  const enqueue = (
    task: () => Promise<void> | void,
    options: RenderQueueTaskOptions = {},
  ): void => {
    const token = options.droppable ? { cancelled: false } : null;
    if (token) {
      droppableQueue.push(token);
      while (droppableQueue.length > maxPendingDroppable) {
        const stale = droppableQueue.shift();
        if (stale) stale.cancelled = true;
      }
    }
    pendingCount += 1;
    chain = chain
      .then(async () => {
        if (token) {
          const idx = droppableQueue.indexOf(token);
          if (idx !== -1) droppableQueue.splice(idx, 1);
          if (token.cancelled) return;
        }
        await task();
      })
      .catch(() => {
        // Ignore single-frame render errors so subsequent frames keep flowing.
      })
      .finally(() => {
        pendingCount = Math.max(0, pendingCount - 1);
      });
  };

  return {
    enqueue,
    getPendingCount: () => pendingCount,
    getPendingDroppableCount: () => droppableQueue.length,
    whenIdle: () => chain,
  };
}
