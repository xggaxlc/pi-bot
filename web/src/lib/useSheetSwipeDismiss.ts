import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';

export interface UseSheetSwipeDismissOptions {
  enabled: boolean;
  onDismiss: () => void;
  /** Only activate on mobile viewports (< 640px). Defaults to true. */
  mobileOnly?: boolean;
}

export interface UseSheetSwipeDismissResult {
  sheetRef: React.RefObject<HTMLDivElement>;
  overlayRef: React.RefObject<HTMLDivElement>;
  handleTouchStart: (e: React.TouchEvent<HTMLElement>) => void;
  handleTouchEnd: (e: React.TouchEvent<HTMLElement>) => void;
  handleTouchCancel: () => void;
}

const INTERACTIVE_EXCLUDE_SELECTOR =
  'input, textarea, select, button, a, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [contenteditable="true"], [contenteditable=""], [data-no-sheet-drag]';

/** Finger-up velocity is ignored once the last touchmove is older than this. */
const VELOCITY_STALE_MS = 80;

/**
 * CSS custom properties read by the exit keyframes in `styles/animations.css`.
 * A swipe-dismissed sheet/overlay writes its release offset/opacity here so the
 * CSS exit animation continues from that point instead of restarting at 0/1.
 * Keyframes fall back to 0px / 1 when unset, keeping all other consumers intact.
 */
const SHEET_OUT_FROM_Y_VAR = '--pb-sheet-out-from-y';
const OVERLAY_OUT_FROM_OPACITY_VAR = '--pb-fade-out-from';

interface StyleWithVars {
  setProperty?: (name: string, value: string) => void;
  removeProperty?: (name: string) => void;
}

function setStyleVar(target: HTMLElement | null, name: string, value: string | null): void {
  const style = target?.style as unknown as StyleWithVars | undefined;
  if (!style) return;
  if (value === null) style.removeProperty?.(name);
  else style.setProperty?.(name, value);
}

function getScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): HTMLElement | null {
  if (typeof window === 'undefined' || !target || !(target instanceof Element)) return null;
  let el: Element | null = target;
  while (el && el !== boundary) {
    if (el instanceof HTMLElement && el.scrollHeight > el.clientHeight + 1) {
      const style = window.getComputedStyle(el);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        return el;
      }
    }
    el = el.parentElement;
  }
  return null;
}

function isExcludedTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  return Boolean((target as Element).closest(INTERACTIVE_EXCLUDE_SELECTOR));
}

function isHandleTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  return Boolean((target as Element).closest('[data-sheet-handle]'));
}

function isSmallViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth < 640;
}

/**
 * Pure DOM-mutating pull-down-to-dismiss gesture for mobile bottom sheets.
 * Updates `style.translate` and overlay `style.opacity` directly during touchmove
 * to stay on the compositor with zero React re-renders per frame.
 */
export function useSheetSwipeDismiss({
  enabled,
  onDismiss,
  mobileOnly = true,
}: UseSheetSwipeDismissOptions): UseSheetSwipeDismissResult {
  const sheetRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapCleanupRef = useRef<(() => void) | null>(null);
  const removeMoveListenerRef = useRef<(() => void) | null>(null);
  const gestureRef = useRef<{
    active: boolean;
    dragging: boolean;
    isHandle: boolean;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    currentDy: number;
    sheetHeight: number;
    scrollEl: HTMLElement | null;
  }>({
    active: false,
    dragging: false,
    isHandle: false,
    startX: 0,
    startY: 0,
    lastY: 0,
    lastTime: 0,
    velocityY: 0,
    currentDy: 0,
    sheetHeight: 0,
    scrollEl: null,
  });

  const clearSnapTimer = useCallback(() => {
    if (snapTimerRef.current !== null) {
      globalThis.clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  }, []);

  const clearDismissTimer = useCallback(() => {
    if (dismissTimerRef.current !== null) {
      globalThis.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, []);

  const detachMoveListener = useCallback(() => {
    if (removeMoveListenerRef.current) {
      removeMoveListenerRef.current();
      removeMoveListenerRef.current = null;
    }
  }, []);

  const resetGestureState = useCallback(() => {
    const g = gestureRef.current;
    g.active = false;
    g.dragging = false;
    g.velocityY = 0;
    g.currentDy = 0;
    g.scrollEl = null;
  }, []);

  const clearInlineStyles = useCallback(() => {
    const sheet = sheetRef.current;
    const overlay = overlayRef.current;
    if (sheet) {
      if (sheet.dataset) {
        delete sheet.dataset.sheetDragging;
        delete sheet.dataset.swipeDismissing;
      }
      if (sheet.style) {
        sheet.style.transition = '';
        sheet.style.translate = '';
      }
    }
    if (overlay) {
      if (overlay.dataset) delete overlay.dataset.sheetDragging;
      if (overlay.style) {
        overlay.style.transition = '';
        overlay.style.opacity = '';
      }
    }
  }, []);

  // Exit-start vars must survive the enabled=false reset (they feed the CSS exit animation),
  // and are cleared when a fresh gesture/open starts or a rejected dismiss snaps back.
  const clearExitStartVars = useCallback(() => {
    setStyleVar(sheetRef.current, SHEET_OUT_FROM_Y_VAR, null);
    setStyleVar(overlayRef.current, OVERLAY_OUT_FROM_OPACITY_VAR, null);
  }, []);

  const cancelSnapBack = useCallback(() => {
    snapCleanupRef.current?.();
    clearSnapTimer();
  }, [clearSnapTimer]);

  const resetSession = useCallback(() => {
    detachMoveListener();
    clearDismissTimer();
    cancelSnapBack();
    resetGestureState();
    clearInlineStyles();
  }, [cancelSnapBack, clearDismissTimer, clearInlineStyles, detachMoveListener, resetGestureState]);

  // Reset drag/inline state whenever enabled flips (open, close exit handoff, or unmount).
  useEffect(() => {
    resetSession();
    if (!enabled) return;
    clearExitStartVars();
    const sheet = sheetRef.current;
    if (sheet?.dataset) {
      delete sheet.dataset.sheetInteracted;
    }
    const overlay = overlayRef.current;
    if (overlay?.dataset) {
      delete overlay.dataset.sheetInteracted;
    }
    return resetSession;
  }, [enabled, resetSession, clearExitStartVars]);

  const snapBack = useCallback(() => {
    cancelSnapBack();
    clearExitStartVars();
    const sheet = sheetRef.current;
    const overlay = overlayRef.current;
    if (!sheet) {
      clearInlineStyles();
      return;
    }

    delete sheet.dataset.sheetDragging;
    delete sheet.dataset.swipeDismissing;
    sheet.style.transition = 'translate 300ms cubic-bezier(0.32, 0.72, 0, 1)';
    sheet.style.translate = '0 0';
    if (overlay) {
      // Keep CSS enter animation suppressed on the overlay until inline fade-back completes.
      if (overlay.dataset) overlay.dataset.sheetDragging = 'true';
      overlay.style.transition = 'opacity 260ms cubic-bezier(0.22, 1, 0.36, 1)';
      overlay.style.opacity = '1';
    }

    const cleanupInline = () => {
      if (snapCleanupRef.current === cleanupInline) {
        snapCleanupRef.current = null;
      } else {
        return;
      }
      clearSnapTimer();
      sheet.removeEventListener?.('transitionend', onEnd);
      if (sheet.style) {
        sheet.style.transition = '';
        sheet.style.translate = '';
      }
      if (overlay) {
        if (overlay.dataset) delete overlay.dataset.sheetDragging;
        if (overlay.style) {
          overlay.style.transition = '';
          overlay.style.opacity = '';
        }
      }
    };
    const onEnd = (ev: Event) => {
      if ((ev as TransitionEvent).propertyName === 'translate') {
        cleanupInline();
      }
    };
    sheet.addEventListener?.('transitionend', onEnd);
    snapCleanupRef.current = cleanupInline;
    snapTimerRef.current = globalThis.setTimeout(cleanupInline, 350);
  }, [cancelSnapBack, clearExitStartVars, clearInlineStyles, clearSnapTimer]);

  const finishGesture = useCallback(
    (cancelled: boolean) => {
      detachMoveListener();
      const g = gestureRef.current;
      const wasDragging = g.dragging;
      const dy = g.currentDy;
      const lastMoveAt = g.lastTime;
      const velocityY = Date.now() - lastMoveAt > VELOCITY_STALE_MS ? 0 : g.velocityY;
      const sheetHeight = g.sheetHeight;
      resetGestureState();

      if (!wasDragging) return;
      const sheet = sheetRef.current;
      const overlay = overlayRef.current;
      if (!sheet) return;

      delete sheet.dataset.sheetDragging;
      const threshold = Math.min(120, Math.max(48, sheetHeight * 0.25));
      const shouldDismiss =
        !cancelled && enabledRef.current && (dy > threshold || (dy > 28 && velocityY > 0.45));

      if (shouldDismiss) {
        // Do not push the sheet offscreen or set swipeDismissing before the parent accepts:
        // busy guards may keep open=true. Hold at the current pull position and let open=false
        // drive the normal CSS exit animation once accepted.
        cancelSnapBack();
        clearDismissTimer();
        const fromY = Math.max(0, dy);
        const progress = Math.min(1, Math.max(0, dy / Math.max(1, sheetHeight)));
        const overlayOpacity = 1 - progress * 0.85;
        sheet.style.transition = 'none';
        sheet.style.translate = `0 ${fromY}px`;
        // Exit keyframes read these so the CSS exit starts where the finger let go
        // instead of jumping back to translate 0 / opacity 1 on the first frame.
        setStyleVar(sheet, SHEET_OUT_FROM_Y_VAR, `${fromY}px`);
        if (overlay) {
          if (overlay.dataset) overlay.dataset.sheetDragging = 'true';
          overlay.style.transition = 'none';
          overlay.style.opacity = String(overlayOpacity);
          setStyleVar(overlay, OVERLAY_OUT_FROM_OPACITY_VAR, String(overlayOpacity));
        }

        onDismissRef.current();

        dismissTimerRef.current = globalThis.setTimeout(() => {
          dismissTimerRef.current = null;
          if (!enabledRef.current) return;
          const currentSheet = sheetRef.current;
          if (!currentSheet) return;
          if (currentSheet.dataset.state === 'closed' || currentSheet.dataset.sheetOpen === 'false') {
            return;
          }
          // Parent rejected onOpenChange(false): snap back so the still-open modal stays onscreen.
          snapBack();
        }, 0);
        return;
      }

      if (!enabledRef.current) {
        clearInlineStyles();
        return;
      }

      // Snap back while keeping data-sheet-interacted="true" so the enter animation does not replay.
      snapBack();
    },
    [cancelSnapBack, clearDismissTimer, clearInlineStyles, detachMoveListener, resetGestureState, snapBack],
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      if (!enabled) return;
      if (mobileOnly && !isSmallViewport()) return;
      if (e.touches.length !== 1) return;
      const sheet = sheetRef.current;
      if (!sheet) return;
      if (isExcludedTarget(e.target)) return;

      const handle = isHandleTarget(e.target);
      const scrollEl = handle ? null : getScrollableAncestor(e.target, sheet);
      if (scrollEl && scrollEl.scrollTop > 1) return;

      // Settle any previous snap-back (removes its transitionend listener and inline styles) first.
      cancelSnapBack();
      clearDismissTimer();
      clearInlineStyles();
      clearExitStartVars();
      detachMoveListener();

      const touch = e.touches[0]!;
      const now = Date.now();
      const rect = typeof sheet.getBoundingClientRect === 'function' ? sheet.getBoundingClientRect() : { height: 480 };
      const g = gestureRef.current;
      g.active = true;
      g.dragging = false;
      g.isHandle = handle;
      g.startX = touch.clientX;
      g.startY = touch.clientY;
      g.lastY = touch.clientY;
      g.lastTime = now;
      g.velocityY = 0;
      g.currentDy = 0;
      g.sheetHeight = rect.height || 480;
      g.scrollEl = scrollEl;

      const onTouchMove = (moveEvent: Event) => {
        const te = moveEvent as TouchEvent;
        if (!g.active || !enabledRef.current) return;
        if (te.touches.length !== 1) {
          finishGesture(true);
          return;
        }
        const t = te.touches[0]!;
        const dx = t.clientX - g.startX;
        const dy = t.clientY - g.startY;
        const tNow = Date.now();

        if (!g.dragging) {
          if (!g.isHandle) {
            if (g.scrollEl && g.scrollEl.scrollTop > 1) {
              detachMoveListener();
              resetGestureState();
              return;
            }
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            if (Math.abs(dx) > Math.abs(dy) || dy < 0) {
              detachMoveListener();
              resetGestureState();
              return;
            }
          } else {
            if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
            if (Math.abs(dx) > Math.abs(dy) * 1.5) {
              detachMoveListener();
              resetGestureState();
              return;
            }
          }
          g.dragging = true;
          sheet.dataset.sheetInteracted = 'true';
          sheet.dataset.sheetDragging = 'true';
          sheet.style.transition = 'none';
          const overlay = overlayRef.current;
          if (overlay) {
            if (overlay.dataset) {
              // Mirror sheetInteracted so the overlay's enter animation stays suppressed after
              // snap-back cleanup removes sheetDragging (otherwise fade-in replays as a flash).
              overlay.dataset.sheetInteracted = 'true';
              overlay.dataset.sheetDragging = 'true';
            }
            overlay.style.transition = 'none';
          }
        }

        if (te.cancelable && typeof te.preventDefault === 'function') {
          te.preventDefault();
        }

        const dt = tNow - g.lastTime;
        if (dt > 0) {
          const instantV = (t.clientY - g.lastY) / dt;
          g.velocityY = g.velocityY * 0.35 + instantV * 0.65;
        }
        g.lastY = t.clientY;
        g.lastTime = tNow;
        g.currentDy = dy;

        const translateY = dy >= 0 ? dy : -Math.min(18, Math.pow(Math.abs(dy), 0.72));
        sheet.style.translate = `0 ${translateY}px`;
        const overlay = overlayRef.current;
        if (overlay) {
          const progress = Math.min(1, Math.max(0, dy / Math.max(1, g.sheetHeight)));
          overlay.style.opacity = String(1 - progress * 0.85);
        }
      };

      sheet.addEventListener?.('touchmove', onTouchMove, { passive: false });
      removeMoveListenerRef.current = () => {
        sheet.removeEventListener?.('touchmove', onTouchMove);
      };
    },
    [
      enabled,
      mobileOnly,
      cancelSnapBack,
      clearDismissTimer,
      clearExitStartVars,
      clearInlineStyles,
      detachMoveListener,
      finishGesture,
      resetGestureState,
    ],
  );

  const handleTouchEnd = useCallback(
    (_e: React.TouchEvent<HTMLElement>) => {
      finishGesture(false);
    },
    [finishGesture],
  );

  const handleTouchCancel = useCallback(() => {
    finishGesture(true);
  }, [finishGesture]);

  return {
    sheetRef,
    overlayRef,
    handleTouchStart,
    handleTouchEnd,
    handleTouchCancel,
  };
}
