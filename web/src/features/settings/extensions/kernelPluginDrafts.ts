import type { ExtensionScope, KernelPluginView } from '../../../types';

export interface DraftSection<T> {
  drafts: Record<string, T>;
  bases: Record<string, T>;
}

function equalValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => equalValue(item, b[i]));
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bRecord, key) &&
      equalValue(aRecord[key], bRecord[key]),
  );
}

export function isScopeDraftDirty(
  drafts: Record<string, ExtensionScope>,
  bases: Record<string, ExtensionScope>,
  id: string,
  fallback?: ExtensionScope,
): boolean {
  const draft = drafts[id] ?? fallback;
  if (draft === undefined) return false;
  const base = bases[id];
  return base === undefined ? drafts[id] !== undefined : !equalValue(draft, base);
}

export function isConfigDraftDirty(
  drafts: Record<string, Record<string, unknown>>,
  bases: Record<string, Record<string, unknown>>,
  id: string,
  fallback?: Record<string, unknown>,
): boolean {
  const draft = drafts[id] ?? fallback;
  if (draft === undefined) return false;
  const base = bases[id];
  return base === undefined ? drafts[id] !== undefined : !equalValue(draft, base);
}

/**
 * Merge one section (scope or config) from a fresh server snapshot:
 * clean (or uninitialized) drafts follow the server value; dirty drafts are kept.
 */
export function mergeDraftSection<T>(
  prev: DraftSection<T>,
  nextPlugins: KernelPluginView[],
  select: (p: KernelPluginView) => T,
  clone: (value: T) => T,
  isDirty: (drafts: Record<string, T>, bases: Record<string, T>, id: string) => boolean,
): DraftSection<T> {
  const drafts: Record<string, T> = {};
  const bases: Record<string, T> = {};
  for (const p of nextPlugins) {
    bases[p.id] = clone(select(p));
    drafts[p.id] =
      prev.drafts[p.id] !== undefined && isDirty(prev.drafts, prev.bases, p.id)
        ? prev.drafts[p.id]
        : clone(select(p));
  }
  return { drafts, bases };
}

/**
 * After a successful save of one section: advance base to the server-confirmed value.
 * Only overwrite the draft when it was not edited again while the request was in flight.
 */
export function applySavedSection<T>(
  prev: DraftSection<T>,
  id: string,
  submitted: T,
  confirmed: T,
  clone: (value: T) => T,
): DraftSection<T> {
  const current = prev.drafts[id];
  const untouched = current === undefined || equalValue(current, submitted);
  return {
    bases: { ...prev.bases, [id]: clone(confirmed) },
    drafts: untouched ? { ...prev.drafts, [id]: clone(confirmed) } : prev.drafts,
  };
}

/**
 * Per-key latest-request guard: only the most recently started request for a key
 * may commit state updates (on success or failure). Calling `invalidate(key)`
 * supersedes any in-flight request for that key without starting a new one.
 */
export interface KeyedLatestGuard {
  begin(key: string): number;
  isLatest(key: string, token: number): boolean;
  invalidate(key: string): void;
}

export function createKeyedLatestGuard(): KeyedLatestGuard {
  const seqByKey = new Map<string, number>();
  const bump = (key: string): number => {
    const next = (seqByKey.get(key) ?? 0) + 1;
    seqByKey.set(key, next);
    return next;
  };
  return {
    begin: bump,
    isLatest: (key, token) => seqByKey.get(key) === token,
    invalidate: (key) => {
      bump(key);
    },
  };
}
