import type {
  DesktopQualityMode,
  DesktopSetupProgress,
  DesktopStartResult,
  DesktopStatus,
} from '../../types';
import { t as translate } from '../../lib/i18n';

export const DEFAULT_DESKTOP_WIDTH = 640;
export const MIN_DESKTOP_WIDTH = 420;
export const DESKTOP_WIDTH_STORAGE_KEY = 'pi-desktop-panel-width';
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

/**
 * 常用远程桌面组合键（X11 KeySym 列表），解决浏览器直接拦截 Ctrl+C / Alt+Tab / Super 的问题。
 */
export const DESKTOP_SHORTCUTS: readonly DesktopShortcutPreset[] = [
  { id: 'esc', label: 'Esc', keys: [0xff1b] },
  { id: 'ctrl-c', label: 'Ctrl+C', keys: [0xffe3, 0x0063] },
  { id: 'ctrl-v', label: 'Ctrl+V', keys: [0xffe3, 0x0076] },
  { id: 'alt-tab', label: 'Alt+Tab', keys: [0xffe9, 0xff09] },
  { id: 'super', label: 'Super', keys: [0xffeb] },
] as const;

/**
 * 把每秒字节数格式化为可读带宽速率（`'0 B/s'` / `'12.4 KB/s'` / `'1.2 MB/s'`）。
 */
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

/**
 * 根据浏览器的 Network Information API 决定初始画质：开启省流模式或蜂窝 / 弱网时默认 `'saver'`，否则 `'hd'`。
 */
export function resolveInitialDesktopQuality(
  conn?: NetworkConnectionLike | null,
): DesktopQualityMode {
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

/**
 * 限制分屏桌面面板的桌面端宽度：`[420, max(480, floor(viewportWidth * 0.72))]`。
 */
export function clampDesktopWidth(width: number, viewportWidth?: number): number {
  const vp =
    viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : 1440;
  const maxWidth = Math.max(480, Math.floor(vp * 0.72));
  if (!Number.isFinite(width)) return MIN_DESKTOP_WIDTH;
  return Math.min(maxWidth, Math.max(MIN_DESKTOP_WIDTH, Math.round(width)));
}

/**
 * 构造桌面画面流 WebSocket 地址。
 */
export function buildDesktopWsUrl(
  locationLike: { protocol: string; host: string },
  quality: DesktopQualityMode,
): string {
  const scheme = locationLike.protocol.startsWith('https') ? 'wss' : 'ws';
  return `${scheme}://${locationLike.host}/api/desktop/ws?quality=${encodeURIComponent(quality)}`;
}

/**
 * 解析服务端推送的 10 字节头脏矩形二进制帧：
 * - `[0]`: `0x01` 魔数
 * - `[1]`: `1` (`'webp'`) 或 `2` (`'rgba'`)
 * - `[2..9]`: `x`, `y`, `width`, `height`（UInt16BE）
 * - `[10..]`: 图像负载
 */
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
  const x = view.getUint16(2, false);
  const y = view.getUint16(4, false);
  const width = view.getUint16(6, false);
  const height = view.getUint16(8, false);
  return {
    format,
    x,
    y,
    width,
    height,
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

/**
 * 将浏览器 `KeyboardEvent.key`（及可选 `code`）转换为 X11 KeySym，无法映射的键返回 `null`。
 */
export function domKeyToKeysym(key: string, code?: string): number | null {
  if (!key) return null;

  if (key === 'Shift') return code === 'ShiftRight' ? 0xffe2 : 0xffe1;
  if (key === 'Control') return code === 'ControlRight' ? 0xffe4 : 0xffe3;
  if (key === 'Alt') return code === 'AltRight' ? 0xffea : 0xffe9;
  if (key === 'Meta') return code === 'MetaRight' ? 0xffec : 0xffeb;

  if (key === ' ' || key === 'Spacebar') return 0x0020;

  const special = SPECIAL_KEYSYMS[key];
  if (special !== undefined) return special;

  // 单字符（含 ASCII 可打印字符、Latin-1 与 Unicode / CJK 字符）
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

/**
 * 将 DOM `MouseEvent.buttons` 位掩码转换为 RFB PointerEvent 的按钮掩码。
 * DOM: bit0(1)=左, bit1(2)=右, bit2(4)=中；RFB: bit0(1)=左, bit1(2)=中, bit2(4)=右。
 */
export function domButtonsToRfbMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1;
  if (buttons & 4) mask |= 2;
  if (buttons & 2) mask |= 4;
  return mask;
}

/** 解析 `'1280x800'` 分辨率字符串，不合法时回退到 `1280x800`。 */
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

/** 读取本地存储的桌面面板宽度并按当前视口钳位。 */
export function readStoredDesktopWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_DESKTOP_WIDTH;
  try {
    const raw = window.localStorage.getItem(DESKTOP_WIDTH_STORAGE_KEY);
    if (!raw) return clampDesktopWidth(DEFAULT_DESKTOP_WIDTH, window.innerWidth);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return clampDesktopWidth(DEFAULT_DESKTOP_WIDTH, window.innerWidth);
    return clampDesktopWidth(parsed, window.innerWidth);
  } catch {
    return DEFAULT_DESKTOP_WIDTH;
  }
}

/** 将浏览器指针坐标映射为远程画布上的整数像素坐标。 */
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

/** 计算桌面顶部状态徽章文案与样式。 */
export function resolveDesktopStatusBadge(params: {
  paused: boolean;
  wsState: WsConnectionState;
  statusLoading: boolean;
  status: DesktopStatus | null;
  manuallyStopped: boolean;
}): DesktopStatusBadge {
  const { paused, wsState, statusLoading, status, manuallyStopped } = params;
  if (paused) {
    return {
      label: translate('ws.desktop.badge.paused'),
      pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
      dot: 'bg-amber-500 dark:bg-amber-400',
    };
  }
  if (wsState === 'connected') {
    return {
      label: translate('ws.desktop.badge.connected'),
      pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
      dot: 'bg-emerald-500 dark:bg-emerald-400',
    };
  }
  if (wsState === 'connecting') {
    return {
      label: translate('ws.desktop.badge.connecting'),
      pill: 'text-sky-700 bg-sky-500/10 border-sky-500/20 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-400/25',
      dot: 'bg-sky-500 dark:bg-sky-400 animate-pulse',
    };
  }
  if (wsState === 'error') {
    return {
      label: translate('ws.desktop.badge.error'),
      pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/25',
      dot: 'bg-rose-500 dark:bg-rose-400',
    };
  }
  if (statusLoading && !status) {
    return {
      label: translate('ws.desktop.badge.checking'),
      pill: 'text-[var(--text-secondary)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
      dot: 'bg-[var(--text-muted)] animate-pulse',
    };
  }
  if (status && !status.supported) {
    return {
      label: translate('ws.desktop.badge.unsupported'),
      pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/25',
      dot: 'bg-rose-500 dark:bg-rose-400',
    };
  }
  if (status && !status.installed) {
    return {
      label: translate('ws.desktop.badge.notInstalled'),
      pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
      dot: 'bg-amber-500 dark:bg-amber-400',
    };
  }
  if (status && status.running && !manuallyStopped) {
    return {
      label: translate('ws.desktop.badge.running'),
      pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
      dot: 'bg-emerald-500 dark:bg-emerald-400',
    };
  }
  return {
    label: translate('ws.desktop.badge.stopped'),
    pill: 'text-[var(--text-muted)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
    dot: 'bg-[var(--text-muted)]',
  };
}

/** 判定 `/api/desktop/start` 或 `/api/desktop/restart` 响应是否允许重连 WS。 */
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

/** 判定是否需要轮询桌面状态以及轮询间隔（安装中 1.5s，未安装 2.5s）。 */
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

/**
 * 创建有界画布渲染队列：当积压的可丢弃帧（脏矩形 WebP）超过阈值时丢弃最旧的中间帧，
 * 但绝不丢弃 `resize` / `copyrect` 等不可丢弃任务。
 */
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
        // 忽略单帧渲染错误，避免中断后续帧队列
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
