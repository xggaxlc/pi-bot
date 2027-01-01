declare global {
  // eslint-disable-next-line no-var
  var __PI_BOT_REGISTER_PLUGIN_CSS__:
    | ((pluginId: string, css: string, sourceUrl?: string) => void)
    | undefined;
}

const MAX_CACHED_CSS_URLS_PER_PLUGIN = 16;

export interface CachedPluginCssEntry {
  chunks: string[];
  committed: boolean;
  latestCaptureId?: number;
}

export interface PluginCssCapture {
  owner: object;
  pluginId: string;
  bundleUrl: string;
  normalizedBundleUrl: string;
  gen: number;
  captureId?: number;
  chunks: string[];
  flushedChunkCount?: number;
  isActive: () => boolean;
  onElement: (el: HTMLStyleElement) => void;
}

const pluginStyleElements = new Map<string, HTMLStyleElement[]>();
// Keyed by pluginId -> normalizedBundleUrl so interrupted/overlapping versions never collide
// and same-URL reloads after an interrupted import recover CSS despite browser ESM caching.
const pluginCssCache = new Map<string, Map<string, CachedPluginCssEntry>>();

let activeCssCapture: PluginCssCapture | null = null;
let nextCaptureId = 0;

function getBundleUrlBase(): string {
  const loc =
    typeof window !== 'undefined' && window.location
      ? window.location
      : typeof globalThis.location !== 'undefined' && globalThis.location
        ? globalThis.location
        : undefined;
  if (loc) {
    if (typeof loc.href === 'string' && loc.href) return loc.href;
    if (typeof loc.origin === 'string' && loc.origin && loc.origin !== 'null') return loc.origin;
  }
  return 'http://example.invalid/';
}

export function normalizeBundleModuleUrl(url: string): string {
  try {
    const parsed = new URL(url, getBundleUrlBase());
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

export function getPluginCssCacheEntry(
  pluginId: string,
  normalizedUrl: string,
): CachedPluginCssEntry | undefined {
  return pluginCssCache.get(pluginId)?.get(normalizedUrl);
}

export function getOrCreatePluginCssCacheEntry(
  pluginId: string,
  normalizedUrl: string,
): CachedPluginCssEntry {
  let byUrl = pluginCssCache.get(pluginId);
  if (!byUrl) {
    byUrl = new Map();
    pluginCssCache.set(pluginId, byUrl);
  }
  const existing = byUrl.get(normalizedUrl);
  if (existing) {
    byUrl.delete(normalizedUrl);
    byUrl.set(normalizedUrl, existing);
    return existing;
  }
  const created: CachedPluginCssEntry = { chunks: [], committed: false };
  byUrl.set(normalizedUrl, created);
  while (byUrl.size > MAX_CACHED_CSS_URLS_PER_PLUGIN) {
    const oldestKey = byUrl.keys().next().value;
    if (oldestKey === undefined) break;
    byUrl.delete(oldestKey);
  }
  return created;
}

export function commitPluginCssCapture(
  capture: PluginCssCapture,
): { chunks: string[]; hadPrefix: boolean } {
  const entry = getOrCreatePluginCssCacheEntry(capture.pluginId, capture.normalizedBundleUrl);
  // Keep chunks buffered from an earlier interrupted evaluation of the same URL (e.g. a
  // top-level await split across disposeAll() + immediate reload) ahead of the newly captured tail.
  const flushed = capture.flushedChunkCount ?? 0;
  const unflushed = flushed > 0 ? capture.chunks.slice(flushed) : capture.chunks;
  const hadPrefix = !entry.committed && entry.chunks.length > 0;
  const merged = hadPrefix ? [...entry.chunks, ...unflushed] : [...capture.chunks];
  entry.chunks = merged;
  entry.committed = true;
  entry.latestCaptureId = undefined;
  capture.flushedChunkCount = capture.chunks.length;
  return { chunks: merged, hadPrefix };
}

export function flushPluginCssCaptureToCache(capture: PluginCssCapture, commit = false): void {
  const existing = getPluginCssCacheEntry(capture.pluginId, capture.normalizedBundleUrl);
  if (!existing || existing.committed) {
    capture.flushedChunkCount = capture.chunks.length;
    return;
  }
  const flushed = capture.flushedChunkCount ?? 0;
  if (capture.chunks.length > flushed) {
    existing.chunks.push(...capture.chunks.slice(flushed));
    capture.flushedChunkCount = capture.chunks.length;
  }
  // Only the latest capture for this URL may finalize committed=true so an older interrupted
  // load finishing while a same-URL reload is still active cannot seal the cache prematurely.
  if (commit && existing.chunks.length > 0 && existing.latestCaptureId === capture.captureId) {
    existing.committed = true;
    existing.latestCaptureId = undefined;
  }
}

export function beginPluginCssCapture(capture: PluginCssCapture): () => void {
  const entry = getOrCreatePluginCssCacheEntry(capture.pluginId, capture.normalizedBundleUrl);
  nextCaptureId += 1;
  capture.captureId = nextCaptureId;
  entry.latestCaptureId = nextCaptureId;
  activeCssCapture = capture;
  return () => {
    if (activeCssCapture === capture) {
      activeCssCapture = null;
    }
  };
}

export function releaseActivePluginCssCaptureForOwner(owner: object): void {
  if (activeCssCapture && activeCssCapture.owner === owner) {
    flushPluginCssCaptureToCache(activeCssCapture);
    activeCssCapture = null;
  }
}

export function mountPluginCss(pluginId: string, css: string): HTMLStyleElement | null {
  if (!pluginId || !css || typeof document === 'undefined' || !document.head) return null;
  const style = document.createElement('style');
  style.setAttribute('data-kernel-plugin-css', pluginId);
  style.textContent = css;
  document.head.appendChild(style);
  let list = pluginStyleElements.get(pluginId);
  if (!list) {
    list = [];
    pluginStyleElements.set(pluginId, list);
  }
  list.push(style);
  return style;
}

function registerPluginCss(pluginId: string, css: string, sourceUrl?: string): void {
  if (!pluginId || !css) return;
  const normalizedSource = sourceUrl !== undefined ? normalizeBundleModuleUrl(sourceUrl) : undefined;
  const capture = activeCssCapture;
  if (
    capture &&
    capture.pluginId === pluginId &&
    capture.isActive() &&
    (normalizedSource === undefined || normalizedSource === capture.normalizedBundleUrl)
  ) {
    const el = mountPluginCss(pluginId, css);
    capture.chunks.push(css);
    if (el) capture.onElement(el);
    return;
  }
  // Keep CSS emitted with an exact module URL for a requested-but-uncommitted bundle
  // without mounting it into the live DOM, so same-URL reloads after an interrupted import
  // recover styles even when the browser ESM module cache skips re-evaluating top-level code.
  // Calls without sourceUrl are never cached here because their version cannot be attributed.
  if (normalizedSource !== undefined) {
    const pending = getPluginCssCacheEntry(pluginId, normalizedSource);
    if (pending && !pending.committed) {
      pending.chunks.push(css);
    }
  }
}

export function clearPluginCss(pluginId: string): void {
  const list = pluginStyleElements.get(pluginId);
  if (list) {
    pluginStyleElements.delete(pluginId);
    for (const el of list) {
      el.remove();
    }
  }
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const escaped = pluginId.replace(/"/g, '\\"');
    for (const el of document.querySelectorAll(`style[data-kernel-plugin-css="${escaped}"]`)) {
      el.remove();
    }
  }
}

export function removeOwnedPluginCss(pluginId: string, owned: Set<HTMLStyleElement>): void {
  if (owned.size === 0) return;
  const list = pluginStyleElements.get(pluginId);
  if (list) {
    const kept = list.filter((el) => !owned.has(el));
    if (kept.length > 0) pluginStyleElements.set(pluginId, kept);
    else pluginStyleElements.delete(pluginId);
  }
  for (const el of owned) {
    el.remove();
  }
  owned.clear();
}

export function ensurePluginCssRegistrar(): void {
  globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__ = registerPluginCss;
}

export function reconcilePluginCssCapture(
  pluginId: string,
  capture: PluginCssCapture,
  ownedStyles: Set<HTMLStyleElement>,
  isCurrentLoad: () => boolean,
): boolean {
  const mountChunks = (chunks: string[]): boolean => {
    for (const css of chunks) {
      if (!isCurrentLoad()) return false;
      const el = mountPluginCss(pluginId, css);
      if (el) ownedStyles.add(el);
    }
    return true;
  };

  if (capture.chunks.length > 0) {
    if (!isCurrentLoad()) {
      flushPluginCssCaptureToCache(capture, true);
      return true;
    }
    const committed = commitPluginCssCapture(capture);
    if (committed.hadPrefix) {
      removeOwnedPluginCss(pluginId, ownedStyles);
      return mountChunks(committed.chunks);
    }
    return true;
  }

  if (!isCurrentLoad()) {
    flushPluginCssCaptureToCache(capture, true);
    return true;
  }
  const reusable = getPluginCssCacheEntry(pluginId, capture.normalizedBundleUrl);
  if (reusable && reusable.chunks.length > 0) {
    reusable.committed = true;
    reusable.latestCaptureId = undefined;
    return mountChunks(reusable.chunks);
  }
  return true;
}
