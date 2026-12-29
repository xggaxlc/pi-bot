import { useSyncExternalStore } from 'react';
import { t } from '../lib/i18n';

export const ACTION_NOTICE_DURATION_MS = 6_000;
const MAX_DETAIL_CHARS = 160;

export interface ActionNotice {
  id: number;
  tone: 'error';
  text: string;
}

let notice: ActionNotice | null = null;
let nextId = 1;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
const reportedErrors = new WeakSet<object>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function clearDismissTimer(): void {
  if (dismissTimer !== undefined) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
}

/** Treat standard fetch/XHR cancellations as user-initiated rather than errors. */
export function isUserCancelledError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}

/** Extract a concise, single-line failure reason for transient UI notices. */
export function formatActionErrorDetail(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
          ? (err as { message: string }).message
          : '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return t('common.unknownError');
  return compact.length > MAX_DETAIL_CHARS ? `${compact.slice(0, MAX_DETAIL_CHARS - 1)}…` : compact;
}

/**
 * Show a brief error notice for a user-triggered action failure.
 * Returns false (no-op) for user cancellations and already-reported error instances.
 */
export function reportActionError(label: string, err: unknown): boolean {
  if (isUserCancelledError(err)) return false;
  if (err && typeof err === 'object') {
    if (reportedErrors.has(err)) return false;
    reportedErrors.add(err);
  }
  const detail = formatActionErrorDetail(err);
  const text = label ? `${label}: ${detail}` : detail;
  notice = { id: nextId++, tone: 'error', text };
  clearDismissTimer();
  dismissTimer = setTimeout(() => {
    dismissTimer = undefined;
    if (notice) {
      notice = null;
      notify();
    }
  }, ACTION_NOTICE_DURATION_MS);
  notify();
  return true;
}

export function clearActionNotice(): void {
  clearDismissTimer();
  if (!notice) return;
  notice = null;
  notify();
}

export function getActionNotice(): ActionNotice | null {
  return notice;
}

export function subscribeActionNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActionNotice(): ActionNotice | null {
  return useSyncExternalStore(subscribeActionNotice, getActionNotice, getActionNotice);
}
