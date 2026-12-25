import React, { useRef } from 'react';
import { Button, useI18n } from 'pi-bot/client';
import type { DesktopQualitySetting, DesktopStatus } from '../shared/types.js';
import { DesktopCanvasView } from './DesktopCanvasView';
import { DesktopSetupGuide } from './DesktopSetupGuide';
import { DesktopToolbar } from './DesktopToolbar';
import { getDesktopCopy } from './i18n';
import { AlertCircleIcon, MonitorIcon, PauseIcon, PlayIcon, RefreshCwIcon } from './icons';
import { useDesktopConnection } from './useConnection';
import { useDesktopInput } from './useInput';

export interface DesktopViewProps {
  open: boolean;
  visible?: boolean;
  fullscreen: boolean;
  onClose: () => void;
  onToggleFullscreen: () => void;
  initialStatus?: DesktopStatus | null;
  initialPaused?: boolean;
  defaultQuality?: DesktopQualitySetting;
}

export const DesktopView: React.FC<DesktopViewProps> = ({
  open,
  fullscreen,
  onClose,
  onToggleFullscreen,
  initialStatus = null,
  initialPaused = false,
  defaultQuality = 'auto',
}) => {
  const { locale } = useI18n();
  const copy = getDesktopCopy(locale);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const connection = useDesktopConnection({
    open,
    initialStatus,
    initialPaused,
    defaultQuality,
    canvasRef,
  });

  const input = useDesktopInput({
    canvasRef,
    sendWsJson: connection.sendWsJson,
    shouldConnectWs: connection.shouldConnectWs,
    isRunning: Boolean(connection.status?.running),
    canInteractStream: connection.canInteractStream,
  });

  const { status, statusLoading, statusError, paused, actionBusy, actionError } = connection;

  return (
    <div className="pibot-desktop-root">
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
        onToggleFullscreen={onToggleFullscreen}
        onRestartDesktop={() => void connection.handleRestartDesktop()}
        onStopDesktop={() => void connection.handleStopDesktop()}
        onClose={onClose}
        onQuickTextChange={input.setQuickText}
        onCompositionStart={input.handleCompositionStart}
        onCompositionEnd={input.handleCompositionEnd}
        onSendQuickText={input.handleSendQuickText}
        onShortcut={input.handleShortcut}
        onRefreshScreen={() => connection.sendWsJson({ type: 'refresh' })}
      />

      {actionError && (
        <div className="pibot-desktop-error-bar">
          <div className="pibot-desktop-error-bar-msg">
            <AlertCircleIcon className="pibot-desktop-icon-sm" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => connection.setActionError(null)}
            className="pibot-desktop-error-dismiss"
          >
            {copy.dismiss}
          </button>
        </div>
      )}

      <div className="pibot-desktop-body">
        {paused ? (
          <div className="pibot-desktop-center-state">
            <div className="pibot-desktop-card">
              <div className="pibot-desktop-card-icon pibot-desktop-card-icon--amber">
                <PauseIcon className="pibot-desktop-icon-sm" />
              </div>
              <h4 className="pibot-desktop-card-title">{copy.pausedTitle}</h4>
              <p className="pibot-desktop-card-desc">{copy.pausedDesc}</p>
              <Button variant="primary" size="sm" onClick={connection.handleResumeFromPause}>
                <PlayIcon className="pibot-desktop-icon-sm" />
                <span>{copy.resumeConn}</span>
              </Button>
            </div>
          </div>
        ) : statusLoading && !status ? (
          <div className="pibot-desktop-center-state">
            <span className="pibot-desktop-spinner" aria-hidden="true" />
            <div className="pibot-desktop-card-desc">{copy.checkingEnv}</div>
          </div>
        ) : statusError && !status ? (
          <div className="pibot-desktop-center-state">
            <div className="pibot-desktop-card pibot-desktop-card--danger">
              <div className="pibot-desktop-card-title pibot-desktop-card-title--danger">
                {copy.statusError}
              </div>
              <p className="pibot-desktop-card-desc">{statusError}</p>
              <Button variant="secondary" size="sm" onClick={() => void connection.fetchStatus()}>
                <RefreshCwIcon className="pibot-desktop-icon-sm" />
                <span>{copy.retry}</span>
              </Button>
            </div>
          </div>
        ) : status && !status.supported ? (
          <div className="pibot-desktop-center-state">
            <div className="pibot-desktop-card">
              <MonitorIcon className="pibot-desktop-icon-lg" />
              <div className="pibot-desktop-card-title">{copy.unsupported}</div>
              <p className="pibot-desktop-card-desc">{status.message}</p>
            </div>
          </div>
        ) : status && !status.installed ? (
          <DesktopSetupGuide
            status={status}
            actionBusy={actionBusy}
            onRunSetup={() => void connection.handleRunSetup()}
          />
        ) : !connection.canInteractStream ? (
          <div className="pibot-desktop-center-state">
            <div className="pibot-desktop-card">
              <div className="pibot-desktop-card-icon">
                <MonitorIcon className="pibot-desktop-icon-sm" />
              </div>
              <h4 className="pibot-desktop-card-title">
                {status?.managed ? copy.serviceStopped : copy.sharingOff}
              </h4>
              <p className="pibot-desktop-card-desc">{status?.message || copy.startServiceHint}</p>
              {status?.managed ? (
                <Button
                  variant="primary"
                  size="sm"
                  loading={actionBusy === 'start'}
                  onClick={() => void connection.handleStartDesktop()}
                >
                  <PlayIcon className="pibot-desktop-icon-sm" />
                  <span>{copy.startBtn}</span>
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={statusLoading}
                  onClick={() => void connection.fetchStatus()}
                >
                  <RefreshCwIcon className="pibot-desktop-icon-sm" />
                  <span>{copy.recheckBtn}</span>
                </Button>
              )}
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
    </div>
  );
};
