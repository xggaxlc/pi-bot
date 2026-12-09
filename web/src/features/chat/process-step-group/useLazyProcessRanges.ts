import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProcessGroupLazyRange } from '../../../lib/processGroup';
import { api } from '../../../lib/api';
import { processRangePath } from '../../../lib/transcriptSync';
import {
  getCachedProcessRange,
  processRangeCacheKey,
  setCachedProcessRange,
  type CachedProcessRange,
} from '../../../lib/processRangeCache';
import type { ThreadEntry } from '../../../types';
import { t as translate } from '../../../lib/i18n';

interface ProcessRangeResponse {
  entries?: ThreadEntry[];
  hasMore?: boolean;
  nextFromSeq?: number | null;
}

/** 折叠过程组展开时按 `[startSeq, endSeq]` 懒加载明细步骤（D281）。 */
export function useLazyProcessRanges(params: {
  open: boolean;
  lazyRanges: readonly ProcessGroupLazyRange[];
}) {
  const { open, lazyRanges } = params;
  const [loadedMap, setLoadedMap] = useState<Record<string, CachedProcessRange>>({});
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const attemptedRef = useRef<Set<string>>(new Set());

  const rangesKey = lazyRanges
    .map((r) => `${r.conversationId}:${r.startSeq}-${r.endSeq}`)
    .join('|');

  useEffect(() => {
    attemptedRef.current.clear();
    setError(null);
    setLoading(false);
    setLoadingMore(false);
  }, [rangesKey]);

  useEffect(() => {
    if (!open || lazyRanges.length === 0) return;
    const missing: ProcessGroupLazyRange[] = [];
    const hydrated: Record<string, CachedProcessRange> = {};
    for (const range of lazyRanges) {
      const key = processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq);
      const cached = getCachedProcessRange(range.conversationId, range.startSeq, range.endSeq);
      if (cached) {
        hydrated[key] = cached;
        continue;
      }
      if (!attemptedRef.current.has(key)) {
        missing.push(range);
      }
    }
    if (Object.keys(hydrated).length > 0) {
      setLoadedMap((prev) => {
        let changed = false;
        for (const [k, v] of Object.entries(hydrated)) {
          if (prev[k] !== v) {
            changed = true;
            break;
          }
        }
        return changed ? { ...prev, ...hydrated } : prev;
      });
    }
    if (missing.length === 0) return;

    for (const range of missing) {
      attemptedRef.current.add(processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq));
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    void Promise.all(
      missing.map(async (range) => {
        const res = await api<ProcessRangeResponse>(
          processRangePath(range.conversationId, range.startSeq, range.endSeq),
        );
        const value: CachedProcessRange = {
          entries: Array.isArray(res?.entries) ? res.entries : [],
          hasMore: Boolean(res?.hasMore),
          nextFromSeq: typeof res?.nextFromSeq === 'number' ? res.nextFromSeq : null,
        };
        setCachedProcessRange(range.conversationId, range.startSeq, range.endSeq, value);
        return { key: processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq), value };
      }),
    )
      .then((results) => {
        if (cancelled) return;
        setLoadedMap((prev) => {
          const next = { ...prev };
          for (const item of results) next[item.key] = item.value;
          return next;
        });
      })
      .catch(() => {
        if (!cancelled) setError(translate('chat.process.rangeFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, rangesKey, lazyRanges, retryNonce]);

  const retry = useCallback(() => {
    attemptedRef.current.clear();
    setError(null);
    setRetryNonce((n) => n + 1);
  }, []);

  const loadMore = useCallback(async () => {
    if (loadingMore || lazyRanges.length === 0) return;
    let targetRange: ProcessGroupLazyRange | null = null;
    let targetState: CachedProcessRange | null = null;
    for (const range of lazyRanges) {
      const key = processRangeCacheKey(range.conversationId, range.startSeq, range.endSeq);
      const current = loadedMap[key] ?? getCachedProcessRange(range.conversationId, range.startSeq, range.endSeq);
      if (current?.hasMore && current.nextFromSeq !== null) {
        targetRange = range;
        targetState = current;
        break;
      }
    }
    if (!targetRange || !targetState || targetState.nextFromSeq === null) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api<ProcessRangeResponse>(
        processRangePath(targetRange.conversationId, targetState.nextFromSeq, targetRange.endSeq),
      );
      const incoming = Array.isArray(res?.entries) ? res.entries : [];
      const seen = new Set(targetState.entries.map((e) => e.id));
      const mergedEntries = [...targetState.entries];
      for (const entry of incoming) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          mergedEntries.push(entry);
        }
      }
      const nextValue: CachedProcessRange = {
        entries: mergedEntries,
        hasMore: Boolean(res?.hasMore),
        nextFromSeq: typeof res?.nextFromSeq === 'number' ? res.nextFromSeq : null,
      };
      setCachedProcessRange(targetRange.conversationId, targetRange.startSeq, targetRange.endSeq, nextValue);
      const key = processRangeCacheKey(targetRange.conversationId, targetRange.startSeq, targetRange.endSeq);
      setLoadedMap((prev) => ({ ...prev, [key]: nextValue }));
    } catch {
      setError(translate('chat.process.rangeFailed'));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, lazyRanges, loadedMap]);

  return { loadedMap, loading, loadingMore, error, retry, loadMore };
}
