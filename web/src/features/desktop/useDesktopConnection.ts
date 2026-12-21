import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import type { DesktopQualityMode, DesktopStartResult, DesktopStatus } from '../../types';
import { api } from '../../lib/api';
import {
  buildDesktopWsUrl,
  createBoundedRenderQueue,
  parseDirtyRectFrame,
  parseResolution,
  resolveDesktopLifecycleAction,
  resolveInitialDesktopQuality,
  shouldPollDesktopStatus,
  type DesktopSize,
  type WsConnectionState,
} from './desktopHelpers';
import { t as translate } from '../../lib/i18n';

const HIDDEN_PAUSE_DELAY_MS = 30_000;

export type DesktopActionBusy = 'start' | 'restart' | 'stop' | 'setup' | null;

export interface UseDesktopConnectionOptions {
  open: boolean;
  initialStatus?: DesktopStatus | null;
  initialPaused?: boolean;
  canvasRef: React.RefObject<HTMLCanvasElement>;
}

export interface UseDesktopConnectionResult {
  status: DesktopStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  wsState: WsConnectionState;
  wsError: string | null;
  paused: boolean;
  manuallyStopped: boolean;
  quality: DesktopQualityMode;
  bandwidthBps: number;
  actionBusy: DesktopActionBusy;
  actionError: string | null;
  setActionError: (error: string | null) => void;
  desktopSize: DesktopSize;
  shouldConnectWs: boolean;
  canInteractStream: boolean;
  fetchStatus: (opts?: { silent?: boolean }) => Promise<DesktopStatus | null>;
  sendWsJson: (payload: Record<string, unknown>) => boolean;
  handleQualityChange: (nextMode: DesktopQualityMode) => void;
  handleStartDesktop: () => Promise<void>;
  handleRestartDesktop: () => Promise<void>;
  handleStopDesktop: () => Promise<void>;
  handleRunSetup: () => Promise<void>;
  handleResumeFromPause: () => void;
  handleReconnect: () => void;
}

export function useDesktopConnection({
  open,
  initialStatus = null,
  initialPaused = false,
  canvasRef,
}: UseDesktopConnectionOptions): UseDesktopConnectionResult {
  const [status, setStatus] = useState<DesktopStatus | null>(initialStatus);
  const [statusLoading, setStatusLoading] = useState<boolean>(initialStatus === null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('idle');
  const [wsError, setWsError] = useState<string | null>(null);
  const [paused, setPaused] = useState<boolean>(initialPaused);
  const [manuallyStopped, setManuallyStopped] = useState<boolean>(false);
  const [quality, setQuality] = useState<DesktopQualityMode>(() => resolveInitialDesktopQuality());
  const [bandwidthBps, setBandwidthBps] = useState<number>(0);
  const [actionBusy, setActionBusy] = useState<DesktopActionBusy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [desktopSize, setDesktopSize] = useState<DesktopSize>(() =>
    parseResolution(initialStatus?.resolution),
  );
  const [reconnectSeq, setReconnectSeq] = useState<number>(0);

  const wsRef = useRef<WebSocket | null>(null);
  const qualityRef = useRef<DesktopQualityMode>(quality);
  qualityRef.current = quality;

  const desktopSizeRef = useRef<DesktopSize>(desktopSize);
  desktopSizeRef.current = desktopSize;

  const bytesCounterRef = useRef<number>(0);
  const renderQueueRef = useRef(createBoundedRenderQueue());
  const pausedByVisibilityRef = useRef<boolean>(false);
  const suppressWsErrorRef = useRef<boolean>(false);
  const resizeCommitResolversRef = useRef<Array<() => void>>([]);

  const flushResizeCommitResolvers = useCallback(() => {
    const resolvers = resizeCommitResolversRef.current;
    if (resolvers.length === 0) return;
    resizeCommitResolversRef.current = [];
    for (const resolve of resolvers) resolve();
  }, []);

  // React 提交 canvas width/height 属性变化后释放渲染队列等待
  useEffect(() => {
    flushResizeCommitResolvers();
  }, [desktopSize.width, desktopSize.height, flushResizeCommitResolvers]);

  const fetchStatus = useCallback(async (opts?: { silent?: boolean }): Promise<DesktopStatus | null> => {
    if (!opts?.silent) setStatusLoading(true);
    try {
      const next = await api<DesktopStatus>('/api/desktop/status', { cache: 'no-store' });
      setStatus(next);
      setStatusError(null);
      if (next.resolution) {
        const parsed = parseResolution(next.resolution);
        setDesktopSize((curr) => {
          if (wsRef.current) return curr;
          if (curr.width === parsed.width && curr.height === parsed.height) return curr;
          desktopSizeRef.current = parsed;
          return parsed;
        });
      }
      return next;
    } catch (err) {
      const message = err instanceof Error ? err.message : translate('ws.desktop.errStatus');
      setStatusError(message);
      return null;
    } finally {
      if (!opts?.silent) setStatusLoading(false);
    }
  }, []);

  // 打开面板时拉取一次状态
  useEffect(() => {
    if (!open) return;
    void fetchStatus();
  }, [open, fetchStatus]);

  // 未安装或正在安装时轮询状态，安装完成自动进入桌面
  const statusInstalled = status?.installed;
  const setupState = status?.setup.state;
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const { poll, intervalMs } = shouldPollDesktopStatus(statusInstalled, setupState);
    if (!poll) return;
    const id = window.setInterval(() => {
      void fetchStatus({ silent: true });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [open, statusInstalled, setupState, fetchStatus]);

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

  const applyDesktopSize = useCallback(
    (nextW: number, nextH: number) => {
      if (nextW <= 0 || nextH <= 0) return;
      const changed = desktopSizeRef.current.width !== nextW || desktopSizeRef.current.height !== nextH;
      if (!changed) return;
      const nextSize = { width: nextW, height: nextH };
      desktopSizeRef.current = nextSize;
      setDesktopSize(nextSize);
      renderQueueRef.current.enqueue(
        () =>
          new Promise<void>((resolve) => {
            if (typeof window === 'undefined') {
              resolve();
              return;
            }
            const timer = window.setTimeout(resolve, 50);
            resizeCommitResolversRef.current.push(() => {
              window.clearTimeout(timer);
              resolve();
            });
          }),
        { droppable: false },
      );
    },
    [],
  );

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
    suppressWsErrorRef.current = false;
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
              applyDesktopSize(msg.width, msg.height);
            }
            setStatus((prev) => (prev ? { ...prev, running: true } : prev));
          } else if (msg.type === 'resize') {
            if (typeof msg.width === 'number' && typeof msg.height === 'number' && msg.width > 0 && msg.height > 0) {
              applyDesktopSize(msg.width, msg.height);
            }
          } else if (msg.type === 'copyrect') {
            const { x = 0, y = 0, width: rw = 0, height: rh = 0, srcX = 0, srcY = 0 } = msg;
            if (rw > 0 && rh > 0) {
              renderQueueRef.current.enqueue(
                () => {
                  if (disposed) return;
                  const canvas = canvasRef.current;
                  const ctx = canvas?.getContext('2d');
                  if (!canvas || !ctx) return;
                  const img = ctx.getImageData(srcX, srcY, rw, rh);
                  ctx.putImageData(img, x, y);
                },
                { droppable: false },
              );
            }
          } else if (msg.type === 'quality' && (msg.mode === 'hd' || msg.mode === 'saver')) {
            setQuality(msg.mode);
          } else if (msg.type === 'error' && msg.message) {
            if (suppressWsErrorRef.current) return;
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

        renderQueueRef.current.enqueue(
          async () => {
            if (disposed) return;
            const canvas = canvasRef.current;
            const ctx = canvas?.getContext('2d');
            if (!canvas || !ctx) return;

            if (frame.format === 'webp') {
              if (typeof createImageBitmap !== 'function') return;
              const blob = new Blob([new Uint8Array(frame.payload)], { type: 'image/webp' });
              const bitmap = await createImageBitmap(blob);
              try {
                if (disposed) return;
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
          },
          { droppable: frame.format === 'webp' },
        );
      };

      if (event.data instanceof ArrayBuffer) {
        handleBinary(event.data);
      } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        void event.data.arrayBuffer().then(handleBinary).catch(() => undefined);
      }
    };

    ws.onerror = () => {
      if (disposed || intentionalClose || suppressWsErrorRef.current) return;
      setWsState('error');
      setWsError(translate('ws.desktop.errConn'));
    };

    ws.onclose = (event) => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setBandwidthBps(0);
      if (disposed || intentionalClose || suppressWsErrorRef.current) return;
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
      flushResizeCommitResolvers();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'panel closed');
      }
      setBandwidthBps(0);
    };
  }, [shouldConnectWs, reconnectSeq, paused, canvasRef, applyDesktopSize, fetchStatus, flushResizeCommitResolvers]);

  const handleQualityChange = useCallback(
    (nextMode: DesktopQualityMode) => {
      setQuality(nextMode);
      sendWsJson({ type: 'quality', mode: nextMode });
    },
    [sendWsJson],
  );

  const runStartOrRestart = useCallback(
    async (action: 'start' | 'restart', endpoint: string, fallbackError: string) => {
      setActionBusy(action);
      setActionError(null);
      try {
        const res = await api<DesktopStartResult>(endpoint, { method: 'POST' });
        const outcome = resolveDesktopLifecycleAction(res, fallbackError);
        if (outcome.status) {
          setStatus(outcome.status);
        }
        if (!outcome.ok) {
          setActionError(outcome.error);
          return;
        }
        suppressWsErrorRef.current = false;
        setManuallyStopped(false);
        setPaused(false);
        setWsError(null);
        setReconnectSeq((n) => n + 1);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : fallbackError);
      } finally {
        setActionBusy(null);
      }
    },
    [],
  );

  const handleStartDesktop = useCallback(
    () => runStartOrRestart('start', '/api/desktop/start', translate('ws.desktop.errStart')),
    [runStartOrRestart],
  );

  const handleRestartDesktop = useCallback(
    () => runStartOrRestart('restart', '/api/desktop/restart', translate('ws.desktop.errRestart')),
    [runStartOrRestart],
  );

  const handleStopDesktop = useCallback(async () => {
    const prevManuallyStopped = manuallyStopped;
    setActionBusy('stop');
    setActionError(null);
    suppressWsErrorRef.current = true;
    setManuallyStopped(true);
    try {
      const res = await api<DesktopStartResult>('/api/desktop/stop', { method: 'POST' });
      if (res.status) {
        setStatus(res.status);
      }
      if (!res.ok) {
        suppressWsErrorRef.current = false;
        setManuallyStopped(prevManuallyStopped);
        setActionError(res.status?.message || translate('ws.desktop.errStop'));
        return;
      }
      setWsState('disconnected');
      setWsError(null);
    } catch (err) {
      suppressWsErrorRef.current = false;
      setManuallyStopped(prevManuallyStopped);
      setActionError(err instanceof Error ? err.message : translate('ws.desktop.errStop'));
    } finally {
      setActionBusy(null);
    }
  }, [manuallyStopped]);

  const handleRunSetup = useCallback(async () => {
    setActionBusy('setup');
    setActionError(null);
    try {
      await api<{ ok: boolean; setup: DesktopStatus['setup'] }>('/api/desktop/setup', { method: 'POST' });
      await fetchStatus({ silent: true });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : translate('ws.desktop.errSetup'));
    } finally {
      setActionBusy(null);
    }
  }, [fetchStatus]);

  const handleResumeFromPause = useCallback(() => {
    pausedByVisibilityRef.current = false;
    suppressWsErrorRef.current = false;
    setPaused(false);
    setManuallyStopped(false);
    setReconnectSeq((n) => n + 1);
  }, []);

  const handleReconnect = useCallback(() => {
    suppressWsErrorRef.current = false;
    setWsError(null);
    setReconnectSeq((n) => n + 1);
  }, []);

  const canInteractStream = Boolean(
    !paused && status?.supported && status?.installed && (status.running || (status.managed && !manuallyStopped)),
  );

  return {
    status,
    statusLoading,
    statusError,
    wsState,
    wsError,
    paused,
    manuallyStopped,
    quality,
    bandwidthBps,
    actionBusy,
    actionError,
    setActionError,
    desktopSize,
    shouldConnectWs,
    canInteractStream,
    fetchStatus,
    sendWsJson,
    handleQualityChange,
    handleStartDesktop,
    handleRestartDesktop,
    handleStopDesktop,
    handleRunSetup,
    handleResumeFromPause,
    handleReconnect,
  };
}
