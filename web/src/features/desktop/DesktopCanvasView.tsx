import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../../ui/Button';
import type { DesktopSize, WsConnectionState } from './desktopHelpers';
import { useI18n } from '../../lib/i18n';

export interface DesktopCanvasViewProps {
  canvasRef: React.RefObject<HTMLCanvasElement>;
  desktopSize: DesktopSize;
  wsState: WsConnectionState;
  wsError: string | null;
  onPointerDown: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLCanvasElement>) => void;
  onKeyUp: (e: React.KeyboardEvent<HTMLCanvasElement>) => void;
  onBlur: () => void;
  onReconnect: () => void;
}

export const DesktopCanvasView: React.FC<DesktopCanvasViewProps> = ({
  canvasRef,
  desktopSize,
  wsState,
  wsError,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onKeyDown,
  onKeyUp,
  onBlur,
  onReconnect,
}) => {
  const { t } = useI18n();
  return (
    <div className="flex-1 min-h-0 flex items-center justify-center bg-[var(--bg-canvas)] overflow-hidden relative p-1 sm:p-2">
      <canvas
        ref={canvasRef}
        width={desktopSize.width}
        height={desktopSize.height}
        tabIndex={0}
        aria-label={t('ws.desktop.canvasAria')}
        style={{ aspectRatio: `${desktopSize.width} / ${desktopSize.height}` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={onBlur}
        onContextMenu={(e) => e.preventDefault()}
        className="max-w-full max-h-full w-auto h-auto rounded-[var(--radius-sm)] shadow-lg bg-black outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] touch-none cursor-default"
      />

      {wsState === 'connecting' && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/45 backdrop-blur-[1px] pointer-events-none">
          <div className="inline-flex items-center gap-2 rounded-full bg-[color-mix(in_srgb,var(--bg-elevated)_95%,transparent)] border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-primary)] shadow-md">
            <span
              className="size-3.5 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--accent-brand)]"
              aria-hidden="true"
            />
            <span>{t('ws.desktop.connecting')}</span>
          </div>
        </div>
      )}

      {(wsState === 'disconnected' || wsState === 'error') && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4">
          <div className="max-w-xs w-full rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 text-center space-y-3 shadow-lg">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              {wsState === 'error' ? t('ws.desktop.connError') : t('ws.desktop.disconnected')}
            </div>
            {wsError && <p className="text-xs text-[var(--text-secondary)] break-words">{wsError}</p>}
            <Button variant="primary" size="sm" onClick={onReconnect}>
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('ws.desktop.reconnect')}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
