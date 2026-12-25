import React, { useMemo } from 'react';
import { Button, Hint, SegmentedControl, cn, useI18n } from 'pi-bot/client';
import type { DesktopQualityMode, DesktopStatus } from '../shared/types.js';
import {
  DESKTOP_SHORTCUTS,
  formatBandwidth,
  resolveDesktopStatusBadge,
  type DesktopSize,
  type WsConnectionState,
} from './helpers';
import { getDesktopCopy } from './i18n';
import {
  Maximize2Icon,
  Minimize2Icon,
  MonitorIcon,
  PowerIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SendIcon,
  WifiIcon,
  WifiOffIcon,
  XIcon,
} from './icons';
import type { DesktopActionBusy } from './useConnection';

export interface DesktopToolbarProps {
  status: DesktopStatus | null;
  statusLoading: boolean;
  wsState: WsConnectionState;
  paused: boolean;
  manuallyStopped: boolean;
  bandwidthBps: number;
  desktopSize: DesktopSize;
  quality: DesktopQualityMode;
  fullscreen: boolean;
  actionBusy: DesktopActionBusy;
  quickText: string;
  onQualityChange: (mode: DesktopQualityMode) => void;
  onToggleFullscreen: () => void;
  onRestartDesktop: () => void;
  onStopDesktop: () => void;
  onClose: () => void;
  onQuickTextChange: (text: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onSendQuickText: (e: React.FormEvent) => void;
  onShortcut: (keys: number[]) => void;
  onRefreshScreen: () => void;
}

export const DesktopToolbar: React.FC<DesktopToolbarProps> = ({
  status,
  statusLoading,
  wsState,
  paused,
  manuallyStopped,
  bandwidthBps,
  desktopSize,
  quality,
  fullscreen,
  actionBusy,
  quickText,
  onQualityChange,
  onToggleFullscreen,
  onRestartDesktop,
  onStopDesktop,
  onClose,
  onQuickTextChange,
  onCompositionStart,
  onCompositionEnd,
  onSendQuickText,
  onShortcut,
  onRefreshScreen,
}) => {
  const { locale } = useI18n();
  const copy = getDesktopCopy(locale);
  const qualityOptions: Array<{ value: DesktopQualityMode; label: string }> = [
    { value: 'hd', label: copy.qualHd },
    { value: 'saver', label: copy.qualSaver },
  ];
  const statusBadge = useMemo(
    () =>
      resolveDesktopStatusBadge({
        paused,
        wsState,
        statusLoading,
        status,
        manuallyStopped,
        locale,
      }),
    [paused, wsState, statusLoading, status, manuallyStopped, locale],
  );

  return (
    <div data-desktop-toolbar="" className="pibot-desktop-toolbar">
      <div className="pibot-desktop-toolbar-inner">
        <div className="pibot-desktop-toolbar-left">
          <div className="pibot-desktop-brand-icon">
            <MonitorIcon />
          </div>
          <h3 className="pibot-desktop-title">{copy.title}</h3>
          <span className={statusBadge.pill}>
            <span className={statusBadge.dot} />
            <span>{statusBadge.label}</span>
          </span>
          <span className="pibot-desktop-bandwidth">
            {wsState === 'connected' ? (
              <WifiIcon className="pibot-desktop-wifi-on" />
            ) : (
              <WifiOffIcon className="pibot-desktop-wifi-off" />
            )}
            <span>{formatBandwidth(bandwidthBps)}</span>
          </span>
          {status?.installed && (
            <span className="pibot-desktop-resolution">
              {desktopSize.width}×{desktopSize.height}
            </span>
          )}
        </div>

        <div className="pibot-desktop-toolbar-center">
          <form onSubmit={onSendQuickText} className="pibot-desktop-quick-form">
            <input
              type="text"
              value={quickText}
              onChange={(e) => onQuickTextChange(e.target.value)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              placeholder={copy.quickTextPh}
              aria-label={copy.quickTextAria}
              className="pibot-desktop-quick-input"
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              disabled={!quickText || wsState !== 'connected'}
              aria-label={copy.sendTextAria}
              className={cn('pibot-desktop-btn-compact')}
            >
              <SendIcon className="pibot-desktop-icon-xs" />
              <span className="pibot-desktop-btn-label-sm">{copy.sendBtn}</span>
            </Button>
          </form>

          <div className="pibot-desktop-shortcuts">
            {DESKTOP_SHORTCUTS.map((sc) => (
              <button
                key={sc.id}
                type="button"
                disabled={wsState !== 'connected'}
                onClick={() => onShortcut(sc.keys)}
                className="pibot-desktop-shortcut-btn"
              >
                {sc.label}
              </button>
            ))}
          </div>
        </div>

        <div className="pibot-desktop-toolbar-right">
          <SegmentedControl
            size="xs"
            value={quality}
            onChange={onQualityChange}
            options={qualityOptions}
            aria-label={copy.qualityAria}
          />

          <Hint label={copy.refreshHint}>
            <Button
              variant="ghost"
              size="xs"
              disabled={wsState !== 'connected'}
              onClick={onRefreshScreen}
              aria-label={copy.refreshAria}
            >
              <RefreshCwIcon className="pibot-desktop-icon-sm" />
            </Button>
          </Hint>

          <Hint label={fullscreen ? copy.exitFsHint : copy.enterFsHint}>
            <Button
              variant="ghost"
              size="xs"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? copy.exitFsBtn : copy.enterFsBtn}
            >
              {fullscreen ? (
                <Minimize2Icon className="pibot-desktop-icon-sm" />
              ) : (
                <Maximize2Icon className="pibot-desktop-icon-sm" />
              )}
              <span className="pibot-desktop-btn-label-2xl">
                {fullscreen ? copy.exitFsBtn : copy.enterFsBtn}
              </span>
            </Button>
          </Hint>

          <Hint label={copy.restartHint}>
            <Button
              variant="ghost"
              size="xs"
              loading={actionBusy === 'restart'}
              disabled={!status?.installed || !status?.managed || actionBusy !== null}
              onClick={onRestartDesktop}
              aria-label={copy.restartBtn}
            >
              <RotateCwIcon className="pibot-desktop-icon-sm" />
              <span className="pibot-desktop-btn-label-2xl">{copy.restartBtn}</span>
            </Button>
          </Hint>

          {status?.managed && status?.running && !manuallyStopped && (
            <Hint label={copy.stopHint}>
              <Button
                variant="ghost"
                size="xs"
                loading={actionBusy === 'stop'}
                disabled={actionBusy !== null}
                onClick={onStopDesktop}
                aria-label={copy.stopBtn}
              >
                <PowerIcon className="pibot-desktop-icon-sm" />
              </Button>
            </Hint>
          )}

          <Hint label={copy.collapseHint}>
            <Button variant="secondary" size="xs" onClick={onClose} aria-label={copy.collapseHint}>
              <XIcon className="pibot-desktop-icon-sm" />
              <span className="pibot-desktop-btn-label-xl">{copy.collapseBtn}</span>
            </Button>
          </Hint>
        </div>
      </div>
    </div>
  );
};
