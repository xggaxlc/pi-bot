import { t } from '../i18n';
import {
  NOTIFICATION_CLICK_EVENT,
  defaultDeduper,
  detectNotificationSupport,
  formatNotificationHint,
  getNotificationState,
  type NotificationClickDetail,
  type NotificationPayload,
  type NotificationRuntimeDeps,
} from './rules';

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
      title: t('notifications.test.title'),
      body: t('notifications.test.body'),
      tag: `pibot:test:${Date.now()}`,
      data: { url: '/' },
    },
    deps,
  );
  return shown ? { ok: true } : { ok: false, reason: t('notifications.test.blocked') };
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
