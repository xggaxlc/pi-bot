import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Maximize2,
  Minimize2,
  Monitor,
  Pause,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  Send,
  Terminal,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { DesktopQualityMode, DesktopStartResult, DesktopStatus } from '../../types';
import { api } from '../../lib/api';
import { cn } from '../../lib/utils';
import { Hint } from '../../components/Tooltip';
import { Button } from '../../ui/Button';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl';
import {
  buildDesktopWsUrl,
  clampDesktopWidth,
  DEFAULT_DESKTOP_WIDTH,
  DESKTOP_SHORTCUTS,
  DESKTOP_WIDTH_STORAGE_KEY,
  domButtonsToRfbMask,
  domKeyToKeysym,
  formatBandwidth,
  parseDirtyRectFrame,
  resolveInitialDesktopQuality,
} from './desktopHelpers';

const HIDDEN_PAUSE_DELAY_MS = 30_000;

export interface DesktopPanelProps {
  open: boolean;
  onClose: () => void;
  initialStatus?: DesktopStatus | null;
  initialPaused?: boolean;
}

type WsConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

function parseResolution(resolution?: string): { width: number; height: number } {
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

function readStoredDesktopWidth(): number {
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

export const DesktopPanel: React.FC<DesktopPanelProps> = ({
  open,
  onClose,
  initialStatus = null,
  initialPaused = false,
}) => {
  const [status, setStatus] = useState<DesktopStatus | null>(initialStatus);
  const [statusLoading, setStatusLoading] = useState<boolean>(initialStatus === null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('idle');
  const [wsError, setWsError] = useState<string | null>(null);
  const [paused, setPaused] = useState<boolean>(initialPaused);
  const [manuallyStopped, setManuallyStopped] = useState<boolean>(false);
  const [fullscreen, setFullscreen] = useState<boolean>(false);
  const [width, setWidth] = useState<number>(() => readStoredDesktopWidth());
  const [resizing, setResizing] = useState<boolean>(false);
  const [quality, setQuality] = useState<DesktopQualityMode>(() => resolveInitialDesktopQuality());
  const [bandwidthBps, setBandwidthBps] = useState<number>(0);
  const [quickText, setQuickText] = useState<string>('');
  const [actionBusy, setActionBusy] = useState<'start' | 'restart' | 'stop' | 'setup' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<'cli' | 'apt' | null>(null);
  const [desktopSize, setDesktopSize] = useState<{ width: number; height: number }>(() =>
    parseResolution(initialStatus?.resolution),
  );
  const [initialCanvasSize] = useState<{ width: number; height: number }>(() =>
    parseResolution(initialStatus?.resolution),
  );
  const [reconnectSeq, setReconnectSeq] = useState<number>(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const qualityRef = useRef<DesktopQualityMode>(quality);
  qualityRef.current = quality;

  const isComposingRef = useRef<boolean>(false);
  const pressedKeysRef = useRef<Map<string, number>>(new Map());
  const bytesCounterRef = useRef<number>(0);
  const renderQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pausedByVisibilityRef = useRef<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const lastButtonsRef = useRef<number>(0);

  const fetchStatus = useCallback(async (opts?: { silent?: boolean }): Promise<DesktopStatus | null> => {
    if (!opts?.silent) setStatusLoading(true);
    try {
      const next = await api<DesktopStatus>('/api/desktop/status', { cache: 'no-store' });
      setStatus(next);
      setStatusError(null);
      if (next.resolution) {
        const parsed = parseResolution(next.resolution);
        setDesktopSize((curr) => (wsRef.current ? curr : parsed));
        if (!wsRef.current) {
          const canvas = canvasRef.current;
          if (canvas && (canvas.width !== parsed.width || canvas.height !== parsed.height)) {
            canvas.width = parsed.width;
            canvas.height = parsed.height;
          }
        }
      }
      return next;
    } catch (err) {
      const message = err instanceof Error ? err.message : '获取桌面状态失败';
      setStatusError(message);
      return null;
    } finally {
      if (!opts?.silent) setStatusLoading(false);
    }
  }, []);

  // 打开面板时拉取一次状态；卸载时清理拷贝提示计时器与拖拽监听
  useEffect(() => {
    if (!open) return;
    void fetchStatus();
    return () => {
      resizeCleanupRef.current?.();
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [open, fetchStatus]);

  // 未安装或正在安装时轮询状态，安装完成自动进入桌面
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const needsPoll = Boolean(status && (!status.installed || status.setup.state === 'running'));
    if (!needsPoll) return;
    const intervalMs = status?.setup.state === 'running' ? 1500 : 2500;
    const id = window.setInterval(() => {
      void fetchStatus({ silent: true });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [open, status, fetchStatus]);

  // 窗口尺寸变化时约束面板宽度
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResize = () => {
      setWidth((prev) => clampDesktopWidth(prev, window.innerWidth));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

  // 标签页后台超过 30 秒自动断开 WebSocket 省流，切回前台自动重连
  useEffect(() => {
    if (!open || typeof document === 'undefined' || typeof window === 'undefined') return;
    let hiddenTimer: number | null = null;

    const clearHiddenTimer = () => {
      if (hiddenTimer !== null) {
        window.clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearHiddenTimer();
        hiddenTimer = window.setTimeout(() => {
          hiddenTimer = null;
          if (document.visibilityState === 'hidden' && wsRef.current) {
            pausedByVisibilityRef.current = true;
            setPaused(true);
          }
        }, HIDDEN_PAUSE_DELAY_MS);
      } else if (document.visibilityState === 'visible') {
        clearHiddenTimer();
        if (pausedByVisibilityRef.current) {
          pausedByVisibilityRef.current = false;
          setPaused(false);
          setReconnectSeq((n) => n + 1);
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearHiddenTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [open]);

  const sendWsJson = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const enqueueCanvasWork = useCallback((task: () => Promise<void> | void) => {
    renderQueueRef.current = renderQueueRef.current
      .then(task)
      .catch(() => {
        // 忽略单帧渲染错误，避免中断后续帧队列
      });
  }, []);

  const shouldConnectWs = Boolean(
    open &&
      !paused &&
      !manuallyStopped &&
      status?.supported &&
      status?.installed &&
      (status.running || status.managed),
  );

  // 管理 WebSocket 画面流与二进制脏矩形渲染
  useEffect(() => {
    if (!shouldConnectWs || typeof window === 'undefined') {
      setBandwidthBps(0);
      if (paused) setWsState('idle');
      return;
    }

    let disposed = false;
    let intentionalClose = false;
    setWsState('connecting');
    setWsError(null);
    bytesCounterRef.current = 0;

    const wsUrl = buildDesktopWsUrl(window.location, qualityRef.current);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const bwTimer = window.setInterval(() => {
      setBandwidthBps(bytesCounterRef.current);
      bytesCounterRef.current = 0;
    }, 1000);

    ws.onopen = () => {
      if (disposed) return;
      try {
        ws.send(JSON.stringify({ type: 'quality', mode: qualityRef.current }));
      } catch {
        // ignore
      }
    };

    ws.onmessage = (event) => {
      if (disposed) return;

      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            width?: number;
            height?: number;
            x?: number;
            y?: number;
            srcX?: number;
            srcY?: number;
            mode?: DesktopQualityMode;
            message?: string;
          };
          if (msg.type === 'ready') {
            setWsState('connected');
            setWsError(null);
            if (typeof msg.width === 'number' && typeof msg.height === 'number' && msg.width > 0 && msg.height > 0) {
              const nextW = msg.width;
              const nextH = msg.height;
              setDesktopSize({ width: nextW, height: nextH });
              enqueueCanvasWork(() => {
                const canvas = canvasRef.current;
                if (canvas && (canvas.width !== nextW || canvas.height !== nextH)) {
                  canvas.width = nextW;
                  canvas.height = nextH;
                }
              });
            }
            setStatus((prev) => (prev ? { ...prev, running: true } : prev));
          } else if (msg.type === 'resize') {
            if (typeof msg.width === 'number' && typeof msg.height === 'number' && msg.width > 0 && msg.height > 0) {
              const nextW = msg.width;
              const nextH = msg.height;
              setDesktopSize({ width: nextW, height: nextH });
              enqueueCanvasWork(() => {
                const canvas = canvasRef.current;
                if (canvas && (canvas.width !== nextW || canvas.height !== nextH)) {
                  canvas.width = nextW;
                  canvas.height = nextH;
                }
              });
            }
          } else if (msg.type === 'copyrect') {
            const { x = 0, y = 0, width: rw = 0, height: rh = 0, srcX = 0, srcY = 0 } = msg;
            if (rw > 0 && rh > 0) {
              enqueueCanvasWork(() => {
                const canvas = canvasRef.current;
                const ctx = canvas?.getContext('2d');
                if (!canvas || !ctx) return;
                const img = ctx.getImageData(srcX, srcY, rw, rh);
                ctx.putImageData(img, x, y);
              });
            }
          } else if (msg.type === 'quality' && (msg.mode === 'hd' || msg.mode === 'saver')) {
            setQuality(msg.mode);
          } else if (msg.type === 'error' && msg.message) {
            setWsState('error');
            setWsError(msg.message);
          }
        } catch {
          // ignore malformed control message
        }
        return;
      }

      const handleBinary = (buf: ArrayBuffer) => {
        if (disposed) return;
        bytesCounterRef.current += buf.byteLength;
        const frame = parseDirtyRectFrame(buf);
        if (!frame || frame.width <= 0 || frame.height <= 0 || frame.payload.byteLength === 0) return;

        enqueueCanvasWork(async () => {
          if (disposed) return;
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext('2d');
          if (!canvas || !ctx) return;

          if (frame.format === 'webp') {
            if (typeof createImageBitmap !== 'function') return;
            const blob = new Blob([new Uint8Array(frame.payload)], { type: 'image/webp' });
            const bitmap = await createImageBitmap(blob);
            try {
              ctx.drawImage(bitmap, frame.x, frame.y);
            } finally {
              bitmap.close();
            }
          } else if (frame.format === 'rgba') {
            const needed = frame.width * frame.height * 4;
            if (frame.payload.byteLength < needed) return;
            const clamped = new Uint8ClampedArray(frame.payload.subarray(0, needed));
            ctx.putImageData(new ImageData(clamped, frame.width, frame.height), frame.x, frame.y);
          }
        });
      };

      if (event.data instanceof ArrayBuffer) {
        handleBinary(event.data);
      } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        void event.data.arrayBuffer().then(handleBinary);
      }
    };

    ws.onerror = () => {
      if (disposed || intentionalClose) return;
      setWsState('error');
      setWsError('桌面画面连接失败');
    };

    ws.onclose = (event) => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setBandwidthBps(0);
      if (disposed || intentionalClose) return;
      setWsState('disconnected');
      if (event.reason) {
        setWsError(event.reason);
      }
      void fetchStatus({ silent: true });
    };

    return () => {
      disposed = true;
      intentionalClose = true;
      window.clearInterval(bwTimer);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'panel closed');
      }
      setBandwidthBps(0);
    };
  }, [shouldConnectWs, reconnectSeq, paused, enqueueCanvasWork, fetchStatus]);

  // 为 canvas 绑定非 passive 的滚轮事件，防止滚动外层容器
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return;
      const x = Math.max(
        0,
        Math.min(canvas.width - 1, Math.round(((event.clientX - rect.left) / rect.width) * canvas.width)),
      );
      const y = Math.max(
        0,
        Math.min(canvas.height - 1, Math.round(((event.clientY - rect.top) / rect.height) * canvas.height)),
      );

      let wheelMask = 0;
      if (event.deltaY < 0) wheelMask |= 8;
      else if (event.deltaY > 0) wheelMask |= 16;
      if (event.deltaX < 0) wheelMask |= 32;
      else if (event.deltaX > 0) wheelMask |= 64;
      if (wheelMask === 0) return;

      const baseMask = lastButtonsRef.current;
      sendWsJson({ type: 'pointer', x, y, mask: baseMask | wheelMask });
      sendWsJson({ type: 'pointer', x, y, mask: baseMask });
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [sendWsJson, shouldConnectWs, status?.running]);

  const mapPointerCoords = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
    const x = Math.max(0, Math.min(canvas.width - 1, Math.round(((clientX - rect.left) / rect.width) * canvas.width)));
    const y = Math.max(0, Math.min(canvas.height - 1, Math.round(((clientY - rect.top) / rect.height) * canvas.height)));
    return { x, y };
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus({ preventScroll: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if unsupported
    }
    const coords = mapPointerCoords(e.clientX, e.clientY);
    if (!coords) return;
    let mask = domButtonsToRfbMask(e.buttons);
    if (mask === 0) {
      if (e.button === 0) mask = 1;
      else if (e.button === 1) mask = 2;
      else if (e.button === 2) mask = 4;
    }
    lastButtonsRef.current = mask;
    sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch' && e.buttons === 0) return;
    const coords = mapPointerCoords(e.clientX, e.clientY);
    if (!coords) return;
    const mask = domButtonsToRfbMask(e.buttons);
    lastButtonsRef.current = mask;
    sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const coords = mapPointerCoords(e.clientX, e.clientY);
    if (!coords) return;
    const mask = domButtonsToRfbMask(e.buttons);
    lastButtonsRef.current = mask;
    sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;
    const keysym = domKeyToKeysym(e.key, e.code);
    if (keysym === null) return;
    e.preventDefault();
    e.stopPropagation();
    const keyId = e.code || e.key;
    const prevKeysym = pressedKeysRef.current.get(keyId);
    if (prevKeysym !== undefined && prevKeysym !== keysym) {
      sendWsJson({ type: 'key', keysym: prevKeysym, down: false });
    }
    pressedKeysRef.current.set(keyId, keysym);
    sendWsJson({ type: 'key', keysym, down: true });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;
    const keyId = e.code || e.key;
    const recordedKeysym = pressedKeysRef.current.get(keyId);
    const keysym = recordedKeysym ?? domKeyToKeysym(e.key, e.code);
    if (keysym === null) return;
    e.preventDefault();
    e.stopPropagation();
    pressedKeysRef.current.delete(keyId);
    sendWsJson({ type: 'key', keysym, down: false });
  };

  const handleCanvasBlur = () => {
    if (pressedKeysRef.current.size === 0) return;
    for (const keysym of pressedKeysRef.current.values()) {
      sendWsJson({ type: 'key', keysym, down: false });
    }
    pressedKeysRef.current.clear();
  };

  const handleQualityChange = (nextMode: DesktopQualityMode) => {
    setQuality(nextMode);
    sendWsJson({ type: 'quality', mode: nextMode });
  };

  const handleSendQuickText = (e: React.FormEvent) => {
    e.preventDefault();
    if (isComposingRef.current || !quickText) return;
    if (sendWsJson({ type: 'text', text: quickText })) {
      setQuickText('');
    }
  };

  const handleShortcut = (keys: number[]) => {
    sendWsJson({ type: 'shortcut', keys });
    canvasRef.current?.focus({ preventScroll: true });
  };

  const handleStartDesktop = async () => {
    setActionBusy('start');
    setActionError(null);
    try {
      const res = await api<DesktopStartResult>('/api/desktop/start', { method: 'POST' });
      setStatus(res.status);
      setManuallyStopped(false);
      setPaused(false);
      setReconnectSeq((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '启动桌面失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRestartDesktop = async () => {
    setActionBusy('restart');
    setActionError(null);
    try {
      const res = await api<DesktopStartResult>('/api/desktop/restart', { method: 'POST' });
      setStatus(res.status);
      setManuallyStopped(false);
      setPaused(false);
      setReconnectSeq((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '重启桌面失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleStopDesktop = async () => {
    setActionBusy('stop');
    setActionError(null);
    try {
      const res = await api<DesktopStartResult>('/api/desktop/stop', { method: 'POST' });
      setStatus(res.status);
      setManuallyStopped(true);
      setWsState('disconnected');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '停止桌面失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleRunSetup = async () => {
    setActionBusy('setup');
    setActionError(null);
    try {
      await api<{ ok: boolean; setup: DesktopStatus['setup'] }>('/api/desktop/setup', { method: 'POST' });
      await fetchStatus({ silent: true });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '自动安装桌面组件失败');
    } finally {
      setActionBusy(null);
    }
  };

  const handleCopyCommand = async (kind: 'cli' | 'apt', text: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(kind);
      if (typeof window !== 'undefined') {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedCmd((curr) => (curr === kind ? null : curr));
          copyTimerRef.current = null;
        }, 1800);
      }
    } catch {
      // ignore clipboard failures
    }
  };

  const handleResumeFromPause = () => {
    pausedByVisibilityRef.current = false;
    setPaused(false);
    setManuallyStopped(false);
    setReconnectSeq((n) => n + 1);
  };

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (typeof window === 'undefined' || fullscreen) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startWidth = width;
    let latestWidth = startWidth;
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      latestWidth = clampDesktopWidth(startWidth + delta, window.innerWidth);
      setWidth(latestWidth);
    };

    const cleanup = () => {
      resizeCleanupRef.current = null;
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    const onUp = () => {
      cleanup();
      try {
        window.localStorage.setItem(DESKTOP_WIDTH_STORAGE_KEY, String(latestWidth));
      } catch {
        // ignore storage errors
      }
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const qualityOptions = useMemo<SegmentedOption<DesktopQualityMode>[]>(
    () => [
      { value: 'hd', label: '高清' },
      { value: 'saver', label: '省流' },
    ],
    [],
  );

  const statusBadge = useMemo(() => {
    if (paused) {
      return {
        label: '已省流暂停',
        pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
        dot: 'bg-amber-500 dark:bg-amber-400',
      };
    }
    if (wsState === 'connected') {
      return {
        label: '已连接',
        pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
        dot: 'bg-emerald-500 dark:bg-emerald-400',
      };
    }
    if (wsState === 'connecting') {
      return {
        label: '连接中…',
        pill: 'text-sky-700 bg-sky-500/10 border-sky-500/20 dark:text-sky-300 dark:bg-sky-500/15 dark:border-sky-400/25',
        dot: 'bg-sky-500 dark:bg-sky-400 animate-pulse',
      };
    }
    if (statusLoading && !status) {
      return {
        label: '检测中…',
        pill: 'text-[var(--text-secondary)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
        dot: 'bg-[var(--text-muted)] animate-pulse',
      };
    }
    if (status && !status.supported) {
      return {
        label: '不支持',
        pill: 'text-rose-700 bg-rose-500/10 border-rose-500/20 dark:text-rose-300 dark:bg-rose-500/15 dark:border-rose-400/25',
        dot: 'bg-rose-500 dark:bg-rose-400',
      };
    }
    if (status && !status.installed) {
      return {
        label: '未安装',
        pill: 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300 dark:bg-amber-500/15 dark:border-amber-400/25',
        dot: 'bg-amber-500 dark:bg-amber-400',
      };
    }
    if (status && status.running && !manuallyStopped) {
      return {
        label: '运行中',
        pill: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300 dark:bg-emerald-500/15 dark:border-emerald-400/25',
        dot: 'bg-emerald-500 dark:bg-emerald-400',
      };
    }
    return {
      label: '未启动',
      pill: 'text-[var(--text-muted)] bg-[var(--bg-surface-2)] border-[var(--border-subtle)]',
      dot: 'bg-[var(--text-muted)]',
    };
  }, [paused, wsState, statusLoading, status, manuallyStopped]);

  if (!open) return null;

  const canInteractStream = Boolean(
    !paused && status?.supported && status?.installed && (status.running || (status.managed && !manuallyStopped)),
  );

  return (
    <aside
      style={!fullscreen ? ({ '--desktop-panel-w': `${width}px` } as React.CSSProperties) : undefined}
      aria-label="电脑桌面"
      className={cn(
        'flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-l border-[var(--border-subtle)] select-none',
        fullscreen
          ? 'fixed inset-0 z-50 w-full h-[100dvh]'
          : cn(
              'fixed inset-0 z-50 w-full h-[100dvh]',
              'md:relative md:inset-auto md:h-full md:w-[var(--desktop-panel-w,640px)] md:max-w-[72%] md:min-w-0 md:z-20 md:flex-shrink-0',
              resizing ? 'transition-none' : 'md:transition-[width] md:duration-100',
            ),
      )}
    >
      {/* 桌面端左边缘拖拽调宽手柄 */}
      {!fullscreen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整电脑桌面宽度"
          onPointerDown={startResize}
          className="hidden md:flex absolute inset-y-0 -left-1 w-2 cursor-col-resize items-center justify-center group z-30"
        >
          <div
            className={cn(
              'w-[2px] h-12 rounded-full transition-colors',
              resizing ? 'bg-[var(--accent-brand)]' : 'bg-transparent group-hover:bg-[var(--border-strong)]',
            )}
          />
        </div>
      )}

      {/* 顶部控制栏 */}
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] flex-shrink-0 pt-[env(safe-area-inset-top,0px)]">
        {/* 第一行：标题、状态、画质与面板控制 */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-6 h-6 rounded-[var(--radius-sm)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
              <Monitor className="w-3.5 h-3.5" />
            </div>
            <h3 className="text-[13px] font-semibold text-[var(--text-primary)] leading-none whitespace-nowrap">
              电脑桌面
            </h3>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none whitespace-nowrap',
                statusBadge.pill,
              )}
            >
              <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', statusBadge.dot)} />
              <span>{statusBadge.label}</span>
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-[var(--text-muted)] whitespace-nowrap">
              {wsState === 'connected' ? (
                <Wifi className="w-3 h-3 text-emerald-500" />
              ) : (
                <WifiOff className="w-3 h-3 text-[var(--text-muted)]" />
              )}
              <span>{formatBandwidth(bandwidthBps)}</span>
            </span>
            {status?.installed && (
              <span className="hidden sm:inline text-[10px] font-mono text-[var(--text-muted)] whitespace-nowrap">
                {desktopSize.width}×{desktopSize.height}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <SegmentedControl
              size="xs"
              value={quality}
              onChange={handleQualityChange}
              options={qualityOptions}
              aria-label="桌面画质切换"
            />

            <Hint label={fullscreen ? '退出全屏' : '全屏显示'}>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setFullscreen((prev) => !prev)}
                aria-label={fullscreen ? '退出全屏' : '全屏'}
              >
                {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                <span className="hidden sm:inline">{fullscreen ? '退出全屏' : '全屏'}</span>
              </Button>
            </Hint>

            <Hint label="重启远程桌面服务">
              <Button
                variant="ghost"
                size="xs"
                loading={actionBusy === 'restart'}
                disabled={!status?.installed || !status?.managed || actionBusy !== null}
                onClick={() => void handleRestartDesktop()}
                aria-label="重启桌面"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">重启桌面</span>
              </Button>
            </Hint>

            {status?.managed && status?.running && !manuallyStopped && (
              <Hint label="停止远程桌面进程">
                <Button
                  variant="ghost"
                  size="xs"
                  loading={actionBusy === 'stop'}
                  disabled={actionBusy !== null}
                  onClick={() => void handleStopDesktop()}
                  aria-label="停止桌面"
                >
                  <Power className="w-3.5 h-3.5" />
                </Button>
              </Hint>
            )}

            <Hint label="收起并省流断开">
              <Button
                variant="secondary"
                size="xs"
                onClick={() => {
                  setFullscreen(false);
                  onClose();
                }}
                aria-label="收起并省流断开"
              >
                <X className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">收起并省流断开</span>
              </Button>
            </Hint>
          </div>
        </div>

        {/* 第二行：中文/快捷文字输入与系统快捷键 */}
        <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-[var(--bg-surface)]">
          <form onSubmit={handleSendQuickText} className="flex items-center gap-1.5 flex-1 min-w-[180px]">
            <input
              type="text"
              value={quickText}
              onChange={(e) => setQuickText(e.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              placeholder="发送文字到电脑…"
              aria-label="发送文字到电脑"
              className="flex-1 min-w-0 h-7 px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              disabled={!quickText || wsState !== 'connected'}
              aria-label="发送文字"
            >
              <Send className="w-3 h-3" />
              <span>发送</span>
            </Button>
          </form>

          <div className="flex items-center gap-1 flex-wrap">
            {DESKTOP_SHORTCUTS.map((sc) => (
              <button
                key={sc.id}
                type="button"
                disabled={wsState !== 'connected'}
                onClick={() => handleShortcut(sc.keys)}
                className="h-6 px-2 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
              >
                {sc.label}
              </button>
            ))}

            <Hint label="强制刷新整屏画面">
              <button
                type="button"
                disabled={wsState !== 'connected'}
                onClick={() => sendWsJson({ type: 'refresh' })}
                aria-label="刷新画面"
                className="h-6 w-6 inline-flex items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            </Hint>
          </div>
        </div>
      </div>

      {/* 操作错误提示条 */}
      {actionError && (
        <div className="px-3 py-2 bg-rose-500/10 border-b border-rose-500/25 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-[11px] underline shrink-0 cursor-pointer"
          >
            关闭
          </button>
        </div>
      )}

      {/* 主内容区域 */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative">
        {paused ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-[var(--bg-surface)]">
            <div className="max-w-sm w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-4 shadow-[var(--shadow-sm)]">
              <div className="w-11 h-11 mx-auto rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                <Pause className="w-5 h-5" />
              </div>
              <div className="space-y-1.5">
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">后台省流已暂停画面传输</h4>
                <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                  当前页面长时间处于后台，已自动断开桌面流以避免产生流量消耗。
                </p>
              </div>
              <Button variant="primary" size="sm" onClick={handleResumeFromPause}>
                <Play className="w-3.5 h-3.5" />
                <span>恢复连接</span>
              </Button>
            </div>
          </div>
        ) : statusLoading && !status ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
            <span
              className="size-6 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--accent-brand)]"
              aria-hidden="true"
            />
            <div className="text-xs text-[var(--text-secondary)]">正在检测桌面环境…</div>
          </div>
        ) : statusError && !status ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-sm w-full rounded-[var(--radius-xl)] border border-rose-500/25 bg-[var(--bg-elevated)] p-5 space-y-3">
              <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">无法获取桌面状态</div>
              <p className="text-xs text-[var(--text-secondary)] break-words">{statusError}</p>
              <Button variant="secondary" size="sm" onClick={() => void fetchStatus()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>重试</span>
              </Button>
            </div>
          </div>
        ) : status && !status.supported ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-2">
              <Monitor className="w-8 h-8 mx-auto text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">当前系统暂不支持内置桌面</div>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{status.message}</p>
            </div>
          </div>
        ) : status && !status.installed ? (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6">
            <div className="max-w-xl mx-auto space-y-4">
              <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 space-y-4 shadow-[var(--shadow-xs)]">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-xl bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
                    <Terminal className="w-4 h-4" />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <h4 className="text-sm font-semibold text-[var(--text-primary)]">尚未安装虚拟桌面组件</h4>
                    <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                      {status.message || '安装轻量级 Xvnc 与桌面环境后，即可直接在网页中查看与操作远程桌面。'}
                    </p>
                  </div>
                </div>

                {/* 依赖列表 */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-[var(--text-muted)]">系统依赖检查</div>
                  <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] bg-[var(--bg-surface)]">
                    {status.dependencies.map((dep) => (
                      <div key={dep.name} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--text-primary)]">{dep.name}</div>
                          <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                            {dep.command} · {dep.packageHint}
                          </div>
                        </div>
                        <span
                          className={cn(
                            'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium',
                            dep.installed
                              ? 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300'
                              : 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300',
                          )}
                        >
                          {dep.installed ? '已安装' : '缺失'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* 一键自动安装（免密 sudo 可用时） */}
                {status.passwordlessSudo ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={actionBusy === 'setup' || status.setup.state === 'running'}
                      disabled={actionBusy !== null || status.setup.state === 'running'}
                      onClick={() => void handleRunSetup()}
                    >
                      <span>一键自动安装桌面组件</span>
                    </Button>
                    <span className="text-[11px] text-[var(--text-muted)]">安装完成后将自动进入桌面</span>
                  </div>
                ) : (
                  <div className="rounded-[var(--radius-md)] bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                    当前账号未配置免密 sudo，请在服务器终端运行下方命令安装桌面组件：
                  </div>
                )}

                {/* 可复制的 CLI 命令 */}
                <div className="space-y-2">
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-[var(--text-secondary)]">推荐命令</div>
                    <div className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2">
                      <code className="text-xs font-mono text-[var(--text-primary)] select-all truncate">
                        {status.installCommand}
                      </code>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void handleCopyCommand('cli', status.installCommand)}
                        aria-label="复制安装命令"
                      >
                        {copiedCmd === 'cli' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedCmd === 'cli' ? '已复制' : '复制'}</span>
                      </Button>
                    </div>
                  </div>

                  {status.aptCommand && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium text-[var(--text-muted)]">等效 apt 命令参考</div>
                      <div className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                        <code className="text-[11px] font-mono text-[var(--text-secondary)] select-all break-all">
                          {status.aptCommand}
                        </code>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void handleCopyCommand('apt', status.aptCommand)}
                          aria-label="复制 apt 命令"
                        >
                          {copiedCmd === 'apt' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                {/* 安装实时日志 */}
                {(status.setup.state !== 'idle' || status.setup.logs.length > 0 || status.setup.error) && (
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-[var(--text-secondary)]">安装日志</span>
                      <span className="text-[var(--text-muted)]">
                        {status.setup.state === 'running'
                          ? '正在安装…'
                          : status.setup.state === 'succeeded'
                            ? '安装完成'
                            : status.setup.state === 'failed'
                              ? '安装失败'
                              : ''}
                      </span>
                    </div>
                    {status.setup.error && (
                      <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-300">
                        {status.setup.error}
                      </div>
                    )}
                    <pre className="max-h-48 overflow-y-auto rounded-[var(--radius-md)] bg-[#181816] text-[#d6d3cd] border border-[var(--border-subtle)] p-3 text-[11px] font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
                      {status.setup.logs.length > 0 ? status.setup.logs.join('\n') : '等待安装输出…'}
                    </pre>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : !canInteractStream ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-4 shadow-[var(--shadow-xs)]">
              <div className="w-11 h-11 mx-auto rounded-2xl bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center">
                <Monitor className="w-5 h-5" />
              </div>
              <div className="space-y-1.5">
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                  {status?.managed ? '远程桌面服务已停止' : '远程屏幕共享未开启'}
                </h4>
                <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                  {status?.message || '请先启动桌面服务后再连接。'}
                </p>
              </div>
              <div className="flex items-center justify-center gap-2">
                {status?.managed ? (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={actionBusy === 'start'}
                    onClick={() => void handleStartDesktop()}
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>启动桌面</span>
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" loading={statusLoading} onClick={() => void fetchStatus()}>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重新检测</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex items-center justify-center bg-[#111110] overflow-hidden relative p-1 sm:p-2">
            <canvas
              ref={canvasRef}
              width={initialCanvasSize.width}
              height={initialCanvasSize.height}
              tabIndex={0}
              aria-label="远程电脑桌面画面"
              style={{ aspectRatio: `${desktopSize.width} / ${desktopSize.height}` }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onKeyDown={handleKeyDown}
              onKeyUp={handleKeyUp}
              onBlur={handleCanvasBlur}
              onContextMenu={(e) => e.preventDefault()}
              className="max-w-full max-h-full w-auto h-auto rounded-[var(--radius-sm)] shadow-lg bg-black outline-none focus:ring-2 focus:ring-[var(--accent-brand)]/50 touch-none cursor-crosshair"
            />

            {wsState === 'connecting' && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/45 backdrop-blur-[1px] pointer-events-none">
                <div className="inline-flex items-center gap-2 rounded-full bg-[var(--bg-elevated)]/95 border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-primary)] shadow-md">
                  <span
                    className="size-3.5 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--accent-brand)]"
                    aria-hidden="true"
                  />
                  <span>正在连接桌面画面…</span>
                </div>
              </div>
            )}

            {(wsState === 'disconnected' || wsState === 'error') && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4">
                <div className="max-w-xs w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 text-center space-y-3 shadow-lg">
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    {wsState === 'error' ? '桌面连接异常' : '桌面连接已断开'}
                  </div>
                  {wsError && <p className="text-xs text-[var(--text-secondary)] break-words">{wsError}</p>}
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      setWsError(null);
                      setReconnectSeq((n) => n + 1);
                    }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重新连接</span>
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
