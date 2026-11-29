import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { h, importWeb, readWebSource, renderUi, repoRoot } from './helpers/web.js';
import { findCalls, findEventListenerHandler, parseWebSource } from './helpers/web-ast.js';

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} should be a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

test('PWA manifest & generated PNG icons meet Android Chrome WebAPK requirements', () => {
  const webPublicDir = path.join(repoRoot, 'web/public');
  const manifestPath = path.join(webPublicDir, 'manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
    id?: string;
    name?: string;
    short_name?: string;
    start_url?: string;
    scope?: string;
    display?: string;
    theme_color?: string;
    background_color?: string;
    icons?: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
  };

  assert.equal(manifest.name, 'Pi-Bot');
  assert.equal(manifest.short_name, 'Pi-Bot');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.theme_color && manifest.theme_color.startsWith('#'));
  assert.ok(manifest.background_color && manifest.background_color.startsWith('#'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);

  const has192 = manifest.icons.some(
    (icon) => icon.type === 'image/png' && icon.sizes === '192x192' && (icon.purpose ?? 'any').includes('any'),
  );
  const has512 = manifest.icons.some(
    (icon) => icon.type === 'image/png' && icon.sizes === '512x512' && (icon.purpose ?? 'any').includes('any'),
  );
  const hasMaskable = manifest.icons.some(
    (icon) => icon.type === 'image/png' && icon.sizes === '512x512' && icon.purpose?.includes('maskable'),
  );
  assert.ok(has192, 'manifest must include a 192x192 any PNG icon');
  assert.ok(has512, 'manifest must include a 512x512 any PNG icon');
  assert.ok(hasMaskable, 'manifest must include a 512x512 maskable PNG icon');

  for (const icon of manifest.icons) {
    const rel = icon.src.replace(/^\//, '');
    const iconFile = path.join(webPublicDir, rel);
    assert.ok(fs.existsSync(iconFile), `icon file ${iconFile} should exist`);
    const dims = readPngDimensions(iconFile);
    const [w, hSize] = icon.sizes.split('x').map(Number);
    assert.equal(dims.width, w, `${icon.src} width`);
    assert.equal(dims.height, hSize, `${icon.src} height`);
  }

  const appleTouchPath = path.join(webPublicDir, 'icons/apple-touch-icon.png');
  assert.ok(fs.existsSync(appleTouchPath), 'apple-touch-icon.png should exist');
  assert.deepEqual(readPngDimensions(appleTouchPath), { width: 180, height: 180 });
});

test('web/index.html links manifest and PNG icons cleanly', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'web/index.html'), 'utf-8');
  assert.match(html, /<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"\s*\/>/);
  assert.match(html, /<link\s+rel="icon"\s+type="image\/png"\s+sizes="192x192"\s+href="\/icons\/icon-192\.png"\s*\/>/);
  assert.match(html, /<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="\/icons\/apple-touch-icon\.png"\s*\/>/);
});

test('service worker sw.js never caches API/health/SSE/assets and handles notificationclick safely', async () => {
  const swSource = fs.readFileSync(path.join(repoRoot, 'web/public/sw.js'), 'utf-8');
  const listeners = new Map<string, (event: unknown) => void>();
  const deletedCaches: string[] = [];
  const postedMessages: unknown[] = [];
  const openedUrls: string[] = [];
  let skipWaitingCalled = false;
  let claimCalled = false;
  let focused = false;
  let matchedClients: Array<{
    url: string;
    postMessage?: (msg: unknown) => void;
    focus?: () => Promise<void>;
  }> = [];

  const selfObj = {
    location: { origin: 'https://bot.example.com' },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, fn);
    },
    skipWaiting: async () => {
      skipWaitingCalled = true;
    },
    clients: {
      claim: async () => {
        claimCalled = true;
      },
      matchAll: async () => matchedClients,
      openWindow: async (url: string) => {
        openedUrls.push(url);
      },
    },
  };

  const cachesObj = {
    keys: async () => ['pibot-v1', 'other-unrelated-cache'],
    delete: async (key: string) => {
      deletedCaches.push(key);
      return true;
    },
  };

  const context = vm.createContext({
    self: selfObj,
    caches: cachesObj,
    URL,
  });
  vm.runInContext(swSource, context);

  // install
  const installWait: Promise<unknown>[] = [];
  listeners.get('install')?.({ waitUntil: (p: Promise<unknown>) => installWait.push(p) });
  await Promise.all(installWait);
  assert.equal(skipWaitingCalled, true);

  // activate cleans old pibot-* caches only
  const activateWait: Promise<unknown>[] = [];
  listeners.get('activate')?.({ waitUntil: (p: Promise<unknown>) => activateWait.push(p) });
  await Promise.all(activateWait);
  assert.deepEqual(deletedCaches, ['pibot-v1']);
  assert.equal(claimCalled, true);

  // fetch never intercepts or caches /api/*, /health, /healthz, SSE, uploads, or /assets/*
  const fetchHandler = listeners.get('fetch')!;
  const makeRequest = (url: string, method = 'GET', accept = '*/*') => ({
    url,
    method,
    headers: { get: (name: string) => (name.toLowerCase() === 'accept' ? accept : null) },
  });

  const urlsToTest = [
    makeRequest('https://bot.example.com/api/events', 'GET', 'text/event-stream'),
    makeRequest('https://bot.example.com/api/threads/c1'),
    makeRequest('https://bot.example.com/api', 'GET'),
    makeRequest('https://bot.example.com/health'),
    makeRequest('https://bot.example.com/healthz'),
    makeRequest('https://bot.example.com/uploads/b1/img.png'),
    makeRequest('https://bot.example.com/sw.js'),
    makeRequest('https://bot.example.com/assets/index-abc123.js'),
    makeRequest('https://bot.example.com/api/chat', 'POST'),
    makeRequest('https://other.example.com/manifest.webmanifest'),
  ];
  for (const req of urlsToTest) {
    let respondWithCalled = false;
    fetchHandler({
      request: req,
      respondWith: () => {
        respondWithCalled = true;
      },
    });
    assert.equal(respondWithCalled, false, `fetch handler must pass through without respondWith for ${req.url}`);
  }

  // shouldBypassRequest explicitly returns true for sensitive/API/SSE paths
  const shouldBypass = vm.runInContext('shouldBypassRequest', context) as (
    req: ReturnType<typeof makeRequest>,
    url: URL,
  ) => boolean;
  assert.equal(
    shouldBypass(
      makeRequest('https://bot.example.com/api/events', 'GET', 'text/event-stream'),
      new URL('https://bot.example.com/api/events'),
    ),
    true,
  );
  assert.equal(shouldBypass(makeRequest('https://bot.example.com/health'), new URL('https://bot.example.com/health')), true);
  assert.equal(shouldBypass(makeRequest('https://bot.example.com/healthz'), new URL('https://bot.example.com/healthz')), true);
  assert.equal(shouldBypass(makeRequest('https://bot.example.com/health/live'), new URL('https://bot.example.com/health/live')), true);
  assert.equal(shouldBypass(makeRequest('https://bot.example.com/api/bootstrap'), new URL('https://bot.example.com/api/bootstrap')), true);
  assert.equal(shouldBypass(makeRequest('https://bot.example.com/api/chat', 'POST'), new URL('https://bot.example.com/api/chat')), true);

  // notificationclick focuses existing window and posts message
  let closed = false;
  matchedClients = [
    {
      url: 'https://bot.example.com/#/b/other',
      postMessage: (msg) => postedMessages.push(msg),
      focus: async () => {
        focused = true;
      },
    },
  ];
  const clickWait1: Promise<unknown>[] = [];
  listeners.get('notificationclick')?.({
    notification: {
      close: () => {
        closed = true;
      },
      data: { url: '/#/b/bot-1', botId: 'bot-1', conversationId: 'conv-1' },
    },
    waitUntil: (p: Promise<unknown>) => clickWait1.push(p),
  });
  await Promise.all(clickWait1);
  assert.equal(closed, true);
  assert.equal(focused, true);
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    {
      type: 'pibot:notification-click',
      botId: 'bot-1',
      conversationId: 'conv-1',
      url: '/#/b/bot-1',
    },
  ]);
  assert.deepEqual(openedUrls, []);

  // notificationclick opens target URL when no matching client exists
  matchedClients = [];
  const clickWait2: Promise<unknown>[] = [];
  listeners.get('notificationclick')?.({
    notification: {
      close: () => {},
      data: { url: '/#/b/bot-2', botId: 'bot-2', conversationId: 'conv-2' },
    },
    waitUntil: (p: Promise<unknown>) => clickWait2.push(p),
  });
  await Promise.all(clickWait2);
  assert.deepEqual(openedUrls, ['https://bot.example.com/#/b/bot-2']);

  // notificationclick blocks protocol-relative, backslash, and external open-redirect URLs
  for (const evilUrl of ['//evil.com', '/\\evil.com', '/\t/evil.com', 'https://evil.com/phish', '///evil.com']) {
    const evilWait: Promise<unknown>[] = [];
    listeners.get('notificationclick')?.({
      notification: {
        close: () => {},
        data: { url: evilUrl, botId: 'bot-evil' },
      },
      waitUntil: (p: Promise<unknown>) => evilWait.push(p),
    });
    await Promise.all(evilWait);
    assert.equal(openedUrls[openedUrls.length - 1], 'https://bot.example.com/', `must reject ${evilUrl}`);
  }
});

test('notifications helper handles non-secure HTTP, iOS standalone hint, permissions, and preferences', async () => {
  const mod = await importWeb<typeof import('../web/src/lib/notifications.js')>('lib/notifications');
  const storage = createMemoryStorage();

  // Default off
  assert.equal(mod.getNotificationsEnabled(storage), false);

  // Non-secure LAN HTTP
  const insecureState = mod.getNotificationState({ isSecureContext: false, hasNotification: false }, storage);
  assert.equal(insecureState.support, 'insecure');
  assert.equal(insecureState.active, false);
  assert.match(insecureState.hint, /HTTPS/);
  const insecureEnable = await mod.requestAndEnableNotifications({
    env: { isSecureContext: false, hasNotification: false },
    storage,
  });
  assert.equal(insecureEnable.ok, false);
  assert.equal(mod.getNotificationsEnabled(storage), false);

  // iOS Safari not yet added to Home Screen
  const iosState = mod.getNotificationState(
    {
      isSecureContext: true,
      hasNotification: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      isStandalone: false,
    },
    storage,
  );
  assert.equal(iosState.support, 'unsupported');
  assert.match(iosState.hint, /主屏幕/);

  // Grant permission & persist preference
  const granted = await mod.requestAndEnableNotifications({
    env: { isSecureContext: true, hasNotification: true, permission: 'default' },
    storage,
    requestPermission: async () => 'granted',
  });
  assert.equal(granted.ok, true);
  assert.equal(granted.state.active, true);
  assert.equal(mod.getNotificationsEnabled(storage), true);
  assert.equal(storage.getItem(mod.NOTIFICATION_PREF_STORAGE_KEY), '1');

  // Disable keeps permission but turns off active state
  mod.disableNotifications(storage);
  assert.equal(mod.getNotificationsEnabled(storage), false);
  assert.equal(
    mod.getNotificationState({ isSecureContext: true, hasNotification: true, permission: 'granted' }, storage).active,
    false,
  );

  // Denied permission resets pref
  const denied = await mod.requestAndEnableNotifications({
    env: { isSecureContext: true, hasNotification: true, permission: 'default' },
    storage,
    requestPermission: async () => 'denied',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.state.support, 'denied');
  assert.equal(mod.getNotificationsEnabled(storage), false);
});

test('registerServiceWorker guards insecure/unsupported contexts and swallows registration failures', async () => {
  const mod = await importWeb<typeof import('../web/src/lib/notifications.js')>('lib/notifications');

  assert.equal(await mod.registerServiceWorker({ isSecureContext: false }, { serviceWorker: { register: async () => {} } }), false);
  assert.equal(await mod.registerServiceWorker({ isSecureContext: true }, {}), false);

  const calls: Array<{ url: string; scope?: string }> = [];
  const ok = await mod.registerServiceWorker(
    { isSecureContext: true },
    {
      serviceWorker: {
        register: async (url, opts) => {
          calls.push({ url, scope: opts?.scope });
        },
      },
    },
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, [{ url: '/sw.js', scope: '/' }]);

  const failed = await mod.registerServiceWorker(
    { isSecureContext: true },
    {
      serviceWorker: {
        register: async () => {
          throw new Error('HTTP unsupported');
        },
      },
    },
  );
  assert.equal(failed, false);
});

test('notification payload builders, visibility gating, deduplication, and SW/Notification dispatch', async () => {
  const mod = await importWeb<typeof import('../web/src/lib/notifications.js')>('lib/notifications');

  // Suppresses visible active conversation assistant reply
  assert.equal(
    mod.buildEntryNotification(
      { id: 'e1', conversationId: 'c1', seq: 1, role: 'assistant', text: '完成啦' },
      { botId: 'b1', botName: '助手', activeConversationId: 'c1', visibilityState: 'visible' },
    ),
    null,
  );

  // Fires when page is hidden even on active conversation
  const hiddenAssistant = mod.buildEntryNotification(
    { id: 'e1', conversationId: 'c1', seq: 1, role: 'assistant', text: '后台完成了任务' },
    { botId: 'b1', botName: '助手', activeConversationId: 'c1', visibilityState: 'hidden' },
  );
  assert.equal(hiddenAssistant?.title, '助手 发来回复');
  assert.equal(hiddenAssistant?.body, '后台完成了任务');

  // Empty assistant text ignored
  assert.equal(
    mod.buildEntryNotification(
      { id: 'e2', conversationId: 'c1', seq: 2, role: 'assistant', text: '   ' },
      { botId: 'b1', botName: '助手', activeConversationId: 'c1', visibilityState: 'hidden' },
    ),
    null,
  );

  // bot-file & decision & scheduled-report
  const filePayload = mod.buildEntryNotification(
    {
      id: 'e3',
      conversationId: 'c2',
      seq: 3,
      role: 'bot-file',
      text: '',
      attachments: [{ kind: 'file', name: 'report.pdf', url: '/uploads/b1/report.pdf', size: 12 }],
    },
    { botId: 'b2', botName: '分析', activeConversationId: 'c1', visibilityState: 'visible' },
  );
  assert.equal(filePayload?.title, '分析 发送了文件');
  assert.equal(filePayload?.body, 'report.pdf');

  const videoPayload = mod.buildEntryNotification(
    {
      id: 'e3-vid',
      conversationId: 'c2',
      seq: 3,
      role: 'bot-file',
      text: '',
      attachments: [{ kind: 'video', name: 'demo.mp4', url: '/uploads/b1/demo.mp4', size: 1200 }],
    },
    { botId: 'b2', botName: '分析', activeConversationId: 'c1', visibilityState: 'visible' },
  );
  assert.equal(videoPayload?.title, '分析 发送了视频');
  assert.equal(videoPayload?.body, 'demo.mp4');

  const pendingDecision = mod.buildEntryNotification(
    {
      id: 'e4',
      conversationId: 'c1',
      seq: 4,
      role: 'work-progress',
      progressKind: 'decision',
      text: '是否继续删除旧表？',
    },
    { botId: 'b1', botName: '助手', activeConversationId: 'c1', visibilityState: 'hidden' },
  );
  assert.equal(pendingDecision?.title, '助手 需要你做决定');

  assert.equal(
    mod.buildEntryNotification(
      {
        id: 'e4-done',
        conversationId: 'c1',
        seq: 5,
        role: 'work-progress',
        progressKind: 'decision',
        answeredWith: '允许',
        text: '已回答',
      },
      { botId: 'b1', botName: '助手', activeConversationId: 'c1', visibilityState: 'hidden' },
    ),
    null,
  );

  const schedPayload = mod.buildEntryNotification(
    {
      id: 'e5',
      conversationId: 'c1',
      seq: 6,
      role: 'scheduled-report',
      text: '',
      title: '每日巡检',
      status: 'failed',
      scheduleSummary: '连接超时',
    },
    { botId: 'b1', botName: '巡检', activeConversationId: 'c1', visibilityState: 'hidden' },
  );
  assert.equal(schedPayload?.title, '巡检 · 定时任务执行异常');
  assert.equal(schedPayload?.body, '连接超时');

  // Approval notification
  assert.equal(
    mod.buildApprovalNotification(
      {
        id: 'ap-1',
        botId: 'b1',
        conversationId: 'c1',
        tool: 'bash',
        argsSummary: 'rm -rf',
        status: 'pending',
        createdAt: 1,
        expiresAt: 2,
      },
      { botName: '助手', activeBotId: 'b1', visibilityState: 'visible' },
    ),
    null,
  );
  const approvalPayload = mod.buildApprovalNotification(
    {
      id: 'ap-1',
      botId: 'b2',
      conversationId: 'c2',
      tool: 'bash',
      argsSummary: 'ls',
      reason: '需要确认命令',
      status: 'pending',
      createdAt: 1,
      expiresAt: 2,
    },
    { botName: '运维', activeBotId: 'b1', visibilityState: 'visible' },
  );
  assert.equal(approvalPayload?.title, '运维 请求安全审批');
  assert.match(approvalPayload?.body ?? '', /bash：需要确认命令/);

  // Activity notification for inactive bot
  assert.equal(
    mod.buildActivityNotification(
      { botId: 'b1', conversationId: 'c1', latestSeq: 10, unreadCount: 1 },
      { reason: 'entry', prevLatestSeq: 9, botName: 'B1', activeBotId: 'b1', activeConversationId: 'c1' },
    ),
    null,
  );
  const activityPayload = mod.buildActivityNotification(
    { botId: 'b2', conversationId: 'c2', latestSeq: 10, readSeq: 8, unreadCount: 2 },
    { reason: 'entry', prevLatestSeq: 9, botName: 'B2', activeBotId: 'b1', activeConversationId: 'c1' },
  );
  assert.equal(activityPayload?.title, 'B2 发来新消息');

  // Deduplication & seeding prevent replay notifications
  const storage = createMemoryStorage();
  mod.setNotificationsEnabled(true, storage);
  const deduper = mod.createNotificationDeduper();
  mod.seedSeenEntries([{ id: 'seeded-1', conversationId: 'c1', seq: 99, role: 'assistant', text: 'old' }], deduper);

  const swShown: Array<{ title: string; body?: string }> = [];
  const deps = {
    env: { isSecureContext: true, hasNotification: true, permission: 'granted' as NotificationPermission },
    storage,
    deduper,
    getRegistration: async () => ({
      active: {},
      showNotification: async (title: string, opts?: NotificationOptions) => {
        swShown.push({ title, body: opts?.body });
      },
    }),
  };

  const seededPayload = mod.buildEntryNotification(
    { id: 'seeded-1', conversationId: 'c1', seq: 99, role: 'assistant', text: 'old' },
    { botId: 'b1', botName: 'B1', activeConversationId: 'c2', visibilityState: 'hidden' },
  )!;
  assert.equal(await mod.dispatchNotification(seededPayload, deps), false);

  assert.equal(await mod.dispatchNotification(hiddenAssistant!, deps), true);
  assert.equal(await mod.dispatchNotification(hiddenAssistant!, deps), false);
  assert.equal(swShown.length, 1);

  // Fallback to window.Notification when no active SW registration
  const ctorCalls: string[] = [];
  class FakeNotification {
    onclick: (() => void) | null = null;
    constructor(title: string) {
      ctorCalls.push(title);
    }
    close() {}
  }
  const freshDeduper = mod.createNotificationDeduper();
  const fallbackOk = await mod.dispatchNotification(filePayload!, {
    env: { isSecureContext: true, hasNotification: true, permission: 'granted' },
    storage,
    deduper: freshDeduper,
    getRegistration: async () => undefined,
    NotificationCtor: FakeNotification as unknown as new (title: string, options?: NotificationOptions) => Notification,
  });
  assert.equal(fallbackOk, true);
  assert.deepEqual(ctorCalls, ['分析 发送了文件']);
});

test('useAppEvents & main.tsx wire SW registration and suppress replay notifications', () => {
  assert.ok(
    findCalls(parseWebSource('main.tsx'), 'registerServiceWorker').length >= 1,
    'main.tsx 必须调用 registerServiceWorker',
  );

  const eventsProgram = parseWebSource('app/useAppEvents.ts');
  // Seeded on refresh, catchUp, and snapshot; never dispatches notifications in snapshot/catchUp/connected
  assert.ok(
    findCalls(eventsProgram, 'seedSeenEntries').length >= 3,
    'seedSeenEntries must be called in refreshTranscript, catchUpTranscript, and snapshot',
  );
  assert.equal(
    findCalls(eventsProgram, 'attachNotificationClickHandler').length,
    1,
    'attachNotificationClickHandler should only be mounted once',
  );
  const entriesListener = findEventListenerHandler('app/useAppEvents.ts', 'entries');
  const approvalListener = findEventListenerHandler('app/useAppEvents.ts', 'approval');
  assert.ok(entriesListener, 'useAppEvents 必须监听 entries');
  assert.ok(approvalListener, 'useAppEvents 必须监听 approval');
  assert.ok(
    findCalls(entriesListener.handler, 'dispatchNotification').length >= 1,
    'entries 处理器必须 dispatchNotification',
  );
  assert.ok(
    findCalls(approvalListener.handler, 'dispatchNotification').length >= 1,
    'approval 处理器必须 dispatchNotification',
  );
  const eventsSrc = readWebSource('app/useAppEvents.ts');
  assert.match(eventsSrc, /onActivity:\s*\(rows,\s*reason\)/);
});

test('Settings GeneralTab and Sidebar render notification controls cleanly under SSR', async () => {
  const { GeneralTab } = await importWeb<typeof import('../web/src/features/settings/modal/GeneralTab.js')>(
    'features/settings/modal/GeneralTab',
  );
  const { Sidebar } = await importWeb<typeof import('../web/src/features/sidebar/Sidebar.js')>(
    'features/sidebar/Sidebar',
  );

  const generalHtml = await renderUi(
    h(GeneralTab, {
      specs: [],
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );
  assert.match(generalHtml, /浏览器通知/);
  assert.match(generalHtml, /role="switch"/);
  assert.match(generalHtml, /当前浏览器不支持系统通知|HTTPS/);

  const sidebarHtml = await renderUi(
    h(Sidebar, {
      version: '0.0.0-test',
      bots: [{ id: 'b1', name: 'Helper', workspace: 'ws1', model: 'm1', active: true }],
      groups: [],
      activeBotId: 'b1',
      onSelectBot: () => {},
      onOpenSettings: () => {},
      onCreateBot: () => {},
      onCreateGroup: () => {},
      onMoveBot: async () => {},
      onEditBot: () => {},
      onCloneBot: () => {},
      onDeleteBot: async () => {},
      onToggleBotPin: () => {},
      onToggleBotLocked: async () => {},
      onToggleGroupPin: () => {},
    }),
  );
  assert.match(sidebarHtml, /浏览器通知/);
});
