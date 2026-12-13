/**
 * 整页背景图（设置 → 外观主题 → 背景图）。
 *
 * 三条硬约束，改动前先读：
 * 1. **图只存在当前浏览器**：整张 Blob 进 IndexedDB，不进 localStorage（8 MB 的 base64 会把配额撑爆），
 *    也不走服务端 —— 换台机器看不到图是设计如此，不是 bug。
 * 2. **只存一张**：固定主键 {@link PAGE_BACKGROUND_RECORD_KEY}，换图就是覆盖写；没有历史、没有画廊。
 * 3. **没图时零痕迹**：只有真读到图才给 `<html>` 挂 `data-page-background="on"`，
 *    `styles/page-background.css` 里每条规则都以这个属性开头。没图时外观与加这个功能之前**完全一致**，
 *    不会留一层空的遮罩。
 *
 * 首帧允许是纯色：`ensurePageBackgroundLoaded()` 是异步读库，读到才铺上去。不要为了防闪去动服务端 SSR。
 */
import { useSyncExternalStore } from 'react';

/** 单张图的体积上限：8 MB。超了直接拒绝，不做压缩（压缩是另一件事）。 */
export const PAGE_BACKGROUND_MAX_BYTES = 8 * 1024 * 1024;

/** 允许的图片类型。注意只认这四种，svg / avif / bmp 都在拒绝之列。 */
export const PAGE_BACKGROUND_ACCEPTED_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;

/** `<input type="file" accept>` 的值，与 {@link PAGE_BACKGROUND_ACCEPTED_TYPES} 同源。 */
export const PAGE_BACKGROUND_ACCEPT_ATTR = PAGE_BACKGROUND_ACCEPTED_TYPES.join(',');

export const PAGE_BACKGROUND_DB_NAME = 'pibot-page-background';
export const PAGE_BACKGROUND_STORE_NAME = 'page-background';
/** 固定主键：一个浏览器里只留这一张，写入即覆盖。 */
export const PAGE_BACKGROUND_RECORD_KEY = 'current';
export const PAGE_BACKGROUND_DB_VERSION = 1;

/** `<html>` 上的开关属性（`dataset.pageBackground` → `data-page-background`）。 */
export const PAGE_BACKGROUND_DOCUMENT_ATTR = 'pageBackground';
/** 承载 `url("blob:…")` 的 CSS 变量，由 `styles/page-background.css` 消费。 */
export const PAGE_BACKGROUND_CSS_VAR = '--page-background-image';

/** 文件本身不合格的原因。 */
export type PageBackgroundRejection = 'unsupported-type' | 'empty' | 'too-large';
/** 设置面板要展示的错误：不合格的原因，加上读写浏览器存储失败。 */
export type PageBackgroundError = PageBackgroundRejection | 'save-failed' | 'remove-failed';

export interface PageBackgroundState {
  /** 第一次读库已经跑完。此之前一律按「没有图」显示，界面是第一帧纯色。 */
  loaded: boolean;
  hasImage: boolean;
  /** 当前图的 `blob:` 地址，给设置里的缩略图用。没有图时是 null。 */
  previewUrl: string | null;
}

interface StoredPageBackground {
  key: string;
  blob: Blob;
  type: string;
  updatedAt: number;
}

/**
 * 纯校验：只说明这个文件能不能用，不碰 DOM、不碰存储。UI 与存储层共用这一份判断。
 *
 * 返回 `null` 表示合格；大小上限是**包含**的（正好 8 MB 通过，多 1 字节就拒绝）。
 */
export function validatePageBackgroundFile(file: {
  type?: string | null;
  size?: number | null;
}): PageBackgroundRejection | null {
  const type = (file.type ?? '').toLowerCase();
  if (!(PAGE_BACKGROUND_ACCEPTED_TYPES as readonly string[]).includes(type)) return 'unsupported-type';

  const size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0;
  if (size <= 0) return 'empty';
  if (size > PAGE_BACKGROUND_MAX_BYTES) return 'too-large';
  return null;
}

/**
 * 真正能写背景的 `<html>`。测试与 SSR 没有 `document`（或只有空壳），这些宿主下返回 null，
 * 调用方跳过写 DOM —— 图本身已经存住了，少铺一次不该让整棵组件树崩掉。**不用 try/catch 兜**：
 * 缺什么就判什么，出别的错照样炸出来。
 */
function getDocumentRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const root = document.documentElement;
  if (!root || !root.dataset || !root.style) return null;
  return root;
}

/** 当前图对应的 `blob:` URL。换图/移除时换掉并释放旧的，避免旧图的字节一直被占着。 */
let currentObjectUrl: string | null = null;

function revokeCurrentObjectUrl(): void {
  if (currentObjectUrl === null) return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(currentObjectUrl);
  }
  currentObjectUrl = null;
}

function applyToDocument(blob: Blob | null): void {
  const root = getDocumentRoot();
  revokeCurrentObjectUrl();

  if (blob === null) {
    if (root) {
      root.style.removeProperty(PAGE_BACKGROUND_CSS_VAR);
      delete root.dataset[PAGE_BACKGROUND_DOCUMENT_ATTR];
    }
    return;
  }

  if (root === null) return;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;

  currentObjectUrl = URL.createObjectURL(blob);
  root.style.setProperty(PAGE_BACKGROUND_CSS_VAR, `url("${currentObjectUrl}")`);
  root.dataset[PAGE_BACKGROUND_DOCUMENT_ATTR] = 'on';
}

let databasePromise: Promise<IDBDatabase | null> | null = null;

/**
 * 打开（必要时建库）IndexedDB。不可用就返回 null —— 无痕模式、被策略禁用、老浏览器都会走到这里，
 * 上层按「读不到 / 存不下」处理，不抛异常。
 */
function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  databasePromise ??= new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PAGE_BACKGROUND_DB_NAME, PAGE_BACKGROUND_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PAGE_BACKGROUND_STORE_NAME)) {
        db.createObjectStore(PAGE_BACKGROUND_STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return databasePromise;
}

/** 等一个事务真正提交（`oncomplete`），而不是等 request 的 `onsuccess`。 */
function awaitTransaction(transaction: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);
  });
}

function awaitRequest<T>(request: IDBRequest): Promise<T | null> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve((request.result as T) ?? null);
    request.onerror = () => resolve(null);
  });
}

/** 读出存着的那张图；没有、读失败、IndexedDB 不可用都返回 null。 */
export async function readStoredPageBackground(): Promise<Blob | null> {
  const db = await openDatabase();
  if (db === null) return null;
  try {
    const store = db
      .transaction(PAGE_BACKGROUND_STORE_NAME, 'readonly')
      .objectStore(PAGE_BACKGROUND_STORE_NAME);
    const record = await awaitRequest<StoredPageBackground>(store.get(PAGE_BACKGROUND_RECORD_KEY));
    if (record === null || !(record.blob instanceof Blob)) return null;
    return record.blob;
  } catch {
    return null;
  }
}

/** 覆盖写入这一张图。返回是否真的提交成功。 */
export async function writeStoredPageBackground(blob: Blob): Promise<boolean> {
  const db = await openDatabase();
  if (db === null) return false;
  try {
    const transaction = db.transaction(PAGE_BACKGROUND_STORE_NAME, 'readwrite');
    const done = awaitTransaction(transaction);
    const record: StoredPageBackground = {
      key: PAGE_BACKGROUND_RECORD_KEY,
      blob,
      type: blob.type,
      updatedAt: Date.now(),
    };
    transaction.objectStore(PAGE_BACKGROUND_STORE_NAME).put(record);
    return await done;
  } catch {
    return false;
  }
}

/** 删掉这张图。 */
export async function clearStoredPageBackground(): Promise<boolean> {
  const db = await openDatabase();
  if (db === null) return false;
  try {
    const transaction = db.transaction(PAGE_BACKGROUND_STORE_NAME, 'readwrite');
    const done = awaitTransaction(transaction);
    transaction.objectStore(PAGE_BACKGROUND_STORE_NAME).delete(PAGE_BACKGROUND_RECORD_KEY);
    return await done;
  } catch {
    return false;
  }
}

const EMPTY_STATE: PageBackgroundState = { loaded: false, hasImage: false, previewUrl: null };

let state: PageBackgroundState = EMPTY_STATE;
const listeners = new Set<() => void>();
let loadPromise: Promise<void> | null = null;
/** 每次用户改图（选/移除）加一。读库是异步的，落地时若这个号变了就丢弃这次结果，别把新图盖回没有。 */
let mutationSeq = 0;

function publish(next: PageBackgroundState): void {
  if (
    next.loaded === state.loaded &&
    next.hasImage === state.hasImage &&
    next.previewUrl === state.previewUrl
  ) {
    return;
  }
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

export function getPageBackgroundState(): PageBackgroundState {
  return state;
}

/** SSR / 无 DOM 宿主的快照。必须是同一个对象：`useSyncExternalStore` 用 `Object.is` 比较。 */
function getServerPageBackgroundState(): PageBackgroundState {
  return EMPTY_STATE;
}

export function subscribePageBackground(listener: () => void): () => void {
  listeners.add(listener);
  void ensurePageBackgroundLoaded();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 读一次库并铺上去；重复调用只跑一次。`main.tsx` 在挂载前就开始跑，页面加载后图才出现是预期行为。
 */
export function ensurePageBackgroundLoaded(): Promise<void> {
  loadPromise ??= (async () => {
    const seq = mutationSeq;
    const blob = await readStoredPageBackground();
    if (seq !== mutationSeq) return;
    applyToDocument(blob);
    publish({ loaded: true, hasImage: blob !== null, previewUrl: currentObjectUrl });
  })().catch(() => {
    if (mutationSeq === 0) publish({ loaded: true, hasImage: false, previewUrl: null });
  });
  return loadPromise;
}

/**
 * 选一张新图：先校验（类型 / 空文件 / 8 MB），再覆盖写库，最后才铺到页面上。
 * 返回 `null` 表示成功；否则是设置面板要翻译的错误码。
 */
export async function setPageBackground(file: File | Blob): Promise<PageBackgroundError | null> {
  const rejection = validatePageBackgroundFile({ type: file.type, size: file.size });
  if (rejection !== null) return rejection;

  const saved = await writeStoredPageBackground(file);
  if (!saved) return 'save-failed';

  mutationSeq += 1;
  applyToDocument(file);
  publish({ loaded: true, hasImage: true, previewUrl: currentObjectUrl });
  return null;
}

/** 移除：删库里的记录并撤掉页面上的图，回到纯色。 */
export async function removePageBackground(): Promise<PageBackgroundError | null> {
  const cleared = await clearStoredPageBackground();
  mutationSeq += 1;
  applyToDocument(null);
  publish({ loaded: true, hasImage: false, previewUrl: null });
  return cleared ? null : 'remove-failed';
}

export function usePageBackground(): PageBackgroundState {
  return useSyncExternalStore(
    subscribePageBackground,
    getPageBackgroundState,
    getServerPageBackgroundState,
  );
}
