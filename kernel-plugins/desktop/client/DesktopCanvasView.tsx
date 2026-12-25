import React from 'react';
import { Button, useI18n } from 'pi-bot/client';
import type { DesktopSize, WsConnectionState } from './helpers';
import { getDesktopCopy } from './i18n';
import { RefreshCwIcon } from './icons';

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
  const { locale } = useI18n();
  const copy = getDesktopCopy(locale);

  return (
    <div className="pibot-desktop-canvas-wrap">
      <canvas
        ref={canvasRef}
        width={desktopSize.width}
        height={desktopSize.height}
        tabIndex={0}
        aria-label={copy.canvasAria}
        style={{ aspectRatio: `${desktopSize.width} / ${desktopSize.height}` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={onBlur}
        onContextMenu={(e) => e.preventDefault()}
        className="pibot-desktop-canvas"
      />

      {wsState === 'connecting' && (
        <div className="pibot-desktop-overlay pibot-desktop-overlay--connecting">
          <div className="pibot-desktop-connecting-pill">
            <span className="pibot-desktop-spinner pibot-desktop-spinner--sm" aria-hidden="true" />
            <span>{copy.connecting}</span>
          </div>
        </div>
      )}

      {(wsState === 'disconnected' || wsState === 'error') && (
        <div className="pibot-desktop-overlay pibot-desktop-overlay--disconnected">
          <div className="pibot-desktop-card">
            <div className="pibot-desktop-card-title">
              {wsState === 'error' ? copy.connError : copy.disconnected}
            </div>
            {wsError && <p className="pibot-desktop-card-desc">{wsError}</p>}
            <Button variant="primary" size="sm" onClick={onReconnect}>
              <RefreshCwIcon className="pibot-desktop-icon-sm" />
              <span>{copy.reconnect}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
