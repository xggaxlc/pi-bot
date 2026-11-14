import React, { useMemo } from 'react';
import {
  Maximize2,
  Minimize2,
  Monitor,
  Power,
  RefreshCw,
  RotateCw,
  Send,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { DesktopQualityMode, DesktopStatus } from '../../types';
import { cn } from '../../lib/utils';
import { Hint } from '../../components/Tooltip';
import { Button } from '../../ui/Button';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl';
import {
  DESKTOP_SHORTCUTS,
  formatBandwidth,
  resolveDesktopStatusBadge,
  type DesktopSize,
  type WsConnectionState,
} from './desktopHelpers';
import type { DesktopActionBusy } from './useDesktopConnection';

const QUALITY_OPTIONS: SegmentedOption<DesktopQualityMode>[] = [
  { value: 'hd', label: '高清' },
  { value: 'saver', label: '省流' },
];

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
  const statusBadge = useMemo(
    () =>
      resolveDesktopStatusBadge({
        paused,
        wsState,
        statusLoading,
        status,
        manuallyStopped,
      }),
    [paused, wsState, statusLoading, status, manuallyStopped],
  );

  return (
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
            onChange={onQualityChange}
            options={QUALITY_OPTIONS}
            aria-label="桌面画质切换"
          />

          <Hint label={fullscreen ? '退出全屏' : '全屏显示'}>
            <Button
              variant="ghost"
              size="xs"
              onClick={onToggleFullscreen}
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
              onClick={onRestartDesktop}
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
                onClick={onStopDesktop}
                aria-label="停止桌面"
              >
                <Power className="w-3.5 h-3.5" />
              </Button>
            </Hint>
          )}

          <Hint label="收起并省流断开">
            <Button variant="secondary" size="xs" onClick={onClose} aria-label="收起并省流断开">
              <X className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">收起并省流断开</span>
            </Button>
          </Hint>
        </div>
      </div>

      {/* 第二行：中文/快捷文字输入与系统快捷键 */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-[var(--bg-surface)]">
        <form onSubmit={onSendQuickText} className="flex items-center gap-1.5 flex-1 min-w-[180px]">
          <input
            type="text"
            value={quickText}
            onChange={(e) => onQuickTextChange(e.target.value)}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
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
              onClick={() => onShortcut(sc.keys)}
              className="h-6 px-2 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
            >
              {sc.label}
            </button>
          ))}

          <Hint label="强制刷新整屏画面">
            <button
              type="button"
              disabled={wsState !== 'connected'}
              onClick={onRefreshScreen}
              aria-label="刷新画面"
              className="h-6 w-6 inline-flex items-center justify-center rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </Hint>
        </div>
      </div>
    </div>
  );
};
