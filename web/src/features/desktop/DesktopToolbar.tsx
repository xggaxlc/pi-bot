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
    <div
      data-desktop-toolbar=""
      className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex-shrink-0 pt-[env(safe-area-inset-top,0px)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-h-12 px-3 py-1.5 md:py-1">
        {/* 左侧：标识、状态、带宽与分辨率 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="w-5 h-5 rounded-[var(--radius-sm)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
            <Monitor className="w-3 h-3" />
          </div>
          <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)] leading-none whitespace-nowrap">
            电脑桌面
          </h3>
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none whitespace-nowrap',
              statusBadge.pill,
            )}
          >
            <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', statusBadge.dot)} />
            <span>{statusBadge.label}</span>
          </span>
          <span className="inline-flex items-center gap-1 text-[10.5px] font-mono tabular-nums text-[var(--text-muted)] whitespace-nowrap">
            {wsState === 'connected' ? (
              <Wifi className="w-3 h-3 text-emerald-500" />
            ) : (
              <WifiOff className="w-3 h-3 text-[var(--text-muted)]" />
            )}
            <span>{formatBandwidth(bandwidthBps)}</span>
          </span>
          {status?.installed && (
            <span className="hidden xl:inline text-[10px] font-mono text-[var(--text-muted)] whitespace-nowrap">
              {desktopSize.width}×{desktopSize.height}
            </span>
          )}
        </div>

        {/* 中部：快捷文字输入与系统快捷键 */}
        <div className="flex flex-wrap items-center gap-1.5 flex-1 min-w-[200px] justify-center">
          <form
            onSubmit={onSendQuickText}
            className="flex items-center gap-1 flex-1 min-w-[130px] max-w-[260px]"
          >
            <input
              type="text"
              value={quickText}
              onChange={(e) => onQuickTextChange(e.target.value)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              placeholder="发送文字到电脑…"
              aria-label="发送文字到电脑"
              className="flex-1 min-w-0 h-6 px-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              disabled={!quickText || wsState !== 'connected'}
              aria-label="发送文字"
              className="h-6 px-2"
            >
              <Send className="w-3 h-3" />
              <span className="hidden sm:inline">发送</span>
            </Button>
          </form>

          <div className="flex items-center gap-1 flex-wrap">
            {DESKTOP_SHORTCUTS.map((sc) => (
              <button
                key={sc.id}
                type="button"
                disabled={wsState !== 'connected'}
                onClick={() => onShortcut(sc.keys)}
                className="h-6 px-1.5 rounded-[var(--radius-xs)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[10.5px] font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
              >
                {sc.label}
              </button>
            ))}
          </div>
        </div>

        {/* 右侧：画质、刷新与窗口控制 */}
        <div className="flex items-center gap-1 shrink-0">
          <SegmentedControl
            size="xs"
            value={quality}
            onChange={onQualityChange}
            options={QUALITY_OPTIONS}
            aria-label="桌面画质切换"
          />

          <Hint label="强制刷新整屏画面">
            <Button
              variant="ghost"
              size="xs"
              disabled={wsState !== 'connected'}
              onClick={onRefreshScreen}
              aria-label="刷新画面"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </Button>
          </Hint>

          <Hint label={fullscreen ? '退出全屏' : '全屏显示'}>
            <Button
              variant="ghost"
              size="xs"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? '退出全屏' : '全屏'}
            >
              {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              <span className="hidden 2xl:inline">{fullscreen ? '退出全屏' : '全屏'}</span>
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
              <span className="hidden 2xl:inline">重启桌面</span>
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
              <span className="hidden xl:inline">收起</span>
            </Button>
          </Hint>
        </div>
      </div>
    </div>
  );
};
