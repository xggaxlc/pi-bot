import React, { useEffect, useRef, useState } from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { SHEET_EXIT_MS, usePresence } from '../lib/usePresence';
import { cn } from '../lib/utils';
import type { BotConfig } from '../types';
import {
  panelRegistry,
  resolvePluginText,
  usePluginPanels,
  type PanelRegistry,
  type RegisteredWorkspacePanel,
} from './workbenchRegistry';

function panelWidthKey(key: string): string {
  return `pi-panel-width:${key}`;
}

export function clampWorkspacePanelWidth(
  raw: number,
  minWidth: number,
  maxWidthRatio: number,
  viewportWidth?: number,
): number {
  const safe = Number.isFinite(raw) ? raw : minWidth;
  if (!viewportWidth || !Number.isFinite(viewportWidth)) {
    return Math.max(minWidth, Math.round(safe));
  }
  const maxWidth = Math.max(minWidth + 60, Math.floor(viewportWidth * maxWidthRatio));
  return Math.max(minWidth, Math.min(maxWidth, Math.round(safe)));
}

function readStoredWidth(panel: RegisteredWorkspacePanel): number {
  if (typeof window === 'undefined') return panel.defaultWidth;
  try {
    const raw = window.localStorage.getItem(panelWidthKey(panel.key));
    if (!raw) return panel.defaultWidth;
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampWorkspacePanelWidth(parsed, panel.minWidth, panel.maxWidthRatio, window.innerWidth)
      : panel.defaultWidth;
  } catch {
    return panel.defaultWidth;
  }
}

interface WorkspacePanelFrameProps {
  panel: RegisteredWorkspacePanel;
  open: boolean;
  onClose: () => void;
  activeBot: BotConfig | null;
  conversationId: string | null;
}

const WorkspacePanelFrame: React.FC<WorkspacePanelFrameProps> = ({
  panel,
  open,
  onClose,
  activeBot,
  conversationId,
}) => {
  const { present, visible } = usePresence(open, SHEET_EXIT_MS);
  const [fullscreen, setFullscreen] = useState(false);
  const [width, setWidth] = useState(() => readStoredWidth(panel));
  const [resizing, setResizing] = useState(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!open) return;
    return () => {
      resizeCleanupRef.current?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResize = () => {
      setWidth((prev) =>
        clampWorkspacePanelWidth(prev, panel.minWidth, panel.maxWidthRatio, window.innerWidth),
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, panel.minWidth, panel.maxWidthRatio]);

  if (!present) return null;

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
      latestWidth = clampWorkspacePanelWidth(
        startWidth + delta,
        panel.minWidth,
        panel.maxWidthRatio,
        window.innerWidth,
      );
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
        window.localStorage.setItem(panelWidthKey(panel.key), String(latestWidth));
      } catch {
        // ignore storage errors
      }
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleClose = () => {
    setFullscreen(false);
    onClose();
  };

  const title = resolvePluginText(panel.title, panel.id);
  const PanelComponent = panel.component;

  return (
    <aside
      data-plugin-panel={panel.id}
      style={
        !fullscreen
          ? ({ '--plugin-panel-w': `${width}px` } as React.CSSProperties)
          : undefined
      }
      aria-label={title}
      className={cn(
        'flex flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] border-l border-[var(--border-subtle)] select-none',
        visible
          ? 'animate-sheet-right md:animate-in md:fade-in'
          : 'animate-sheet-right-out md:animate-out md:fade-out pointer-events-none',
        fullscreen
          ? 'fixed inset-0 z-50 w-full h-[100dvh]'
          : cn(
              'fixed inset-0 z-50 w-full h-[100dvh]',
              'md:relative md:inset-auto md:h-full md:w-[var(--plugin-panel-w,640px)] md:max-w-[72%] md:min-w-0 md:z-20 md:flex-shrink-0',
              resizing ? 'transition-none' : 'md:transition-[width] md:duration-100',
            ),
      )}
    >
      {!fullscreen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={title}
          onPointerDown={startResize}
          className="hidden md:flex absolute inset-y-0 -left-1 w-2 cursor-col-resize items-center justify-center group z-30"
        >
          <div
            className={cn(
              'w-[2px] h-12 rounded-full transition-colors',
              resizing
                ? 'bg-[var(--accent-brand)]'
                : 'bg-transparent group-hover:bg-[var(--border-strong)]',
            )}
          />
        </div>
      )}

      <ErrorBoundary
        title={panel.errorTitle ?? title}
        fallback={(error) => (
          <div
            role="alert"
            data-plugin-panel-error={panel.pluginId}
            className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3"
          >
            <div className="max-w-sm w-full rounded-[var(--radius-xl)] border border-rose-500/25 bg-rose-500/5 p-5 space-y-2">
              <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                [{panel.pluginId}] {title}
              </div>
              <p className="text-xs text-[var(--text-secondary)] break-words">
                {error.message || 'Plugin panel error'}
              </p>
              <button
                type="button"
                onClick={handleClose}
                className="px-3 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        )}
      >
        <PanelComponent
          open={open}
          visible={visible}
          fullscreen={fullscreen}
          onClose={handleClose}
          onToggleFullscreen={() => setFullscreen((prev) => !prev)}
          activeBot={activeBot}
          conversationId={conversationId}
        />
      </ErrorBoundary>
    </aside>
  );
};

export interface WorkspacePanelDockProps {
  activeBot: BotConfig | null;
  conversationId: string | null;
  registry?: PanelRegistry;
}

/**
 * Generic dockable split-pane container for plugin-registered workspace panels.
 */
export const WorkspacePanelDock: React.FC<WorkspacePanelDockProps> = ({
  activeBot,
  conversationId,
  registry = panelRegistry,
}) => {
  const { panels, isOpen, close } = usePluginPanels(activeBot?.id, registry);
  if (panels.length === 0) return null;

  return (
    <>
      {panels.map((panel) => (
        <WorkspacePanelFrame
          key={panel.key}
          panel={panel}
          open={isOpen(panel.key)}
          onClose={() => close(panel.key)}
          activeBot={activeBot}
          conversationId={conversationId}
        />
      ))}
    </>
  );
};
