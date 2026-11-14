import { useSyncExternalStore } from 'react';
import type { ApprovalRequest, ThreadEntry } from '../types';
import type { UnreadRow } from './unread';

export const NOTIFICATION_PREF_STORAGE_KEY = 'pibot:notifications_enabled';
export const NOTIFICATION_CLICK_EVENT = 'pibot:notification-click';
const NOTIFICATION_BODY_MAX_CHARS = 140;
const DEDUPE_CACHE_MAX = 500;

export type NotificationSupportStatus =
  | 'insecure'
  | 'unsupported'
  | 'denied'
  | 'default'
  | 'granted';

export interface NotificationEnvironment {
  isSecureContext?: boolean;
  hasNotification?: boolean;
  permission?: NotificationPermission;
  userAgent?: string;
  isStandalone?: boolean;
}

export interface NotificationState {
  support: NotificationSupportStatus;
  enabled: boolean;
  active: boolean;
  hint: string;
}

export interface NotificationClickDetail {
  botId?: string | null;
  conversationId?: string | null;
  url?: string;
}

export interface NotificationPayload {
  dedupeKey: string;
  title: string;
  body: string;
  tag: string;
  data: {
    url: string;
    botId?: string | null;
    conversationId?: string | null;
  };
}

export interface ServiceWorkerRegistrationLike {
  active?: unknown;
  showNotification?: (title: string, options?: NotificationOptions) => Promise<void> | void;
}

export interface NotificationRuntimeDeps {
  env?: NotificationEnvironment;
  storage?: Storage;
  getRegistration?: () => Promise<ServiceWorkerRegistrationLike | undefined>;
  NotificationCtor?: new (title: string, options?: NotificationOptions) => Notification;
  focusWindow?: () => void;
  onClick?: (detail: NotificationClickDetail) => void;
  deduper?: NotificationDeduper;
}

const SERVER_NOTIFICATION_STATE: NotificationState = Object.freeze({
  support: 'unsupported',
  enabled: false,
  active: false,
  hint: '当前浏览器不支持系统通知。',
});

function resolveStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function readBrowserEnv(overrides?: NotificationEnvironment): Required<NotificationEnvironment> {
  const hasWindow = typeof window !== 'undefined';
  const hasNav = typeof navigator !== 'undefined';
  const isSecureContext =
    overrides?.isSecureContext !== undefined
      ? overrides.isSecureContext
      : hasWindow
        ? window.isSecureContext !== false
        : false;
  const hasNotification =
    overrides?.hasNotification !== undefined
      ? overrides.hasNotification
      : hasWindow && 'Notification' in window && typeof window.Notification === 'function';
  let permission: NotificationPermission = 'default';
  if (overrides?.permission !== undefined) {
    permission = overrides.permission;
  } else if (hasNotification && hasWindow) {
    try {
      permission = window.Notification.permission;
    } catch {
      permission = 'default';
    }
  }
  const userAgent =
    overrides?.userAgent !== undefined
      ? overrides.userAgent
      : hasNav && typeof navigator.userAgent === 'string'
        ? navigator.userAgent
        : '';
  let isStandalone = overrides?.isStandalone;
  if (isStandalone === undefined && hasWindow) {
    try {
      const navStandalone = (navigator as unknown as { standalone?: boolean }).standalone === true;
      const mediaStandalone =
        typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
      isStandalone = navStandalone || mediaStandalone;
    } catch {
      isStandalone = false;
    }
  }
  return {
    isSecureContext,
    hasNotification,
    permission,
    userAgent,
    isStandalone: Boolean(isStandalone),
  };
}

function isIosDevice(userAgent: string): boolean {
  return /iP(?:hone|ad|od)/i.test(userAgent);
}

export function detectNotificationSupport(overrides?: NotificationEnvironment): NotificationSupportStatus {
  const env = readBrowserEnv(overrides);
  if (!env.isSecureContext) return 'insecure';
  if (!env.hasNotification) return 'unsupported';
  if (env.permission === 'denied') return 'denied';
  if (env.permission === 'granted') return 'granted';
  return 'default';
}

export function formatNotificationHint(
  support: NotificationSupportStatus,
  enabled: boolean,
  overrides?: NotificationEnvironment,
): string {
  if (support === 'insecure') {
    return '当前连接未使用 HTTPS，浏览器禁止系统通知；请改用 HTTPS 或 localhost 访问后开启。';
  }
  if (support === 'unsupported') {
    const env = readBrowserEnv(overrides);
    if (isIosDevice(env.userAgent) && !env.isStandalone) {
      return 'iOS Safari 请先点击分享按钮并「添加到主屏幕」，再从桌面图标打开即可开启通知。';
    }
    return '当前浏览器不支持系统通知。';
  }
  if (support === 'denied') {
    return '通知权限已被浏览器拦截，请在浏览器站点设置中改为「允许」。';
  }
  if (support === 'default') {
    return '点击开关后将请求浏览器通知权限。';
  }
  return enabled
    ? '已开启：页面在后台或收到其他智能体消息、文件与审批时发送通知。'
    : '已获得浏览器权限，当前已关闭；开启后将在后台提醒新消息与审批。';
}

export function getNotificationsEnabled(storage?: Storage): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(NOTIFICATION_PREF_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setNotificationsEnabled(enabled: boolean, storage?: Storage): void {
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(NOTIFICATION_PREF_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage failures (private browsing / full quota).
    }
  }
  notifySubscribers();
}

export function getNotificationState(
  env?: NotificationEnvironment,
  storage?: Storage,
): NotificationState {
  const support = detectNotificationSupport(env);
  const enabled = getNotificationsEnabled(storage);
  const active = support === 'granted' && enabled;
  const hint = formatNotificationHint(support, enabled, env);
  return { support, enabled, active, hint };
}

// ------------------------------------------------------------------ React store sync

const subscribers = new Set<() => void>();
let listenersAttached = false;
let cachedSnapshot: NotificationState = SERVER_NOTIFICATION_STATE;

function refreshCachedSnapshot(): NotificationState {
  const next = getNotificationState();
  if (
    cachedSnapshot.support === next.support &&
    cachedSnapshot.enabled === next.enabled &&
    cachedSnapshot.active === next.active &&
    cachedSnapshot.hint === next.hint
  ) {
    return cachedSnapshot;
  }
  cachedSnapshot = next;
  return cachedSnapshot;
}

function notifySubscribers(): void {
  refreshCachedSnapshot();
  for (const listener of subscribers) {
    listener();
  }
}

function handleStorageChange(event: StorageEvent): void {
  if (event.key === NOTIFICATION_PREF_STORAGE_KEY || event.key === null) {
    notifySubscribers();
  }
}

function handleVisibilityRefresh(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    notifySubscribers();
  }
}

function attachGlobalListeners(): void {
  if (listenersAttached || typeof window === 'undefined') return;
  listenersAttached = true;
  window.addEventListener('storage', handleStorageChange);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityRefresh);
  }
}

function detachGlobalListeners(): void {
  if (!listenersAttached || typeof window === 'undefined') return;
  listenersAttached = false;
  window.removeEventListener('storage', handleStorageChange);
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityRefresh);
  }
}

function subscribeNotifications(listener: () => void): () => void {
  subscribers.add(listener);
  attachGlobalListeners();
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      detachGlobalListeners();
    }
  };
}

function getClientSnapshot(): NotificationState {
  return refreshCachedSnapshot();
}

function getServerSnapshot(): NotificationState {
  return SERVER_NOTIFICATION_STATE;
}

export function useNotificationSettings(): NotificationState {
  return useSyncExternalStore(subscribeNotifications, getClientSnapshot, getServerSnapshot);
}

// ------------------------------------------------------------------ Enable / disable / test

export async function requestAndEnableNotifications(options?: {
  env?: NotificationEnvironment;
  storage?: Storage;
  requestPermission?: () => Promise<NotificationPermission>;
}): Promise<{ ok: boolean; state: NotificationState }> {
  const support = detectNotificationSupport(options?.env);
  if (support === 'insecure' || support === 'unsupported') {
    return { ok: false, state: getNotificationState(options?.env, options?.storage) };
  }
  if (support === 'denied') {
    setNotificationsEnabled(false, options?.storage);
    return { ok: false, state: getNotificationState(options?.env, options?.storage) };
  }

  let permission: NotificationPermission = support === 'granted' ? 'granted' : 'default';
  if (permission === 'default') {
    const requester =
      options?.requestPermission ??
      (typeof window !== 'undefined' && 'Notification' in window
        ? () => window.Notification.requestPermission()
        : undefined);
    if (!requester) {
      return { ok: false, state: getNotificationState(options?.env, options?.storage) };
    }
    try {
      permission = await requester();
    } catch {
      permission = 'default';
    }
  }

  const nextEnv: NotificationEnvironment = {
    ...options?.env,
    hasNotification: true,
    isSecureContext: true,
    permission,
  };
  if (permission === 'granted') {
    setNotificationsEnabled(true, options?.storage);
    return { ok: true, state: getNotificationState(nextEnv, options?.storage) };
  }
  setNotificationsEnabled(false, options?.storage);
  return { ok: false, state: getNotificationState(nextEnv, options?.storage) };
}

export function disableNotifications(storage?: Storage): NotificationState {
  setNotificationsEnabled(false, storage);
  return getNotificationState(undefined, storage);
}

// ------------------------------------------------------------------ Service Worker registration

export async function registerServiceWorker(
  win: Pick<Window, 'isSecureContext'> | undefined = typeof window !== 'undefined' ? window : undefined,
  nav:
    | { serviceWorker?: { register: (scriptURL: string, options?: RegistrationOptions) => Promise<unknown> } }
    | undefined = typeof navigator !== 'undefined'
    ? (navigator as unknown as {
        serviceWorker?: { register: (scriptURL: string, options?: RegistrationOptions) => Promise<unknown> };
      })
    : undefined,
): Promise<boolean> {
  if (!win || !nav) return false;
  if (win.isSecureContext === false) return false;
  if (!('serviceWorker' in nav) || !nav.serviceWorker || typeof nav.serviceWorker.register !== 'function') {
    return false;
  }
  try {
    await nav.serviceWorker.register('/sw.js', { scope: '/' });
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Deduplication & payload builders

export interface NotificationDeduper {
  has: (key: string) => boolean;
  mark: (key: string) => void;
  tryAcquire: (key: string) => boolean;
  clear: () => void;
}

export function createNotificationDeduper(maxEntries = DEDUPE_CACHE_MAX): NotificationDeduper {
  const seen = new Set<string>();
  const mark = (key: string): void => {
    if (!key) return;
    if (seen.has(key)) return;
    if (seen.size >= maxEntries) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(key);
  };
  return {
    has: (key: string) => seen.has(key),
    mark,
    tryAcquire: (key: string) => {
      if (!key || seen.has(key)) return false;
      mark(key);
      return true;
    },
    clear: () => seen.clear(),
  };
}

const defaultDeduper = createNotificationDeduper();

/** Record entries from snapshot/catch-up/reconnect so they can never trigger notifications. */
export function seedSeenEntries(
  entries: readonly ThreadEntry[],
  deduper: NotificationDeduper = defaultDeduper,
): void {
  for (const entry of entries) {
    if (entry.id) deduper.mark(`entry:${entry.id}`);
    if (entry.conversationId && typeof entry.seq === 'number' && Number.isFinite(entry.seq) && entry.seq > 0) {
      deduper.mark(`activity:${entry.conversationId}:${entry.seq}`);
    }
  }
}

export function truncateNotificationBody(raw: string, maxChars = NOTIFICATION_BODY_MAX_CHARS): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function targetUrlForBot(botId?: string | null): string {
  return botId ? `/#/b/${encodeURIComponent(botId)}` : '/';
}

export interface EntryNotificationContext {
  botId?: string | null;
  botName?: string;
  activeConversationId?: string | null;
  visibilityState?: string;
}

export function buildEntryNotification(
  entry: ThreadEntry,
  context: EntryNotificationContext,
): NotificationPayload | null {
  if (!entry || !entry.id) return null;

  const isActiveConv = Boolean(context.activeConversationId && entry.conversationId === context.activeConversationId);
  if (isActiveConv && context.visibilityState === 'visible') {
    return null;
  }

  const label = context.botName?.trim() || '智能体';
  const url = targetUrlForBot(context.botId);
  const data = { url, botId: context.botId ?? null, conversationId: entry.conversationId };

  if (entry.role === 'assistant') {
    const body = truncateNotificationBody(entry.text || '');
    if (!body) return null;
    return {
      dedupeKey: `entry:${entry.id}`,
      title: `${label} 发来回复`,
      body,
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  if (entry.role === 'bot-file') {
    const attachments = Array.isArray(entry.attachments) ? entry.attachments : [];
    const names = attachments.map((item) => item.name).filter(Boolean);
    const allImages = attachments.length > 0 && attachments.every((item) => item.kind === 'image');
    const body =
      names.length > 0
        ? truncateNotificationBody(names.join('、'))
        : truncateNotificationBody(entry.text || '') || '点击查看附件';
    return {
      dedupeKey: `entry:${entry.id}`,
      title: `${label} 发送了${allImages ? '图片' : '文件'}`,
      body,
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  if (entry.role === 'work-progress' && entry.progressKind === 'decision') {
    if (entry.answeredWith || entry.closedReason) return null;
    return {
      dedupeKey: `entry:${entry.id}`,
      title: `${label} 需要你做决定`,
      body: truncateNotificationBody(entry.text || '') || '请查看并选择处理方式',
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  if (entry.role === 'scheduled-report') {
    const failed = entry.status === 'failed' || entry.status === 'timeout';
    const rawBody =
      entry.scheduleSummary ||
      entry.summary ||
      entry.text ||
      (entry.title ? `${entry.title}${failed ? '执行异常' : '已完成'}` : '');
    return {
      dedupeKey: `entry:${entry.id}`,
      title: `${label} · 定时任务${failed ? '执行异常' : '汇报'}`,
      body: truncateNotificationBody(rawBody) || '点击查看汇报详情',
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  return null;
}

export interface ApprovalNotificationContext {
  botName?: string;
  activeBotId?: string | null;
  visibilityState?: string;
}

export function buildApprovalNotification(
  approval: ApprovalRequest,
  context: ApprovalNotificationContext,
): NotificationPayload | null {
  if (!approval || !approval.id || approval.status !== 'pending') return null;
  if (context.activeBotId && approval.botId === context.activeBotId && context.visibilityState === 'visible') {
    return null;
  }
  const label = context.botName?.trim() || approval.botId || '智能体';
  const body = approval.reason
    ? truncateNotificationBody(`${approval.tool}：${approval.reason}`)
    : truncateNotificationBody(`等待确认操作：${approval.tool}`);
  return {
    dedupeKey: `approval:${approval.id}`,
    title: `${label} 请求安全审批`,
    body,
    tag: `pibot:approval:${approval.id}`,
    data: {
      url: targetUrlForBot(approval.botId),
      botId: approval.botId,
      conversationId: approval.conversationId,
    },
  };
}

export interface ActivityNotificationContext {
  reason?: string;
  prevLatestSeq?: number;
  botName?: string;
  activeBotId?: string | null;
  activeConversationId?: string | null;
}

export function buildActivityNotification(
  row: UnreadRow,
  context: ActivityNotificationContext,
): NotificationPayload | null {
  if (context.reason !== 'entry') return null;
  if (!row || !row.botId || !row.conversationId) return null;
  if (context.activeBotId && row.botId === context.activeBotId) return null;
  if (context.activeConversationId && row.conversationId === context.activeConversationId) return null;
  if (typeof context.prevLatestSeq === 'number' && row.latestSeq <= context.prevLatestSeq) return null;
  if (typeof row.readSeq === 'number' && row.latestSeq <= row.readSeq) return null;
  if (!(row.latestSeq > 0)) return null;

  const label = context.botName?.trim() || '智能体';
  return {
    dedupeKey: `activity:${row.conversationId}:${row.latestSeq}`,
    title: `${label} 发来新消息`,
    body: '点击切换到该会话查看',
    tag: `pibot:activity:${row.conversationId}:${row.latestSeq}`,
    data: {
      url: targetUrlForBot(row.botId),
      botId: row.botId,
      conversationId: row.conversationId,
    },
  };
}

// ------------------------------------------------------------------ Dispatching & click handling

function emitLocalNotificationClick(detail: NotificationClickDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(NOTIFICATION_CLICK_EVENT, { detail }));
  } catch {
    // Ignore in environments without CustomEvent
  }
}

export async function dispatchNotification(
  payload: NotificationPayload,
  deps: NotificationRuntimeDeps = {},
): Promise<boolean> {
  const state = getNotificationState(deps.env, deps.storage);
  if (!state.active) return false;

  const deduper = deps.deduper ?? defaultDeduper;
  if (!deduper.tryAcquire(payload.dedupeKey)) return false;

  return await showSystemNotification(payload, deps);
}

export async function showSystemNotification(
  payload: NotificationPayload,
  deps: NotificationRuntimeDeps = {},
): Promise<boolean> {
  const options: NotificationOptions = {
    body: payload.body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: payload.tag,
    data: payload.data,
  };

  try {
    const getReg =
      deps.getRegistration ??
      (typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? () => navigator.serviceWorker.getRegistration('/')
        : undefined);
    if (getReg) {
      const reg = await getReg().catch(() => undefined);
      if (reg && reg.active && typeof reg.showNotification === 'function') {
        await reg.showNotification(payload.title, options);
        return true;
      }
    }
  } catch {
    // Fall through to Notification constructor when SW registration fails.
  }

  const Ctor =
    deps.NotificationCtor ??
    (typeof window !== 'undefined' && 'Notification' in window ? window.Notification : undefined);
  if (!Ctor) return false;

  try {
    const notification = new Ctor(payload.title, options);
    notification.onclick = () => {
      try {
        (deps.focusWindow ?? (typeof window !== 'undefined' ? () => window.focus() : undefined))?.();
      } catch {
        // Ignore focus errors
      }
      if (deps.onClick) {
        deps.onClick(payload.data);
      } else {
        emitLocalNotificationClick(payload.data);
      }
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

export async function sendTestNotification(
  deps: NotificationRuntimeDeps = {},
): Promise<{ ok: boolean; reason?: string }> {
  const support = detectNotificationSupport(deps.env);
  if (support !== 'granted') {
    return { ok: false, reason: formatNotificationHint(support, false, deps.env) };
  }
  const shown = await showSystemNotification(
    {
      dedupeKey: `test:${Date.now()}`,
      title: 'Pi-Bot 通知测试',
      body: '浏览器通知已就绪，后台新消息与审批请求将在此提醒。',
      tag: `pibot:test:${Date.now()}`,
      data: { url: '/' },
    },
    deps,
  );
  return shown ? { ok: true } : { ok: false, reason: '浏览器未能弹出通知，请检查系统通知权限。' };
}

export function markEntryActivitySeen(
  conversationId: string,
  seq: number,
  deduper: NotificationDeduper = defaultDeduper,
): void {
  if (conversationId && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
    deduper.mark(`activity:${conversationId}:${seq}`);
  }
}

export function attachNotificationClickHandler(
  handler: (detail: NotificationClickDetail) => void,
): () => void {
  const onWindowClick = (event: Event) => {
    const custom = event as CustomEvent<NotificationClickDetail>;
    if (custom?.detail) handler(custom.detail);
  };
  const onSwMessage = (event: MessageEvent) => {
    const data = event?.data as { type?: unknown; botId?: unknown; conversationId?: unknown; url?: unknown } | undefined;
    if (!data || data.type !== NOTIFICATION_CLICK_EVENT) return;
    handler({
      botId: typeof data.botId === 'string' ? data.botId : null,
      conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
      url: typeof data.url === 'string' ? data.url : undefined,
    });
  };

  if (typeof window !== 'undefined') {
    window.addEventListener(NOTIFICATION_CLICK_EVENT, onWindowClick);
  }
  const sw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : undefined;
  if (sw && typeof sw.addEventListener === 'function') {
    sw.addEventListener('message', onSwMessage);
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(NOTIFICATION_CLICK_EVENT, onWindowClick);
    }
    if (sw && typeof sw.removeEventListener === 'function') {
      sw.removeEventListener('message', onSwMessage);
    }
  };
}
