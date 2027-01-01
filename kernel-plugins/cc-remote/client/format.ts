import type { CcRemoteStatusResponse, DoctorResult } from '../shared/types';

export function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isInstallActive(status: CcRemoteStatusResponse | null): boolean {
  const phase = status?.installJob.phase;
  return phase === 'downloading' || phase === 'verifying' || phase === 'installing';
}

export interface ApiErrorLike {
  message?: string;
  body?: { error?: string; doctor?: DoctorResult; bots?: Array<{ id: string; name: string }> };
}

export function extractApiError(err: unknown, fallback: string): string {
  const e = err as ApiErrorLike | null;
  if (e?.body?.error) return e.body.error;
  if (typeof e?.message === 'string' && e.message) return e.message;
  return fallback;
}
