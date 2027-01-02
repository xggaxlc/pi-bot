import { useEffect, useRef, useState } from 'react';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Centralized exit animation unmount windows (ms).
 * Each value stays strictly above its paired CSS exit animation duration so
 * closing animations always finish before React unmounts the DOM node.
 */
export const DIALOG_EXIT_MS = 260;
export const DIALOG_HOST_EXIT_MS = 280;
export const SHEET_EXIT_MS = 260;
export const SHEET_HOST_EXIT_MS = 280;
export const POPOVER_EXIT_MS = 140;
export const COLLAPSE_EXIT_MS = 240;
/** Matches --pb-dur-toast-out (160ms) with margin before unmount. */
export const TOAST_EXIT_MS = 180;
/** Matches --pb-dur-banner-out (140ms) with margin before unmount. */
export const BANNER_EXIT_MS = 160;

/**
 * Delays unmount for `exitMs` when `open` transitions from true to false so CSS
 * exit animations can finish, while staying SSR-safe (initial `open=false` mounts
 * nothing; initial `open=true` renders immediately).
 */
export function usePresence(open: boolean, exitMs = 160): { present: boolean; visible: boolean } {
  const [mounted, setMounted] = useState<boolean>(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const delay = prefersReducedMotion() ? 0 : Math.max(0, exitMs);
    if (delay === 0) {
      setMounted(false);
      return;
    }
    const timer = globalThis.setTimeout(() => {
      setMounted(false);
    }, delay);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [open, mounted, exitMs]);

  return {
    present: open || mounted,
    visible: open,
  };
}

/**
 * Value-backed variant of {@link usePresence} that preserves the last non-null
 * value in a ref across the exit animation window until unmount.
 */
export function usePresenceValue<T>(
  value: T | null | undefined,
  exitMs = 160,
): { present: boolean; visible: boolean; value: T | null | undefined } {
  const hasValue = value !== null && value !== undefined;
  const { present, visible } = usePresence(hasValue, exitMs);
  const lastValueRef = useRef<T | null | undefined>(value);

  if (hasValue) {
    lastValueRef.current = value;
  } else if (!present) {
    lastValueRef.current = value;
  }

  return {
    present,
    visible,
    value: hasValue ? value : present ? lastValueRef.current : value,
  };
}
