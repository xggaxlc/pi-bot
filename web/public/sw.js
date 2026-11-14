/* Pi-Bot Service Worker — safe PWA installability & notification click handler. */

const BYPASS_PREFIXES = ['/api/', '/uploads/', '/health'];
const BYPASS_EXACT = new Set(['/api', '/sw.js']);

function resolveSafeTarget(rawUrl) {
  const fallbackUrl = new URL('/', self.location.origin);
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl.startsWith('/') ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\')
  ) {
    return { targetPath: '/', targetUrl: fallbackUrl.href };
  }
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return { targetPath: '/', targetUrl: fallbackUrl.href };
    }
    const targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    return { targetPath, targetUrl: parsed.href };
  } catch {
    return { targetPath: '/', targetUrl: fallbackUrl.href };
  }
}

function shouldBypassRequest(request, url) {
  if (!request || request.method !== 'GET') return true;
  if (!url || url.origin !== self.location.origin) return true;
  if (BYPASS_EXACT.has(url.pathname)) return true;
  for (const prefix of BYPASS_PREFIXES) {
    if (url.pathname.startsWith(prefix)) return true;
  }
  const accept = request.headers && typeof request.headers.get === 'function' ? request.headers.get('accept') : '';
  if (accept && accept.includes('text/event-stream')) return true;
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k.startsWith('pibot-')).map((k) => caches.delete(k)));
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  if (shouldBypassRequest(event.request, url)) {
    return;
  }
  // Pass-through: do not intercept or cache /assets/*, index.html, or API streams,
  // so Vite hashed bundles and server responses never go stale.
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification && event.notification.data ? event.notification.data : {};
  const { targetPath, targetUrl } = resolveSafeTarget(data.url);

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        try {
          if (new URL(client.url).origin !== self.location.origin) continue;
        } catch {
          continue;
        }
        if (typeof client.postMessage === 'function') {
          client.postMessage({
            type: 'pibot:notification-click',
            botId: typeof data.botId === 'string' ? data.botId : null,
            conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
            url: targetPath,
          });
        }
        if (typeof client.focus === 'function') {
          await client.focus();
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
