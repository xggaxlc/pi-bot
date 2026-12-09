import { useSyncExternalStore } from 'react';
import { t } from '../i18n';
import type { ApprovalRequest, ThreadEntry } from '../../types';
import type { UnreadRow } from '../unread';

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

export interface NotificationDeduper {
  has: (key: string) => boolean;
  mark: (key: string) => void;
  tryAcquire: (key: string) => boolean;
  clear: () => void;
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
  get hint() { return t('notifications.hint.unsupported'); },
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
    return t('notifications.hint.insecure');
  }
  if (support === 'unsupported') {
    const env = readBrowserEnv(overrides);
    if (isIosDevice(env.userAgent) && !env.isStandalone) {
      return t('notifications.hint.iosStandalone');
    }
    return t('notifications.hint.unsupported');
  }
  if (support === 'denied') {
    return t('notifications.hint.denied');
  }
  if (support === 'default') {
    return t('notifications.hint.default');
  }
  return enabled
    ? t('notifications.hint.enabled')
    : t('notifications.hint.disabled');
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

// ------------------------------------------------------------------ Enable / disable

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

// ------------------------------------------------------------------ Deduplication & payload builders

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

export const defaultDeduper = createNotificationDeduper();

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

export function markEntryActivitySeen(
  conversationId: string,
  seq: number,
  deduper: NotificationDeduper = defaultDeduper,
): void {
  if (conversationId && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
    deduper.mark(`activity:${conversationId}:${seq}`);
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

  const label = context.botName?.trim() || t('common.botFallback');
  const url = targetUrlForBot(context.botId);
  const data = { url, botId: context.botId ?? null, conversationId: entry.conversationId };

  if (entry.role === 'assistant') {
    const body = truncateNotificationBody(entry.text || '');
    if (!body) return null;
    return {
      dedupeKey: `entry:${entry.id}`,
      title: t('notifications.entry.replyTitle', { label }),
      body,
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  if (entry.role === 'bot-file') {
    const attachments = Array.isArray(entry.attachments) ? entry.attachments : [];
    const names = attachments.map((item) => item.name).filter(Boolean);
    const allImages = attachments.length > 0 && attachments.every((item) => item.kind === 'image');
    const allVideos = attachments.length > 0 && attachments.every((item) => item.kind === 'video');
    const body =
      names.length > 0
        ? truncateNotificationBody(names.join('、'))
        : truncateNotificationBody(entry.text || '') || t('notifications.entry.viewAttachment');
    return {
      dedupeKey: `entry:${entry.id}`,
      title: t(allImages ? 'notifications.entry.sentImages' : allVideos ? 'notifications.entry.sentVideos' : 'notifications.entry.sentFiles', { label }),
      body,
      tag: `pibot:entry:${entry.id}`,
      data,
    };
  }

  if (entry.role === 'work-progress' && entry.progressKind === 'decision') {
    if (entry.answeredWith || entry.closedReason) return null;
    return {
      dedupeKey: `entry:${entry.id}`,
      title: t('notifications.entry.decisionTitle', { label }),
      body: truncateNotificationBody(entry.text || '') || t('notifications.entry.decisionBody'),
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
      (entry.title ? `${entry.title}${failed ? t('notifications.entry.scheduleFailed') : t('notifications.entry.scheduleCompleted')}` : '');
    return {
      dedupeKey: `entry:${entry.id}`,
      title: t(failed ? 'notifications.entry.scheduleTitleFailed' : 'notifications.entry.scheduleTitleDone', { label }),
      body: truncateNotificationBody(rawBody) || t('notifications.entry.scheduleBody'),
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
  const label = context.botName?.trim() || approval.botId || t('common.botFallback');
  const body = approval.reason
    ? truncateNotificationBody(`${approval.tool}：${approval.reason}`)
    : truncateNotificationBody(t('notifications.approval.body', { tool: approval.tool }));
  return {
    dedupeKey: `approval:${approval.id}`,
    title: t('notifications.approval.title', { label }),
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

  const label = context.botName?.trim() || t('common.botFallback');
  return {
    dedupeKey: `activity:${row.conversationId}:${row.latestSeq}`,
    title: t('notifications.activity.title', { label }),
    body: t('notifications.activity.body'),
    tag: `pibot:activity:${row.conversationId}:${row.latestSeq}`,
    data: {
      url: targetUrlForBot(row.botId),
      botId: row.botId,
      conversationId: row.conversationId,
    },
  };
}
