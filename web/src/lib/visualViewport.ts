import { useEffect, useState } from 'react';

export interface VisualViewportMetrics {
  innerHeight: number;
  height: number;
  offsetTop: number;
  scale?: number;
}

export interface VisualViewportAdjustment {
  height: number;
  offsetTop: number;
}

const KEYBOARD_THRESHOLD_PX = 80;

/**
 * Compute viewport height & top offset when a mobile soft keyboard shrinks
 * `window.visualViewport` relative to the layout viewport (`window.innerHeight`).
 * Returns `null` when no keyboard compression is active (or during pinch-zoom).
 */
export function computeVisualViewportAdjustment(
  metrics: VisualViewportMetrics,
): VisualViewportAdjustment | null {
  if (metrics.scale !== undefined && Math.abs(metrics.scale - 1) >= 0.05) {
    return null;
  }
  if (!Number.isFinite(metrics.innerHeight) || !Number.isFinite(metrics.height)) {
    return null;
  }
  if (metrics.height <= 0 || metrics.innerHeight <= 0) {
    return null;
  }

  const delta = metrics.innerHeight - metrics.height;
  if (delta <= KEYBOARD_THRESHOLD_PX) {
    return null;
  }

  return {
    height: Math.round(metrics.height),
    offsetTop: Math.max(0, Math.round(metrics.offsetTop || 0)),
  };
}

/**
 * SSR-safe hook tracking mobile `visualViewport` compression so soft keyboards
 * keep the composer pinned above the keyboard without pushing it off-screen.
 */
export function useVisualViewport(): VisualViewportAdjustment | null {
  const [adjustment, setAdjustment] = useState<VisualViewportAdjustment | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;

    const update = () => {
      const next = computeVisualViewportAdjustment({
        innerHeight: window.innerHeight,
        height: vv.height,
        offsetTop: vv.offsetTop,
        scale: vv.scale,
      });
      setAdjustment((prev) => {
        if (prev === null && next === null) return prev;
        if (prev && next && prev.height === next.height && prev.offsetTop === next.offsetTop) {
          return prev;
        }
        return next;
      });
    };

    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('resize', update);

    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return adjustment;
}
