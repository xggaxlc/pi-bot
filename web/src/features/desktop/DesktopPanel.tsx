import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Monitor, Pause, Play, RefreshCw } from 'lucide-react';
import type { DesktopStatus } from '../../types';
import { usePresence } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import { Button } from '../../ui/Button';
import { DesktopCanvasView } from './DesktopCanvasView';
import { DesktopSetupGuide } from './DesktopSetupGuide';
import { DesktopToolbar } from './DesktopToolbar';
import {
  clampDesktopWidth,
  DESKTOP_WIDTH_STORAGE_KEY,
  readStoredDesktopWidth,
} from './desktopHelpers';
import { useDesktopConnection } from './useDesktopConnection';
import { useDesktopInput } from './useDesktopInput';
import { useI18n } from '../../lib/i18n';

export interface DesktopPanelProps {
  open: boolean;
  onClose: () => void;
  initialStatus?: DesktopStatus | null;
  initialPaused?: boolean;
}

export const DesktopPanel: React.FC<DesktopPanelProps> = ({
  open,
  onClose,
  initialStatus = null,
  initialPaused = false,
}) => {
  const { present, visible } = usePresence(open, 170);
  const { t } = useI18n();
  const [fullscreen, setFullscreen] = useState<boolean>(false);
  const [width, setWidth] = useState<number>(() => readStoredDesktopWidth());
  const [resizing, setResizing] = useState<boolean>(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const connection = useDesktopConnection({
    open,
    initialStatus,
    initialPaused,
    canvasRef,
  });

  const input = useDesktopInput({
    canvasRef,
    sendWsJson: connection.sendWsJson,
    shouldConnectWs: connection.shouldConnectWs,
    isRunning: Boolean(connection.status?.running),
    canInteractStream: connection.canInteractStream,
  });

  // 关闭面板或卸载时清理拖拽监听
  useEffect(() => {
    if (!open) return;
    return () => {
      resizeCleanupRef.current?.();
    };
  }, [open]);

  // 窗口尺寸变化时约束面板宽度
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResize = () => {
      setWidth((prev) => clampDesktopWidth(prev, window.innerWidth));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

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

  if (!present) return null;

  const { status, statusLoading, statusError, paused, actionBusy, actionError } = connection;

  return (
    <aside
      style={!fullscreen ? ({ '--desktop-panel-w': `${width}px` } as React.CSSProperties) : undefined}
      aria-label={t('ws.desktop.panelAria')}
      className={cn(
        'flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-l border-[var(--border-subtle)] select-none',
        visible
          ? 'animate-sheet-right md:animate-in md:fade-in'
          : 'animate-sheet-right-out md:animate-out md:fade-out pointer-events-none',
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
          aria-label={t('ws.desktop.resizeAria')}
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

      <DesktopToolbar
        status={status}
        statusLoading={statusLoading}
        wsState={connection.wsState}
        paused={paused}
        manuallyStopped={connection.manuallyStopped}
        bandwidthBps={connection.bandwidthBps}
        desktopSize={connection.desktopSize}
        quality={connection.quality}
        fullscreen={fullscreen}
        actionBusy={actionBusy}
        quickText={input.quickText}
        onQualityChange={connection.handleQualityChange}
        onToggleFullscreen={() => setFullscreen((prev) => !prev)}
        onRestartDesktop={() => void connection.handleRestartDesktop()}
        onStopDesktop={() => void connection.handleStopDesktop()}
        onClose={() => {
          setFullscreen(false);
          onClose();
        }}
        onQuickTextChange={input.setQuickText}
        onCompositionStart={input.handleCompositionStart}
        onCompositionEnd={input.handleCompositionEnd}
        onSendQuickText={input.handleSendQuickText}
        onShortcut={input.handleShortcut}
        onRefreshScreen={() => connection.sendWsJson({ type: 'refresh' })}
      />

      {/* 操作错误提示条 */}
      {actionError && (
        <div className="px-3 py-2 bg-rose-500/10 border-b border-rose-500/25 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => connection.setActionError(null)}
            className="text-[11px] underline shrink-0 cursor-pointer"
          >
            {t('ws.desktop.dismiss')}
          </button>
        </div>
      )}

      {/* 主内容区域 */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative">
        {paused ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-[var(--bg-surface)]">
            <div className="max-w-sm w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-4 shadow-[var(--shadow-sm)]">
              <div className="w-11 h-11 mx-auto rounded-[var(--radius-md)] bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                <Pause className="w-5 h-5" />
              </div>
              <div className="space-y-1.5">
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">{t('ws.desktop.pausedTitle')}</h4>
                <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                  {t('ws.desktop.pausedDesc')}
                </p>
              </div>
              <Button variant="primary" size="sm" onClick={connection.handleResumeFromPause}>
                <Play className="w-3.5 h-3.5" />
                <span>{t('ws.desktop.resumeConn')}</span>
              </Button>
            </div>
          </div>
        ) : statusLoading && !status ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
            <span
              className="size-6 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--accent-brand)]"
              aria-hidden="true"
            />
            <div className="text-xs text-[var(--text-secondary)]">{t('ws.desktop.checkingEnv')}</div>
          </div>
        ) : statusError && !status ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-sm w-full rounded-[var(--radius-xl)] border border-rose-500/25 bg-[var(--bg-elevated)] p-5 space-y-3">
              <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">{t('ws.desktop.statusError')}</div>
              <p className="text-xs text-[var(--text-secondary)] break-words">{statusError}</p>
              <Button variant="secondary" size="sm" onClick={() => void connection.fetchStatus()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{t('common.retry')}</span>
              </Button>
            </div>
          </div>
        ) : status && !status.supported ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-2">
              <Monitor className="w-8 h-8 mx-auto text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">{t('ws.desktop.unsupported')}</div>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{status.message}</p>
            </div>
          </div>
        ) : status && !status.installed ? (
          <DesktopSetupGuide
            status={status}
            actionBusy={actionBusy}
            onRunSetup={() => void connection.handleRunSetup()}
          />
        ) : !connection.canInteractStream ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 space-y-4 shadow-[var(--shadow-xs)]">
              <div className="w-11 h-11 mx-auto rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] flex items-center justify-center">
                <Monitor className="w-5 h-5" />
              </div>
              <div className="space-y-1.5">
                <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                  {status?.managed ? t('ws.desktop.serviceStopped') : t('ws.desktop.sharingOff')}
                </h4>
                <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                  {status?.message || t('ws.desktop.startServiceHint')}
                </p>
              </div>
              <div className="flex items-center justify-center gap-2">
                {status?.managed ? (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={actionBusy === 'start'}
                    onClick={() => void connection.handleStartDesktop()}
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{t('ws.desktop.startBtn')}</span>
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" loading={statusLoading} onClick={() => void connection.fetchStatus()}>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t('ws.desktop.recheckBtn')}</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <DesktopCanvasView
            canvasRef={canvasRef}
            desktopSize={connection.desktopSize}
            wsState={connection.wsState}
            wsError={connection.wsError}
            onPointerDown={input.handlePointerDown}
            onPointerMove={input.handlePointerMove}
            onPointerUp={input.handlePointerUp}
            onKeyDown={input.handleKeyDown}
            onKeyUp={input.handleKeyUp}
            onBlur={input.handleCanvasBlur}
            onReconnect={connection.handleReconnect}
          />
        )}
      </div>
    </aside>
  );
};
