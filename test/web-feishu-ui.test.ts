/**
 * Feishu integration UI & controller tests (`kernel-plugins/feishu/client/*` + `EditBotModal` tab wiring).
 *
 * Uses mocked `fetch`, deterministic fake clock/timers, fake visibility document,
 * SSR static markup (`renderUi`), and `react-test-renderer` (`installMinimalDom`) for real effect/dialog coverage.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';
import type { FeishuBindingView, FeishuState } from '../kernel-plugins/feishu/shared/types.js';

installSsrDialogPortal();

const i18n = await importWeb<{
  setLocalePreference: (pref: 'auto' | 'zh-Hans' | 'zh-Hant' | 'en') => void;
  getActiveLocale: () => string;
  t: (key: string, params?: Record<string, string | number>) => string;
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
}>('lib/i18n');

const { installPlatformModules } = await importWeb<{ installPlatformModules: () => void }>('plugins/platformModules');
const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');
const { api: webApi } = await importWeb<{ api: any }>('lib/api');
installPlatformModules();
(globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__ ??= () => {};
const bundle = await new KernelClientBundler().bundle('feishu', path.resolve('kernel-plugins/feishu'), 'client.tsx');
const feishuClient = (await import(
  `data:text/javascript;base64,${Buffer.from(bundle.code, 'utf8').toString('base64')}`
)) as {
  default: { apply: (ctx: any) => void };
  FeishuController: any;
  formatCountdownMs: (ms: number) => string;
  FeishuTab: any;
  FEISHU_LOCALE_MESSAGES: Record<string, Record<string, string>>;
  resolveFeishuLocale: (pref?: string) => 'zh-Hans' | 'zh-Hant' | 'en';
  translateFeishu: (locale: 'zh-Hans' | 'zh-Hant' | 'en', key: string, params?: Record<string, string | number>) => string;
};
feishuClient.default.apply({
  pluginId: 'feishu',
  slots: {
    registerKeyed: (name: string, key: string, component: any, opts?: any) =>
      slotRegistry.registerKeyed(name, key, component, { ...opts, pluginId: 'feishu' }),
    registerList: (name: string, component: any, opts?: any) =>
      slotRegistry.registerList(name, component, { ...opts, pluginId: 'feishu' }),
    registerSingle: (name: string, component: any, opts?: any) =>
      slotRegistry.registerSingle(name, component, { ...opts, pluginId: 'feishu' }),
    registerChain: (name: string, component: any, opts?: any) =>
      slotRegistry.registerChain(name, component, { ...opts, pluginId: 'feishu' }),
  },
  toolLabels: { register: () => () => {} },
  api: webApi,
  effect: () => {},
});
const { FeishuController, formatCountdownMs, FeishuTab, FEISHU_LOCALE_MESSAGES, resolveFeishuLocale, translateFeishu } = feishuClient;
const { QrCode: FeishuQrCode, generateQrSvgData } = await importWeb<{
  QrCode: any;
  generateQrSvgData: (text: string) => Promise<{ size: number; path: string }>;
}>('ui/QrCode');
const { EditBotModal } = await importWeb<{ EditBotModal: any }>('components/EditBotModal');

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

type FetchHandler = (call: FetchCall, init?: RequestInit) => Response | Promise<Response>;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withMockFetch<T>(handler: FetchHandler, fn: (calls: FetchCall[]) => Promise<T>): Promise<T> {
  const prevFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    const call: FetchCall = { url, method, body };
    calls.push(call);
    return handler(call, init);
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = prevFetch;
  }
}

function createFakeScheduler(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { at: currentNow + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    timers.delete(handle as unknown as number);
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  };
  const advanceBy = async (ms: number) => {
    const target = currentNow + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      currentNow = entry.at;
      entry.fn();
      await flushMicrotasks();
    }
    currentNow = target;
    await flushMicrotasks();
  };

  return {
    now: () => currentNow,
    setTimer,
    clearTimer,
    pendingCount: () => timers.size,
    flushMicrotasks,
    advanceBy,
  };
}

function createFakeVisibilityDoc(initial: 'visible' | 'hidden' = 'visible') {
  let state: 'visible' | 'hidden' = initial;
  const listeners = new Set<() => void>();
  return {
    get visibilityState() { return state; },
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') listeners.delete(listener);
    },
    listenerCount: () => listeners.size,
    setState(next: 'visible' | 'hidden') {
      state = next;
      // oxlint-disable-next-line unicorn/no-useless-spread -- 先快照监听器集合，避免回调内退订/增订影响本轮通知
      for (const fn of [...listeners]) fn();
    },
  };
}

function makeController(sched: ReturnType<typeof createFakeScheduler>, extra: Record<string, unknown> = {}) {
  return new FeishuController({
    now: sched.now,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    loadFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.loadFailed'),
    actionFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.actionFailed'),
    pollFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.waiting.pollError'),
    stateChangedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.stateChanged'),
    ...extra,
  });
}

function nodeText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(nodeText).join('');
  return '';
}

function findButtonsByText(root: any, label: string): any[] {
  return root.findAll((node: any) => node.type === 'button' && nodeText(node).includes(label));
}

async function flushUi(steps = 8): Promise<void> {
  await renderer.act(async () => {
    for (let i = 0; i < steps; i += 1) await Promise.resolve();
  });
}

function withMinimalDom<T>(fn: () => Promise<T>): Promise<T> {
  const restore = installMinimalDom();
  const prevMO = (globalThis as any).MutationObserver;
  const prevGetComputedStyle = (globalThis as any).window?.getComputedStyle;
  (globalThis as any).MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  const doc = (globalThis as any).document;
  if (doc?.body) {
    doc.body.insertAdjacentElement = () => {};
    doc.body.contains = () => false;
  }
  const origCreateElement = doc?.createElement;
  if (doc && origCreateElement) {
    doc.createElement = (...args: any[]) => {
      const el = origCreateElement(...args);
      el.remove = () => {};
      el.insertAdjacentElement = () => {};
      el.contains = () => false;
      el.focus = el.focus ?? (() => {});
      return el;
    };
  }
  if (doc) {
    doc.querySelectorAll = () => [];
    doc.querySelector = () => null;
    doc.activeElement = doc.body;
  }
  if ((globalThis as any).window) {
    (globalThis as any).window.MutationObserver = (globalThis as any).MutationObserver;
  }
  return fn().finally(() => {
    if (prevMO === undefined) delete (globalThis as any).MutationObserver;
    else (globalThis as any).MutationObserver = prevMO;
    if ((globalThis as any).window && prevGetComputedStyle !== undefined) {
      (globalThis as any).window.getComputedStyle = prevGetComputedStyle;
    }
    restore();
  });
}

const WARNING_ZH = '同一个飞书应用不要在多处启用，否则消息会丢。';

test('helpers: formatCountdownMs formats edge cases', () => {
  assert.equal(formatCountdownMs(0), '00:00');
  assert.equal(formatCountdownMs(-5000), '00:00');
  assert.equal(formatCountdownMs(59_100), '01:00');
  assert.equal(formatCountdownMs(600_000), '10:00');
  assert.equal(formatCountdownMs(65_000), '01:05');
});

test('FeishuQrCode: lazy-loads qrcode-generator and builds valid SVG path', async () => {
  const data = await generateQrSvgData('https://open.feishu.cn/app/register?token=test&lang=zh');
  assert.ok(data.size >= 25, `unexpected QR matrix size: ${data.size}`);
  assert.ok(data.path.startsWith('M') && data.path.includes('h1v1h-1z'));

  const html = await renderUi(
    h(FeishuQrCode, {
      value: 'https://open.feishu.cn/test',
      ariaLabel: '扫码接入',
      loadingText: '正在生成二维码…',
      errorText: '二维码生成失败',
    }),
  );
  assert.ok(html.includes('正在生成二维码'));
});

test('EditBotModal renders Feishu tab for both native Bot and ACP Bot', async () => {
  i18n.setLocalePreference('zh-Hans');
  const nativeBot = {
    id: 'bot-native',
    name: 'NativeBot',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };
  const acpBot = { ...nativeBot, id: 'bot-acp', name: 'AcpBot', acpAgentId: 'claude-acp' };

  for (const bot of [nativeBot, acpBot]) {
    const html = await renderUi(h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }));
    assert.ok(html.includes('id="edit-bot-tab-plugin-feishu"'), `missing feishu tab for ${bot.id}`);
    assert.ok(html.includes('id="edit-bot-panel-plugin-feishu"'), `missing feishu tabpanel for ${bot.id}`);
    assert.ok(html.includes('飞书'), `missing Feishu label for ${bot.id}`);
    assert.ok(html.includes(WARNING_ZH), `missing single-instance warning for ${bot.id}`);
  }

  // Tab-bar copy follows the active UI locale instead of a hardcoded zh-Hans string.
  const tabText = (html: string): string => {
    const match = html.match(/id="edit-bot-tab-plugin-feishu"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(match, 'missing feishu tab button');
    return match[1]!.replace(/<[^>]+>/g, '').trim();
  };
  try {
    assert.equal(
      tabText(await renderUi(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: nativeBot, onSaved: async () => {} }))),
      '飞书飞书',
    );

    i18n.setLocalePreference('en');
    const enHtml = await renderUi(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: nativeBot, onSaved: async () => {} }));
    assert.equal(tabText(enHtml), 'FeishuFeishu');
    assert.equal(enHtml.includes('>飞书<'), false, 'Chinese tab label must not leak into the English UI');

    i18n.setLocalePreference('zh-Hant');
    const hantHtml = await renderUi(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: nativeBot, onSaved: async () => {} }));
    assert.equal(tabText(hantHtml), '飛書飛書');
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('unbound state & load error retry: friendly copy only, no raw error, no polling', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler();
  let attempt = 0;

  await withMockFetch(
    (call) => {
      assert.equal(call.url, '/api/p/feishu/bots/bot-a');
      attempt += 1;
      if (attempt === 1) return jsonRes({ error: 'ECONNREFUSED 127.0.0.1:9999' }, 500);
      return jsonRes({ binding: null } satisfies FeishuState);
    },
    async (calls) => {
      const controller = makeController(sched);
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      assert.equal(controller.getSnapshot().phase, 'load_error');
      const errHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(errHtml.includes(WARNING_ZH));
      assert.ok(errHtml.includes('读取飞书状态失败，请稍后重试。'));
      assert.equal(errHtml.includes('ECONNREFUSED'), false, 'raw technical error must not leak');
      assert.ok(errHtml.includes('重试'));

      await controller.loadState();
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'unbound');
      assert.equal(controller.getSnapshot().error, '');
      assert.equal(sched.pendingCount(), 0, 'unbound state must not schedule polling');

      const unboundHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(unboundHtml.includes('接入飞书'));
      await sched.advanceBy(20_000);
      assert.equal(calls.length, 2, 'must not poll while unbound');
      controller.dispose();
    },
  );
});

test('registering flow: safe https link without aria-live countdown, denied hides raw message, network error keeps polling and recovers, 400/404 terminates', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let startCount = 0;
  let statusQueue: Array<Response | 'throw'> = [];
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/p/feishu/bots/bot-a/register' && call.method === 'POST') {
        startCount += 1;
        return jsonRes({
          sessionId: `sid-${startCount}`,
          url: `https://open.feishu.cn/register/${startCount}`,
          expiresAt: sched.now() + 60_000,
        });
      }
      if (call.url.startsWith('/api/p/feishu/bots/bot-a/register/sid-') && call.method === 'GET') {
        const next = statusQueue.shift();
        if (next === 'throw') throw new Error('network dropped');
        return next ?? jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 2000 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 1. Start register -> safe https link + referrerPolicy + no aria-live on countdown -> server expired
      statusQueue = [jsonRes({ status: 'pending' }), jsonRes({ status: 'expired' })];
      await controller.startRegister();
      const regHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(regHtml.includes('href="https://open.feishu.cn/register/1"'));
      assert.ok(regHtml.includes('也可以选择已有的应用'), 'scan page says existing apps can be picked');
      assert.ok(regHtml.includes('正在别处使用的应用不要选'));
      assert.ok(regHtml.includes('referrerPolicy="no-referrer"') || regHtml.includes('referrerpolicy="no-referrer"'));
      assert.ok(regHtml.includes('剩余有效时间 01:00'));
      assert.equal(/aria-live="[^"]*"[^>]*>剩余有效时间/.test(regHtml), false, 'countdown must not have aria-live');
      assert.equal(/<p[^>]*aria-live=[^>]*>[^<]*剩余有效时间/.test(regHtml), false, 'no aria-live on countdown p');

      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().remainingMs, 58_000);

      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0, 'polling must stop on server expiry');

      // 2. Denied -> shows local copy only, NOT raw server message
      statusQueue = [jsonRes({ status: 'denied', message: 'internal rpc code 999' })];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().registerOutcome, 'denied');
      const deniedHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(deniedHtml.includes('已拒绝授权'));
      assert.equal(deniedHtml.includes('internal rpc code 999'), false, 'raw server message must not be displayed');

      // 3. Network error and 500 during poll keep polling and recover to success
      statusQueue = ['throw', jsonRes({ error: 'bad gateway' }, 502), jsonRes({ status: 'success' })];
      stateBody = { binding: { status: 'waiting_group', ownerKnown: false, connection: 'connected', candidates: [] } };
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'registering', 'network error must NOT fail attempt');
      assert.equal(controller.getSnapshot().pollError, '自动刷新失败，请稍后重试。');
      assert.ok(sched.pendingCount() > 0, 'must continue polling after network error');
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'registering', '502 must NOT fail attempt');
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'binding', 'recovery poll must succeed');
      assert.equal(controller.getSnapshot().pollError, '', 'old poll error must clear on success');

      // 4. Reset to unbound, verify HTTP 404 terminates as expired and HTTP 400 terminates as error
      stateBody = { binding: null };
      await controller.loadState();
      statusQueue = [jsonRes({ error: 'gone' }, 404)];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0);

      statusQueue = [jsonRes({ error: 'bad session' }, 400)];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'error');
      assert.equal(sched.pendingCount(), 0);

      // 5. A server "error" with plain words (app already bound to another bot) shows them.
      const takenMessage = '这个飞书应用已接在「Owner Bot」上，请先在那边解绑，或换一个应用。';
      statusQueue = [jsonRes({ status: 'error', message: takenMessage })];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerMessage, takenMessage);
      const takenHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(takenHtml.includes('Owner Bot'), 'conflict words are shown on the failed scan page');
      assert.ok(takenHtml.includes('重新扫码'));

      controller.dispose();
    },
  );
});

test('registering URL guard rejects http:, embedded credentials, and javascript:', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const badUrls = [
    'javascript:alert(1)',
    'http://open.feishu.cn/register',
    'https://user:pass@open.feishu.cn/register',
  ];
  let idx = 0;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a') return jsonRes({ binding: null });
      if (call.method === 'POST' && call.url.endsWith('/register')) {
        const url = badUrls[idx++];
        return jsonRes({ sessionId: `sid-${idx}`, url, expiresAt: sched.now() + 60_000 });
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      const controller = makeController(sched);
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      for (const bad of badUrls) {
        await controller.startRegister();
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
        assert.equal(html.includes('target="_blank"'), false, `unsafe URL rendered as link: ${bad}`);
        assert.ok(html.includes('授权链接格式无效'), `missing invalid URL notice for ${bad}`);
      }
      controller.dispose();
    },
  );
});

test('registering clock skew & last-second success & tab/visibility return after expiry', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(1_000_000);
  const doc = createFakeVisibilityDoc('visible');
  let regCalls = 0;
  let mode: 'last_second' | 'tab_return' | 'clock_fast' = 'last_second';
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/p/feishu/bots/bot-a/register' && call.method === 'POST') {
        regCalls += 1;
        // clock_fast simulates browser clock 11 minutes ahead (expiresAt already 1 minute in the past).
        const expiresAt = mode === 'clock_fast' ? sched.now() - 60_000 : sched.now() + 5_000;
        return jsonRes({ sessionId: `sid-${regCalls}`, url: `https://open.feishu.cn/${regCalls}`, expiresAt });
      }
      if (call.method === 'GET' && call.url.includes('/register/')) {
        if (mode === 'last_second') {
          // Still pending before 00:00; succeeds right at 00:00 check!
          return sched.now() >= 1_005_000 ? jsonRes({ status: 'success' }) : jsonRes({ status: 'pending' });
        }
        return jsonRes({ status: 'success' });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { doc, registerPollMs: 3000, tickMs: 1000 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // A. Last-second success: countdown hits 00:00 and re-checks server instead of expiring locally.
      mode = 'last_second';
      stateBody = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } };
      await controller.startRegister();
      await sched.advanceBy(4000);
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().remainingMs, 1000);
      await sched.advanceBy(1000);
      assert.equal(controller.getSnapshot().phase, 'binding', 'must discover server success at 00:00');
      assert.notEqual(controller.getSnapshot().registerOutcome, 'expired');

      // B. Switch tab away, pass expiresAt, switch back -> polls immediately and discovers success.
      mode = 'tab_return';
      stateBody = { binding: null };
      await controller.loadState();
      await controller.startRegister();
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: false });
      assert.equal(sched.pendingCount(), 0, 'timers stop while tab inactive');
      const callsBefore = calls.length;
      await sched.advanceBy(120_000);
      assert.equal(calls.length, callsBefore, 'no polling while tab inactive');
      stateBody = { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] } };
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.advanceBy(0);
      assert.equal(controller.getSnapshot().phase, 'binding', 'must discover success after returning past expiresAt');
      assert.equal(controller.getSnapshot().binding?.status, 'active');

      // C. Browser clock 11 minutes fast -> startRegister still enters registering, polls, and succeeds.
      mode = 'clock_fast';
      stateBody = { binding: null };
      await controller.loadState();
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'registering', 'fast clock must not fail immediately');
      assert.equal(controller.getSnapshot().remainingMs, 0);
      stateBody = { binding: { status: 'waiting_group', ownerKnown: false, connection: 'connected', candidates: [] } };
      await sched.advanceBy(3000);
      assert.equal(controller.getSnapshot().phase, 'binding', 'fast clock must still complete scan');

      // D. Background visibility pauses polling; returning to foreground polls immediately.
      stateBody = { binding: null };
      await controller.loadState();
      await controller.startRegister();
      const beforeHide = calls.length;
      doc.setState('hidden');
      assert.equal(sched.pendingCount(), 0, 'timers stop when page is hidden');
      await sched.advanceBy(30_000);
      assert.equal(calls.length, beforeHide, 'no polling while page is hidden');
      stateBody = { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] } };
      doc.setState('visible');
      await sched.advanceBy(0);
      assert.equal(controller.getSnapshot().phase, 'binding', 'foreground return must poll immediately');

      controller.dispose();
      assert.equal(doc.listenerCount(), 0, 'dispose removes visibilitychange listener');
    },
  );
});

test('acceptState shows a state saved elsewhere, but not for another bot or a closed modal', async () => {
  const state = (ownerName: string): FeishuState => ({
    binding: { status: 'active', ownerKnown: true, ownerName, chatName: '群', connection: 'connected', candidates: [] },
  });
  await withMockFetch(
    () => jsonRes(state('原来')),
    async () => {
      const controller = new FeishuController({ scheduler: createFakeScheduler() });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await controller.loadState();
      controller.acceptState('bot-a', state('保存后'));
      assert.equal(controller.getSnapshot().binding?.ownerName, '保存后');
      controller.acceptState('bot-b', state('别的'));
      assert.equal(controller.getSnapshot().binding?.ownerName, '保存后');
      controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: true });
      controller.acceptState('bot-a', state('关闭后'));
      assert.notEqual(controller.getSnapshot().binding?.ownerName, '关闭后');
      controller.dispose();
    },
  );
});

test('cancelRegister re-reads state when server just succeeded; closing modal never sends DELETE', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const lateStart = deferred<Response>();
  let startAttempt = 0;
  let stateBody: FeishuState = { binding: null };
  let cancelStatus = 409;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/p/feishu/bots/bot-a/register' && call.method === 'POST') {
        startAttempt += 1;
        if (startAttempt <= 2) {
          return jsonRes({ sessionId: `sid-${startAttempt}`, url: `https://open.feishu.cn/${startAttempt}`, expiresAt: sched.now() + 60_000 });
        }
        return lateStart.promise;
      }
      if (call.method === 'DELETE' && call.url.includes('/register/')) {
        return jsonRes({ error: 'already finished' }, cancelStatus);
      }
      return jsonRes({ status: 'pending' });
    },
    async (calls) => {
      const controller = makeController(sched, { registerPollMs: 2000 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 1. User explicitly clicks Cancel right as server finishes -> DELETE sent, GET discovers waiting_group, no error.
      await controller.startRegister();
      stateBody = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } };
      await controller.cancelRegister();
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/feishu/bots/bot-a/register/sid-1'));
      assert.equal(controller.getSnapshot().phase, 'binding');
      assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');
      assert.equal(controller.getSnapshot().error, '');

      // 2. Closing modal stops polling and does NOT send DELETE.
      stateBody = { binding: null };
      cancelStatus = 200;
      await controller.loadState();
      await controller.startRegister();
      const deletesBeforeClose = calls.filter((c) => c.method === 'DELETE').length;
      controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
      await sched.flushMicrotasks();
      assert.equal(sched.pendingCount(), 0);
      assert.equal(calls.filter((c) => c.method === 'DELETE').length, deletesBeforeClose, 'closing modal must NOT send DELETE');

      // 3. Re-open, start register, close BEFORE start resolves -> late session NOT deleted and ignored.
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const pendingStart = controller.startRegister();
      controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
      lateStart.resolve(jsonRes({ sessionId: 'sid-late', url: 'https://open.feishu.cn/late', expiresAt: sched.now() + 60_000 }));
      await pendingStart;
      await sched.flushMicrotasks();
      assert.equal(calls.filter((c) => c.method === 'DELETE').length, deletesBeforeClose, 'late startRegister after close must NOT send DELETE');
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.equal(sched.pendingCount(), 0);

      controller.dispose();
    },
  );
});

test('register success loads waiting_group binding and polls connecting/waiting_group until active+connected', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let stateCalls = 0;
  const states: FeishuState[] = [
    { binding: null },
    { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } },
    { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '研发群', connection: 'connecting', candidates: [] } },
    { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '研发群', connection: 'connected', candidates: [] } },
  ];

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        return jsonRes(states[Math.min(stateCalls++, states.length - 1)]);
      }
      if (call.url === '/api/p/feishu/bots/bot-a/register' && call.method === 'POST') {
        return jsonRes({ sessionId: 'sid-ok', url: 'https://open.feishu.cn/ok', expiresAt: sched.now() + 60_000 });
      }
      return jsonRes({ status: 'success' });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 2000, waitingPollMs: 2500 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');

      await sched.advanceBy(2500);
      assert.equal(controller.getSnapshot().binding?.status, 'active');
      assert.equal(controller.getSnapshot().binding?.connection, 'connecting');
      assert.ok(sched.pendingCount() > 0, 'connecting status must keep polling');

      await sched.advanceBy(2500);
      assert.equal(controller.getSnapshot().binding?.connection, 'connected');
      assert.equal(sched.pendingCount(), 0, 'polling stops once active and connected');
      controller.dispose();
    },
  );
});

test('tab inactive pauses polling and resuming reloads state; pollStopped shows Retry button', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let failPoll = false;
  let stateBody: FeishuState = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        if (failPoll) return jsonRes({ error: 'not found' }, 404);
        return jsonRes(stateBody);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { waitingPollMs: 2000 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(calls.length, 1);

      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: false });
      assert.equal(sched.pendingCount(), 0);
      await sched.advanceBy(10_000);
      assert.equal(calls.length, 1);

      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(calls.length, 2, 'resuming tab re-reads state immediately');

      // Fatal 404 stops waiting poll and exposes Retry button.
      failPoll = true;
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().pollStopped, true);
      assert.equal(sched.pendingCount(), 0);
      const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(html.includes('自动刷新失败，请稍后重试。'));
      assert.ok(html.includes('重试'));

      // Retry resumes polling and clears old pollError.
      failPoll = false;
      controller.retryPoll();
      await sched.advanceBy(0);
      assert.equal(controller.getSnapshot().pollStopped, false);
      assert.equal(controller.getSnapshot().pollError, '');
      controller.dispose();
    },
  );
});

test('switching Bot discards late GET, poll, action, and startRegister responses without deleting old session', async () => {
  const sched = createFakeScheduler(100_000);
  const botAGet = deferred<Response>();
  const botAPoll = deferred<Response>();
  const botAConfirm = deferred<Response>();
  const botAStart = deferred<Response>();
  let botAGetCount = 0;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') {
        botAGetCount += 1;
        if (botAGetCount === 1) {
          return jsonRes({
            binding: {
              status: 'waiting_group',
              ownerKnown: true,
              connection: 'connected',
              candidates: [{ messageId: 'm1', senderName: 'OldOwner', senderIdTail: '0001', chatName: 'OldChat', preview: 'hi', createdAt: sched.now() }],
            },
          });
        }
        return botAPoll.promise;
      }
      if (call.url === '/api/p/feishu/bots/bot-a/candidates/m1/confirm') return botAConfirm.promise;
      if (call.url === '/api/p/feishu/bots/bot-a/register') return botAStart.promise;
      if (call.url === '/api/p/feishu/bots/bot-b' && call.method === 'GET') {
        return jsonRes({
          binding: { status: 'active', ownerKnown: true, ownerName: 'BotBOwner', chatName: 'BotBChat', connection: 'connected', candidates: [] },
        });
      }
      if (call.url === '/api/p/feishu/bots/bot-c' && call.method === 'GET') return botAGet.promise;
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { waitingPollMs: 2000 });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const confirmPromise = controller.confirmCandidate('m1');
      const startPromise = controller.startRegister();
      await sched.advanceBy(2000);

      controller.sync({ botId: 'bot-b', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().binding?.ownerName, 'BotBOwner');

      botAPoll.resolve(jsonRes({ binding: { status: 'active', ownerKnown: true, ownerName: 'STALE_POLL_A', chatName: 'X', connection: 'disconnected', candidates: [] } }));
      botAConfirm.resolve(jsonRes({ binding: { status: 'active', ownerKnown: true, ownerName: 'STALE_CONFIRM_A', chatName: 'X', connection: 'disconnected', candidates: [] } }));
      botAStart.resolve(jsonRes({ sessionId: 'sid-old-bot', url: 'https://open.feishu.cn/old', expiresAt: sched.now() + 60_000 }));
      await Promise.all([confirmPromise, startPromise]);
      await sched.flushMicrotasks();

      assert.equal(controller.getSnapshot().binding?.ownerName, 'BotBOwner');
      assert.equal(calls.some((c) => c.method === 'DELETE'), false, 'switching Bot must NOT send DELETE');

      controller.sync({ botId: 'bot-c', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      controller.sync({ botId: 'bot-b', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      botAGet.resolve(jsonRes({ binding: { status: 'suspended', ownerKnown: true, ownerName: 'STALE_C', connection: 'disconnected', candidates: [] } }));
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().binding?.ownerName, 'BotBOwner');
      controller.dispose();
    },
  );
});

test('waiting_group candidates: neutral copy, ignore button, refusal disables button, real clicks call API, unbind needs confirmation, XSS escaped', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(1_700_000_000_000);
  const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';

  const candidates = [
    { messageId: 'm-ok', senderName: `张三 ${xss}`, senderIdTail: '9876', chatName: `研发群 ${xss}`, preview: `帮我看下 ${xss}`, createdAt: sched.now() },
    { messageId: 'm-ext', senderName: '李四', senderIdTail: '1122', chatName: '外部协作群', preview: '外部消息', createdAt: sched.now(), refusal: 'external_group' as const },
    { messageId: 'm-unreadable', senderName: '王五', senderIdTail: '3344', chatName: '神秘群', preview: '读不到群', createdAt: sched.now(), refusal: 'chat_unreadable' as const },
  ];
  let currentState: FeishuState = {
    binding: { status: 'waiting_group', ownerKnown: false, connection: 'connected', lastError: `readable note ${xss}`, candidates },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') return jsonRes(currentState);
      if (call.url.includes('m-ext/confirm')) throw new Error('refused candidate must never be confirmed');
      if (call.url === '/api/p/feishu/bots/bot-a/candidates/m-unreadable' && call.method === 'DELETE') {
        currentState = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: candidates.slice(0, 2) } };
        return jsonRes(currentState);
      }
      if (call.url === '/api/p/feishu/bots/bot-a/candidates/m-ok/confirm' && call.method === 'POST') {
        currentState = { binding: { status: 'active', ownerKnown: true, ownerName: '张三', chatName: '研发群', connection: 'connected', candidates: [] } };
        return jsonRes(currentState);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      // SSR check for ownerKnown=false neutral copy & XSS escaping.
      const ssrCtrl = makeController(sched);
      ssrCtrl.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const htmlUnknown = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller: ssrCtrl }));
      assert.ok(htmlUnknown.includes('请主人在群里 @ 机器人一次，然后在下面确认。'));
      assert.ok(htmlUnknown.includes('已开通机器人能力'));
      assert.ok(htmlUnknown.includes('订阅方式是“长连接”'));
      assert.equal(htmlUnknown.includes('新主人'), false, 'must not say 新主人 when ownerKnown=false');
      assert.ok(htmlUnknown.includes('设为主人'));
      assert.ok(htmlUnknown.includes('忽略'));
      assert.equal(htmlUnknown.includes('不是我'), false);
      assert.equal(htmlUnknown.includes('<script>alert(1)</script>'), false);
      assert.ok(htmlUnknown.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
      ssrCtrl.dispose();

      // Interactive react-test-renderer tests.
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched);
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
        });
        try {
          await flushUi();

          // 1. Refused candidate button is disabled in rendered DOM.
          const extBtn = findButtonsByText(tree.root, '设为主人')[1];
          assert.equal(extBtn.props.disabled, true, 'refused candidate confirm button must be disabled');
          await controller.confirmCandidate('m-ext');
          assert.equal(calls.some((c) => c.url.includes('m-ext/confirm')), false);

          // 2. Reject unreadable candidate switches fixture to ownerKnown=true.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '忽略')[2].props.onClick();
          });
          await flushUi();
          assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/candidates/m-unreadable')));
          assert.ok(nodeText(tree.toJSON()).includes('是我'));
          assert.ok(nodeText(tree.toJSON()).includes('忽略'));

          // 3. Waiting_group Unbind opens ConfirmDialog and only sends DELETE after confirmation.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          assert.equal(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/feishu/bots/bot-a'), false, 'must require confirmation');
          assert.ok(nodeText(tree.toJSON()).includes('确认解绑飞书'));
          await renderer.act(async () => {
            findButtonsByText(tree.root, '取消')[0].props.onClick();
          });
          await flushUi();

          // 4. Clicking "是我" really POSTs confirm and transitions to active.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '是我')[0].props.onClick();
          });
          await flushUi();
          assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/candidates/m-ok/confirm')));
          assert.equal(controller.getSnapshot().binding?.status, 'active');

          // 5. Confirm waiting_group unbind path explicitly via fresh mount.
          currentState = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认解绑')[0].props.onClick();
          });
          await flushUi();
          assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/feishu/bots/bot-a'));
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});

test('active, suspended, blocked_other_instance: no duplicate title/status, enable click, rebind/unbind confirm with friendly error', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(1_700_000_000_000);
  let rebindShouldFail = true;
  const activeBase: FeishuBindingView = {
    status: 'active',
    ownerKnown: true,
    ownerName: '杜伟',
    chatName: '测试群',
    connection: 'connected',
    candidates: [],
  };
  let state: FeishuState = { binding: activeBase };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'GET') return jsonRes(state);
      if (call.url === '/api/p/feishu/bots/bot-a/rebind' && call.method === 'POST') {
        if (rebindShouldFail) return jsonRes({ error: 'rebind conflict internal trace' }, 409);
        const body = call.body as { changeOwner: boolean };
        return jsonRes({ binding: { status: 'waiting_group', ownerKnown: !body.changeOwner, connection: 'connected', candidates: [] } });
      }
      if (call.url === '/api/p/feishu/bots/bot-a/enable' && call.method === 'POST') {
        return jsonRes({ binding: { ...activeBase, status: 'active', connection: 'connected', lastError: undefined } });
      }
      if (call.url === '/api/p/feishu/bots/bot-a' && call.method === 'DELETE') return jsonRes({ ok: true });
      return jsonRes({ ok: true });
    },
    async (calls) => {
      // Check all 4 connection labels and no duplicate 连接状态 row.
      for (const [conn, expected] of [
        ['connecting', '连接中'],
        ['connected', '已连接'],
        ['disconnected', '未连接'],
        ['blocked_other_instance', '已在另一处启用'],
      ] as const) {
        state = {
          binding: { ...activeBase, connection: conn, lastError: conn === 'blocked_other_instance' ? '另一处正在运行' : undefined },
        };
        const ctrl = makeController(sched);
        ctrl.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
        await sched.flushMicrotasks();
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller: ctrl }));
        assert.ok(html.includes(expected), `missing ${expected}`);
        assert.equal(html.includes('连接状态'), false, 'must not duplicate connection status label inside dl');
        assert.equal(html.includes('实例'), false, 'must not use word 实例');
        ctrl.dispose();
      }

      // Suspended: title appears once, 换群 is rendered, and clicking 在这里启用 really calls POST /enable.
      state = { binding: { ...activeBase, status: 'suspended', connection: 'disconnected', lastError: '机器人已被移出群聊' } };
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched);
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
        });
        try {
          await flushUi();
          const text = nodeText(tree.toJSON());
          assert.equal(text.split('飞书绑定已停用').length - 1, 1, 'suspended title must appear exactly once');
          assert.ok(text.includes('机器人已被移出群聊'));
          assert.ok(findButtonsByText(tree.root, '换群').length === 1, 'suspended must show 换群 button');

          await renderer.act(async () => {
            findButtonsByText(tree.root, '在这里启用')[0].props.onClick();
          });
          await flushUi();
          assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/p/feishu/bots/bot-a/enable'));
          assert.equal(controller.getSnapshot().binding?.status, 'active');

          // Active: ConfirmDialog failure displays unified friendly message (NOT raw error) and keeps dialog open.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换群')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换群')[0].props.onClick();
          });
          await flushUi();
          const dialogText = nodeText(tree.toJSON());
          assert.ok(dialogText.includes('操作失败，请稍后重试。'));
          assert.equal(dialogText.includes('rebind conflict'), false, 'raw error must not leak in ConfirmDialog');

          rebindShouldFail = false;
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换群')[0].props.onClick();
          });
          await flushUi();
          assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');
          assert.equal(controller.getSnapshot().binding?.ownerKnown, true);

          // Focus returns to trigger button when ConfirmDialog closes.
          state = { binding: activeBase };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          let focused = 0;
          const fakeTrigger = { isConnected: true, focus() { focused += 1; } };
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换主人')[0].props.onClick({ currentTarget: fakeTrigger });
          });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '取消')[0].props.onClick();
          });
          await flushUi();
          assert.equal(focused, 1, 'focus must return to trigger button on ConfirmDialog close');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});

test('EditBotModal switching to Feishu tab activates panel, swaps footer to Close, preserves unsaved draft', async () => {
  i18n.setLocalePreference('zh-Hans');
  const bot = {
    id: 'bot-edit',
    name: 'OrigBot',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-edit') return jsonRes({ ...bot, soul: 'hello', memory: { text: '', used: 0, limit: 4000 } });
      if (call.url === '/api/bots/bot-edit/settings') return jsonRes({ schema: [], defaults: {}, overrides: {} });
      if (call.url === '/api/security') return jsonRes({ policy: { preset: 'standard' } });
      if (call.url === '/api/settings') return jsonRes({ values: {} });
      if (call.url === '/api/plugins') return jsonRes({});
      if (call.url === '/api/skills/bot-edit') return jsonRes({ counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/skills', shared: '/tmp/shared' }, private: [], shared: [] });
      if (call.url === '/api/p/feishu/bots/bot-edit') return jsonRes({ binding: null });
      return jsonRes({ ok: true });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }));
        });
        try {
          await flushUi();
          // Modify name on Basic tab to make form dirty.
          const nameInput = tree.root.find((n: any) => n.type === 'input' && n.props.id === 'edit-bot-name');
          await renderer.act(async () => {
            nameInput.props.onChange({ target: { value: 'DraftBot' } });
          });
          await flushUi();

          // Click Feishu tab button.
          const feishuTab = tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-plugin-feishu');
          await renderer.act(async () => { feishuTab.props.onClick(); });
          await flushUi();

          const updatedTab = tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-plugin-feishu');
          const feishuPanel = tree.root.find((n: any) => n.type === 'div' && n.props.id === 'edit-bot-panel-plugin-feishu');
          assert.equal(updatedTab.props['aria-selected'], true, 'Feishu tab must be active');
          assert.equal(feishuPanel.props.hidden, false, 'Feishu panel must be visible');

          const text = nodeText(tree.toJSON());
          assert.ok(text.includes('其他页签有未保存的修改。'), 'must hint unsaved draft from other tabs');
          assert.ok(findButtonsByText(tree.root, '关闭').length >= 1, 'Feishu tab footer must show Close button');
          assert.equal(tree.root.findAll((n: any) => n.type === 'button' && (nodeText(n).trim() === '保存' || n.props.form === 'edit-bot-form')).length, 0, 'Feishu tab footer must hide Save');
          assert.equal(tree.root.findAll((n: any) => n.type === 'button' && nodeText(n).trim() === '取消').length, 0, 'Feishu tab footer must hide Cancel');

          // Switch back to Basic tab -> draft is preserved.
          const basicTab = tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-basic');
          await renderer.act(async () => { basicTab.props.onClick(); });
          await flushUi();
          assert.equal(tree.root.find((n: any) => n.type === 'input' && n.props.id === 'edit-bot-name').props.value, 'DraftBot');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
        }
      });
    },
  );
});

test('FeishuTab unmount disposes owned controller, aborts in-flight fetch, and removes visibility listener', async () => {
  i18n.setLocalePreference('zh-Hans');
  const lateGet = deferred<Response>();
  let capturedSignal: AbortSignal | null | undefined;
  let visAdded = 0;
  let visRemoved = 0;

  await withMockFetch(
    (call, init) => {
      if (call.url === '/api/p/feishu/bots/bot-u') {
        capturedSignal = init?.signal;
        return lateGet.promise;
      }
      return jsonRes({ ok: true });
    },
    async () => {
      await withMinimalDom(async () => {
        const doc = (globalThis as any).document;
        const origAdd = doc.addEventListener.bind(doc);
        const origRem = doc.removeEventListener.bind(doc);
        doc.addEventListener = (type: string, fn: any) => { if (type === 'visibilitychange') visAdded += 1; return origAdd(type, fn); };
        doc.removeEventListener = (type: string, fn: any) => { if (type === 'visibilitychange') visRemoved += 1; return origRem(type, fn); };
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-u' }));
        });
        await flushUi();
        assert.equal(visAdded, 1, 'visibility listener bound on mount');
        assert.equal(capturedSignal?.aborted, false);
        await renderer.act(async () => { tree.unmount(); });
        assert.equal(capturedSignal?.aborted, true, 'unmount must abort owned controller request');
        assert.equal(visRemoved, 1, 'unmount must remove visibility listener');
        lateGet.resolve(jsonRes({ binding: { status: 'active', ownerKnown: true, ownerName: 'LATE', connection: 'connected', candidates: [] } }));
        await flushUi();
      });
    },
  );
});

test('all supported locales (zh-Hans, zh-Hant, en) have complete Feishu translations without instance wording', async () => {
  const pluginEnKeys = Object.keys(FEISHU_LOCALE_MESSAGES.en);
  assert.ok(pluginEnKeys.length >= 44, `expected Feishu i18n keys, got ${pluginEnKeys.length}`);
  for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
    for (const key of pluginEnKeys) {
      const value = FEISHU_LOCALE_MESSAGES[locale][key];
      assert.ok(typeof value === 'string' && value.trim().length > 0, `missing ${locale}:${key}`);
      assert.equal(/实例|執行個體|\binstance\b/i.test(value), false, `avoid instance wording in ${locale}:${key}: ${value}`);
    }
    const coreUnsaved = i18n.LOCALE_MESSAGES[locale]['dialogs.editBot.unsavedOtherTabs'];
    assert.ok(typeof coreUnsaved === 'string' && coreUnsaved.trim().length > 0, `missing ${locale}:dialogs.editBot.unsavedOtherTabs`);
  }
  const sched = createFakeScheduler();
  await withMockFetch(
    () => jsonRes({ binding: null }),
    async () => {
      const controller = makeController(sched);
      controller.sync({ botId: 'bot-i18n', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      i18n.setLocalePreference('en');
      const enHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-i18n', controller }));
      assert.ok(enHtml.includes('Do not enable the same Feishu app in multiple places'));
      assert.ok(enHtml.includes('Connect Feishu'));

      i18n.setLocalePreference('zh-Hant');
      const hantHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-i18n', controller }));
      assert.ok(hantHtml.includes('同一個飛書應用不要在多處啟用'));
      assert.ok(hantHtml.includes('接入飛書'));

      i18n.setLocalePreference('zh-Hans');
      controller.dispose();
    },
  );
});


test('clicking Connect Feishu moves focus to registering heading', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-f') return jsonRes({ binding: null });
      if (call.url === '/api/p/feishu/bots/bot-f/register') {
        return jsonRes({ sessionId: 'sid-f', url: 'https://open.feishu.cn/f', expiresAt: sched.now() + 60_000 });
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched);
        let headingFocused = 0;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(
            h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-f', controller }),
            {
              createNodeMock: (el: any) => ({
                isConnected: true,
                focus: () => { if (el.type === 'h3') headingFocused += 1; },
              }),
            },
          );
        });
        try {
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '接入飞书')[0].props.onClick();
          });
          await flushUi();
          assert.equal(controller.getSnapshot().phase, 'registering');
          assert.equal(headingFocused, 1, 'focus must move to registering heading after clicking Connect Feishu');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});


test('Item 1: register poll 400/404/expired/error checks state first and never treats load error as unbound', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let startCount = 0;
  let statusQueue: Response[] = [];
  let stateHandler: () => Response = () => jsonRes({ binding: null });

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r1' && call.method === 'GET') return stateHandler();
      if (call.url === '/api/p/feishu/bots/bot-r1/register' && call.method === 'POST') {
        startCount += 1;
        return jsonRes({
          sessionId: `sid-r1-${startCount}`,
          url: `https://open.feishu.cn/r1/${startCount}`,
          expiresAt: sched.now() + 60_000,
        });
      }
      if (call.url.startsWith('/api/p/feishu/bots/bot-r1/register/') && call.method === 'GET') {
        return statusQueue.shift() ?? jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 2000 });
      controller.sync({ botId: 'bot-r1', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 1a. 404 after server restart when binding was already written -> enters binding, NOT expired.
      statusQueue = [jsonRes({ error: 'missing' }, 404)];
      stateHandler = () => jsonRes({
        binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] },
      });
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'binding', '404 with existing binding must enter binding');
      assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');
      assert.equal(controller.getSnapshot().registerOutcome, null);

      // 1b. 400 when binding already exists -> enters binding.
      stateHandler = () => jsonRes({ binding: null });
      await controller.loadState();
      statusQueue = [jsonRes({ error: 'bad' }, 400)];
      stateHandler = () => jsonRes({
        binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '研发群', connection: 'connected', candidates: [] },
      });
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'binding', '400 with existing binding must enter binding');
      assert.equal(controller.getSnapshot().binding?.status, 'active');

      // 1c. server status=expired when binding already exists -> enters binding.
      stateHandler = () => jsonRes({ binding: null });
      await controller.loadState();
      statusQueue = [jsonRes({ status: 'expired' })];
      stateHandler = () => jsonRes({
        binding: { status: 'waiting_group', ownerKnown: false, connection: 'connected', candidates: [] },
      });
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'binding', 'expired with existing binding must enter binding');

      // 1d. server status=error when binding is truly null -> register_failed(error).
      stateHandler = () => jsonRes({ binding: null });
      await controller.loadState();
      statusQueue = [jsonRes({ status: 'error' })];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'error');

      // 1e. 404 followed by network failure on state read -> load_error (NOT register_failed / unbound).
      await controller.loadState();
      statusQueue = [jsonRes({ error: 'gone' }, 404)];
      stateHandler = () => { throw new Error('network down'); };
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'load_error', 'network drop after 404 must not pretend unbound/expired');
      assert.equal(controller.getSnapshot().registerOutcome, null);

      // 1f. server status=expired followed by 502 on state read -> load_error.
      stateHandler = () => jsonRes({ binding: null });
      await controller.loadState();
      statusQueue = [jsonRes({ status: 'expired' })];
      stateHandler = () => jsonRes({ error: 'bad gateway' }, 502);
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'load_error', '502 after expired must not pretend unbound/expired');
      assert.equal(controller.getSnapshot().registerOutcome, null);

      controller.dispose();
    },
  );
});

test('Item 2: polling only clears pollError; action error persists across polls including unbind confirm dialog', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let unbindStatus = 500;
  let stateShouldFail = false;
  const waitingState: FeishuState = {
    binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r2' && call.method === 'GET') {
        if (stateShouldFail) return jsonRes({ error: 'temp' }, 503);
        return jsonRes(waitingState);
      }
      if (call.url === '/api/p/feishu/bots/bot-r2' && call.method === 'DELETE') {
        return jsonRes({ error: 'internal unbind trace' }, unbindStatus);
      }
      if (call.url === '/api/p/feishu/bots/bot-r2/register' && call.method === 'POST') {
        return jsonRes({ sessionId: 'sid-r2', url: 'https://open.feishu.cn/r2', expiresAt: sched.now() + 60_000 });
      }
      if (call.url === '/api/p/feishu/bots/bot-r2/register/sid-r2' && call.method === 'GET') {
        return jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched, { waitingPollMs: 2000, registerPollMs: 2000 });
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-r2', controller }));
        });
        try {
          await flushUi();
          // Open unbind confirm dialog and fail once.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认解绑')[0].props.onClick();
          });
          await flushUi();
          assert.ok(nodeText(tree.toJSON()).includes('操作失败，请稍后重试。'));

          // Poll fails (sets pollError), then recovers -> pollError clears, action error MUST remain!
          stateShouldFail = true;
          await renderer.act(async () => { await sched.advanceBy(2000); });
          assert.equal(controller.getSnapshot().pollError, '自动刷新失败，请稍后重试。');
          stateShouldFail = false;
          await renderer.act(async () => { await sched.advanceBy(2000); });
          assert.equal(controller.getSnapshot().pollError, '', 'pollError should clear on successful poll');
          assert.equal(controller.getSnapshot().error, '操作失败，请稍后重试。', 'action error must survive successful poll');
          assert.ok(nodeText(tree.toJSON()).includes('操作失败，请稍后重试。'), 'unbind dialog must keep showing error');

          // Retrying unbind clears error on success.
          unbindStatus = 200;
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认解绑')[0].props.onClick();
          });
          await flushUi();
          assert.equal(controller.getSnapshot().phase, 'unbound');
          assert.equal(controller.getSnapshot().error, '');

          // Registering pending poll also must not clear error field.
          await renderer.act(async () => { await controller.startRegister(); });
          controller.patch({ error: '操作失败，请稍后重试。', pollError: '自动刷新失败，请稍后重试。' });
          await renderer.act(async () => { await sched.advanceBy(2000); });
          assert.equal(controller.getSnapshot().pollError, '', 'pending poll clears pollError');
          assert.equal(controller.getSnapshot().error, '操作失败，请稍后重试。', 'pending poll must not clear error');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});

test('Item 3: retryPoll on active+connected binding calls loadState(true) and sends GET request', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let failGet = false;
  const activeState: FeishuState = {
    binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r3' && call.method === 'GET') {
        if (failGet) return jsonRes({ error: 'down' }, 500);
        return jsonRes(activeState);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { waitingPollMs: 2000 });
      controller.sync({ botId: 'bot-r3', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().binding?.connection, 'connected');

      // Tab away and back while GET fails -> silent load fails with pollStopped=true.
      failGet = true;
      controller.sync({ botId: 'bot-r3', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-r3', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().pollStopped, true);
      assert.equal(controller.getSnapshot().pollError, '自动刷新失败，请稍后重试。');

      // Retry while still failing -> must actually issue GET and keep error.
      const getsBeforeRetry = calls.filter((c) => c.method === 'GET').length;
      controller.retryPoll();
      await sched.flushMicrotasks();
      assert.equal(calls.filter((c) => c.method === 'GET').length, getsBeforeRetry + 1, 'retryPoll must send GET for active+connected');
      assert.equal(controller.getSnapshot().pollStopped, true);
      assert.equal(controller.getSnapshot().pollError, '自动刷新失败，请稍后重试。');

      // Retry after recovery -> sends GET and clears error.
      failGet = false;
      controller.retryPoll();
      await sched.flushMicrotasks();
      assert.equal(calls.filter((c) => c.method === 'GET').length, getsBeforeRetry + 2);
      assert.equal(controller.getSnapshot().pollStopped, false);
      assert.equal(controller.getSnapshot().pollError, '');
      controller.dispose();
    },
  );
});

test('Item 4: startRegister, applyState, and unbind success abort in-flight tab-switch loadState', async () => {
  const sched = createFakeScheduler(100_000);
  const startDef = deferred<Response>();
  const confirmDef = deferred<Response>();
  const unbindDef = deferred<Response>();
  const lateLoads: Array<{ def: ReturnType<typeof deferred<Response>>; signal?: AbortSignal | null }> = [];
  let getMode: 'initial' | 'defer' = 'initial';

  await withMockFetch(
    (call, init) => {
      if (call.url === '/api/p/feishu/bots/bot-r4' && call.method === 'GET') {
        if (getMode === 'initial') return jsonRes({ binding: null });
        const def = deferred<Response>();
        lateLoads.push({ def, signal: init?.signal });
        return def.promise;
      }
      if (call.url === '/api/p/feishu/bots/bot-r4/register' && call.method === 'POST') return startDef.promise;
      if (call.url === '/api/p/feishu/bots/bot-r4/candidates/m1/confirm' && call.method === 'POST') return confirmDef.promise;
      if (call.url === '/api/p/feishu/bots/bot-r4' && call.method === 'DELETE') return unbindDef.promise;
      return jsonRes({ status: 'pending' });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 2000, waitingPollMs: 2000 });
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 4a. startRegister resolves while tab-switch loadState is in flight.
      getMode = 'defer';
      const startPromise = controller.startRegister();
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: true });
      const loadAfterStart = lateLoads[0];
      assert.ok(loadAfterStart);

      startDef.resolve(jsonRes({ sessionId: 'sid-r4', url: 'https://open.feishu.cn/r4', expiresAt: sched.now() + 60_000 }));
      await startPromise;
      assert.equal(loadAfterStart.signal?.aborted, true, 'startRegister session must abort loadAbort');
      loadAfterStart.def.resolve(jsonRes({ binding: null }));
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'registering', 'late loadState must not wipe QR session');

      // 4b. applyState (confirmCandidate) resolves while tab-switch loadState is in flight.
      getMode = 'initial';
      const waitingState: FeishuState = {
        binding: {
          status: 'waiting_group',
          ownerKnown: true,
          connection: 'connected',
          candidates: [{ messageId: 'm1', senderName: '杜伟', senderIdTail: '1234', chatName: '群', preview: 'hi', createdAt: sched.now() }],
        },
      };
      // Seed waiting_group state directly via mock response.
      controller.patch({ phase: 'binding', binding: waitingState.binding, registerSession: null, remainingMs: 0 });
      getMode = 'defer';
      const confirmPromise = controller.confirmCandidate('m1');
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: true });
      const loadAfterConfirm = lateLoads[1];
      assert.ok(loadAfterConfirm);

      confirmDef.resolve(jsonRes({
        binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] },
      }));
      await confirmPromise;
      assert.equal(loadAfterConfirm.signal?.aborted, true, 'applyState must abort loadAbort');
      loadAfterConfirm.def.resolve(jsonRes(waitingState));
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().binding?.status, 'active', 'late loadState must not revert active binding');

      // 4c. unbind resolves while tab-switch loadState is in flight.
      const unbindPromise = controller.unbind();
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-r4', modalOpen: true, tabActive: true });
      const loadAfterUnbind = lateLoads[2];
      assert.ok(loadAfterUnbind);

      unbindDef.resolve(jsonRes({ ok: true }));
      await unbindPromise;
      assert.equal(loadAfterUnbind.signal?.aborted, true, 'unbind success must abort loadAbort');
      loadAfterUnbind.def.resolve(jsonRes({
        binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] },
      }));
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'unbound', 'late loadState must not restore bound state after unbind');
      assert.equal(controller.getSnapshot().binding, null);
      controller.dispose();
    },
  );
});

test('Item 5: register poll stops with retry on 403 and checks state after expiry grace deadline while pending', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const doc = createFakeVisibilityDoc('visible');
  let startCount = 0;
  let statusQueue: Response[] = [];
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r5' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-r5/register' && call.method === 'POST') {
        startCount += 1;
        return jsonRes({
          sessionId: `sid-r5-${startCount}`,
          url: `https://open.feishu.cn/r5/${startCount}`,
          expiresAt: sched.now() + 10_000,
        });
      }
      if (call.url.startsWith('/api/p/feishu/bots/bot-r5/register/') && call.method === 'GET') {
        return statusQueue.shift() ?? jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, {
        doc,
        registerPollMs: 2000,
        tickMs: 1000,
        registerExpiryGraceMs: 20_000,
      });
      controller.sync({ botId: 'bot-r5', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 5a. 403 stops polling, keeps Retry button, does not auto-resume on visibility return.
      statusQueue = [jsonRes({ error: 'forbidden' }, 403), jsonRes({ status: 'success' })];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().pollStopped, true);
      assert.equal(sched.pendingCount(), 0, '403 must stop polling and countdown');
      const html403 = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-r5', controller }));
      assert.ok(html403.includes('重试'), '403 must expose Retry button');

      const regCallsAt403 = calls.filter((c) => c.url.includes('/register/sid-r5-1')).length;
      doc.setState('hidden');
      doc.setState('visible');
      await sched.advanceBy(0);
      assert.equal(calls.filter((c) => c.url.includes('/register/sid-r5-1')).length, regCallsAt403, 'must not auto-poll after 403 stop');

      stateBody = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } };
      controller.retryPoll();
      await sched.advanceBy(0);
      assert.equal(controller.getSnapshot().phase, 'binding', 'retryPoll after 403 recovers');

      // 5b. Stuck pending past expiresAt + grace -> stops and reads state (binding found).
      stateBody = { binding: null };
      await controller.loadState();
      statusQueue = [];
      await controller.startRegister();
      await sched.advanceBy(10_000);
      assert.equal(controller.getSnapshot().phase, 'registering', 'still registering at expiresAt while pending');
      assert.equal(controller.getSnapshot().remainingMs, 0);

      stateBody = { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] } };
      await sched.advanceBy(22_000);
      assert.equal(controller.getSnapshot().phase, 'binding', 'grace deadline must check state and enter binding if bound');
      assert.equal(sched.pendingCount(), 0);

      // 5c. Stuck pending past grace when binding is null -> register_failed(expired).
      stateBody = { binding: null };
      await controller.loadState();
      statusQueue = [];
      await controller.startRegister();
      await sched.advanceBy(32_000);
      assert.equal(controller.getSnapshot().phase, 'register_failed', 'grace deadline with no binding expires');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0);
      controller.dispose();
    },
  );
});

test('Item 6 & isDirty: clean load is not dirty; detail failure before delayed settings keeps error without false dirty hint', async () => {
  i18n.setLocalePreference('zh-Hans');
  const bot = {
    id: 'bot-dirty',
    name: 'CleanBot',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };
  let failDetail = false;
  let settingsDef: ReturnType<typeof deferred<Response>> | null = null;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-dirty') {
        if (failDetail) return jsonRes({ error: 'detail read boom' }, 500);
        return jsonRes({ ...bot, soul: 'hello', memory: { text: '', used: 0, limit: 4000 } });
      }
      if (call.url === '/api/bots/bot-dirty/settings') {
        if (settingsDef) return settingsDef.promise;
        return jsonRes({ schema: [], defaults: {}, overrides: {} });
      }
      if (call.url === '/api/security') return jsonRes({ policy: { preset: 'standard' } });
      if (call.url === '/api/settings') return jsonRes({ values: {} });
      if (call.url === '/api/plugins') return jsonRes({});
      if (call.url === '/api/skills/bot-dirty') return jsonRes({ counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/skills', shared: '/tmp/shared' }, private: [], shared: [] });
      if (call.url === '/api/p/feishu/bots/bot-dirty') return jsonRes({ binding: null });
      return jsonRes({ ok: true });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

        // 6a. Normal load with no edits -> isDirty MUST be false (catches always-true isDirty).
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }));
        });
        try {
          await flushUi();
          await renderer.act(async () => {
            tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-plugin-feishu').props.onClick();
          });
          await flushUi();
          assert.equal(nodeText(tree.toJSON()).includes('其他页签有未保存的修改。'), false, 'untouched form must not report dirty');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
        }

        // 6b. Detail rejects first, settings resolves later with non-default overrides -> error shown, NOT dirty!
        failDetail = true;
        settingsDef = deferred<Response>();
        await renderer.act(async () => {
          tree = renderer.create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }));
        });
        try {
          await flushUi();
          settingsDef.resolve(jsonRes({
            schema: [],
            defaults: {},
            overrides: { 'runtime.concurrency': 4, 'ui.showThinking': false, 'ui.showTools': true },
          }));
          await flushUi();
          assert.ok(nodeText(tree.toJSON()).includes('detail read boom'), 'detail error must be preserved');

          await renderer.act(async () => {
            tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-plugin-feishu').props.onClick();
          });
          await flushUi();
          assert.equal(nodeText(tree.toJSON()).includes('其他页签有未保存的修改。'), false, 'delayed settings after detail error must not trigger false isDirty');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
        }
      });
    },
  );
});

test('issue #1023: detail failure with healthy settings omits soul from PATCH and disables soul input', async () => {
  i18n.setLocalePreference('zh-Hans');
  const bot = {
    id: 'bot-soul-fail',
    name: 'OldName',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-soul-fail' && call.method === 'GET') {
        return jsonRes({ error: 'detail read boom' }, 500);
      }
      if (call.url === '/api/bots/bot-soul-fail' && call.method === 'PATCH') {
        return jsonRes({ ...bot, ...(call.body as Record<string, unknown>) });
      }
      if (call.url === '/api/bots/bot-soul-fail/settings') {
        return jsonRes({ schema: [], defaults: {}, overrides: {} });
      }
      if (call.url === '/api/security') return jsonRes({ policy: { preset: 'standard' } });
      if (call.url === '/api/settings') return jsonRes({ values: {} });
      if (call.url === '/api/plugins') return jsonRes({});
      if (call.url === '/api/skills/bot-soul-fail') {
        return jsonRes({ counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/skills', shared: '/tmp/shared' }, private: [], shared: [] });
      }
      if (call.url === '/api/p/feishu/bots/bot-soul-fail') return jsonRes({ binding: null });
      return jsonRes({ ok: true });
    },
    async (calls) => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }));
        });
        try {
          await flushUi();
          assert.ok(nodeText(tree.toJSON()).includes('detail read boom'), 'detail error must remain visible');

          await renderer.act(async () => {
            tree.root.find((n: any) => n.type === 'input' && n.props.id === 'edit-bot-name').props.onChange({
              target: { value: 'NewName' },
            });
          });
          await renderer.act(async () => {
            await tree.root.find((n: any) => n.type === 'form' && n.props.id === 'edit-bot-form').props.onSubmit({
              preventDefault() {},
            });
          });
          await flushUi();

          const patchCall = calls.find((c) => c.url === '/api/bots/bot-soul-fail' && c.method === 'PATCH');
          assert.ok(patchCall, 'expected PATCH /api/bots/bot-soul-fail');
          const body = patchCall.body as Record<string, unknown>;
          assert.equal(body.name, 'NewName');
          assert.equal(Object.hasOwn(body, 'soul'), false, 'PATCH must omit soul when detail failed to load');

          const soulInput = tree.root.find((n: any) => n.type === 'textarea' && n.props.id === 'edit-bot-soul');
          assert.equal(soulInput.props.disabled, true, 'soul textarea must be disabled when detail failed to load');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
        }
      });
    },
  );
});

test('issue #1023: detail loaded lets user clear soul and sends empty string in PATCH; switching bot resets loaded state', async () => {
  i18n.setLocalePreference('zh-Hans');
  const botA = {
    id: 'bot-soul-ok',
    name: 'SoulBot',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };
  const botB = {
    ...botA,
    id: 'bot-soul-switch-fail',
    name: 'OtherBot',
  };
  let failA = false;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-soul-ok' && call.method === 'GET') {
        if (failA) return jsonRes({ error: 'reopen detail failed' }, 500);
        return jsonRes({ ...botA, soul: 'existing persona', memory: { text: '', used: 0, limit: 4000 } });
      }
      if (call.url === '/api/bots/bot-soul-ok' && call.method === 'PATCH') {
        return jsonRes({ ...botA, ...(call.body as Record<string, unknown>) });
      }
      if (call.url === '/api/bots/bot-soul-switch-fail' && call.method === 'GET') {
        return jsonRes({ error: 'switch detail failed' }, 500);
      }
      if (call.url === '/api/bots/bot-soul-switch-fail' && call.method === 'PATCH') {
        return jsonRes({ ...botB, ...(call.body as Record<string, unknown>) });
      }
      if (call.url.endsWith('/settings')) {
        return jsonRes({ schema: [], defaults: {}, overrides: {} });
      }
      if (call.url === '/api/security') return jsonRes({ policy: { preset: 'standard' } });
      if (call.url === '/api/settings') return jsonRes({ values: {} });
      if (call.url === '/api/plugins') return jsonRes({});
      if (call.url.startsWith('/api/skills/')) {
        return jsonRes({ counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/skills', shared: '/tmp/shared' }, private: [], shared: [] });
      }
      if (call.url.endsWith('/feishu')) return jsonRes({ binding: null });
      return jsonRes({ ok: true });
    },
    async (calls) => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: botA, onSaved: async () => {} }));
        });
        try {
          await flushUi();
          const soulInputA = tree.root.find((n: any) => n.type === 'textarea' && n.props.id === 'edit-bot-soul');
          assert.equal(Boolean(soulInputA.props.disabled), false, 'soul textarea must be enabled when detail loaded');
          assert.equal(soulInputA.props.value, 'existing persona');

          await renderer.act(async () => {
            soulInputA.props.onChange({ target: { value: '' } });
          });
          await renderer.act(async () => {
            await tree.root.find((n: any) => n.type === 'form' && n.props.id === 'edit-bot-form').props.onSubmit({
              preventDefault() {},
            });
          });
          await flushUi();

          const patchA = calls.find((c) => c.url === '/api/bots/bot-soul-ok' && c.method === 'PATCH');
          assert.ok(patchA, 'expected PATCH /api/bots/bot-soul-ok');
          const bodyA = patchA.body as Record<string, unknown>;
          assert.equal(Object.hasOwn(bodyA, 'soul'), true, 'PATCH must include soul when detail loaded');
          assert.equal(bodyA.soul, '', 'clearing soul after detail load must send empty string');

          // Reopen same bot with failing detail: loaded state must reset.
          failA = true;
          await renderer.act(async () => {
            tree.update(h(EditBotModal, { open: false, onOpenChange: () => {}, bot: botA, onSaved: async () => {} }));
          });
          await renderer.act(async () => {
            tree.update(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: botA, onSaved: async () => {} }));
          });
          await flushUi();
          const soulInputReopen = tree.root.find((n: any) => n.type === 'textarea' && n.props.id === 'edit-bot-soul');
          assert.equal(soulInputReopen.props.disabled, true, 'soul textarea must disable on reopen when detail fails');

          // Load botA successfully again, then switch to botB whose detail fails.
          failA = false;
          await renderer.act(async () => {
            tree.update(h(EditBotModal, { open: false, onOpenChange: () => {}, bot: botA, onSaved: async () => {} }));
          });
          await renderer.act(async () => {
            tree.update(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: botA, onSaved: async () => {} }));
          });
          await flushUi();
          assert.equal(
            Boolean(tree.root.find((n: any) => n.type === 'textarea' && n.props.id === 'edit-bot-soul').props.disabled),
            false,
          );
          await renderer.act(async () => {
            tree.update(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: botB, onSaved: async () => {} }));
          });
          await flushUi();
          const soulInputB = tree.root.find((n: any) => n.type === 'textarea' && n.props.id === 'edit-bot-soul');
          assert.equal(soulInputB.props.disabled, true, 'soul textarea must disable after switching to bot whose detail fails');
          await renderer.act(async () => {
            tree.root.find((n: any) => n.type === 'input' && n.props.id === 'edit-bot-name').props.onChange({
              target: { value: 'OtherRenamed' },
            });
          });
          await renderer.act(async () => {
            await tree.root.find((n: any) => n.type === 'form' && n.props.id === 'edit-bot-form').props.onSubmit({
              preventDefault() {},
            });
          });
          await flushUi();
          const patchB = calls.find((c) => c.url === '/api/bots/bot-soul-switch-fail' && c.method === 'PATCH');
          assert.ok(patchB, 'expected PATCH /api/bots/bot-soul-switch-fail');
          const bodyB = patchB.body as Record<string, unknown>;
          assert.equal(bodyB.name, 'OtherRenamed');
          assert.equal(Object.hasOwn(bodyB, 'soul'), false, 'PATCH must omit soul after switching to bot whose detail failed');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
        }
      });
    },
  );
});

test('Item 7: countdown reaching zero displays Confirming copy instead of 00:00 across locales', async () => {
  const sched = createFakeScheduler(100_000);
  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r7') return jsonRes({ binding: null });
      if (call.url === '/api/p/feishu/bots/bot-r7/register') {
        return jsonRes({ sessionId: 'sid-r7', url: 'https://open.feishu.cn/r7', expiresAt: sched.now() + 2000 });
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 5000, tickMs: 1000 });
      controller.sync({ botId: 'bot-r7', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().remainingMs, 0);

      for (const [locale, expected] of [
        ['zh-Hans', '正在确认…'],
        ['zh-Hant', '正在確認…'],
        ['en', 'Confirming…'],
      ] as const) {
        i18n.setLocalePreference(locale);
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-r7', controller }));
        assert.ok(html.includes(expected), `missing ${expected} for ${locale}`);
        assert.equal(html.includes('00:00'), false, `must not stick on 00:00 for ${locale}`);
      }

      i18n.setLocalePreference('zh-Hans');
      controller.dispose();
    },
  );
});

test('Item 9 & confirm assertions: suspended highlights Change group; rebind owner copy/payload; active unbind requires confirm', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(1_700_000_000_000);
  const activeBase: FeishuBindingView = {
    status: 'active',
    ownerKnown: true,
    ownerName: '杜伟',
    chatName: '测试群',
    connection: 'connected',
    candidates: [],
  };
  let state: FeishuState = {
    binding: { ...activeBase, status: 'suspended', connection: 'disconnected', lastError: '机器人已被移出群聊' },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-r9' && call.method === 'GET') return jsonRes(state);
      if (call.url === '/api/p/feishu/bots/bot-r9/rebind' && call.method === 'POST') {
        const body = call.body as { changeOwner: boolean };
        return jsonRes({ binding: { status: 'waiting_group', ownerKnown: !body.changeOwner, connection: 'connected', candidates: [] } });
      }
      if (call.url === '/api/p/feishu/bots/bot-r9' && call.method === 'DELETE') return jsonRes({ ok: true });
      return jsonRes({ ok: true });
    },
    async (calls) => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched);
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-r9', controller }));
        });
        try {
          await flushUi();

          // Suspended (removed from group): Change group is primary, Enable here is demoted.
          const isPrimaryBtn = (btn: any) => String(btn.props.className ?? '').includes('var(--accent-brand-fill');
          const rebindButtons = findButtonsByText(tree.root, '换群');
          const enableButtons = findButtonsByText(tree.root, '在这里启用');
          assert.equal(rebindButtons.length, 1, 'Change group button must appear exactly once');
          assert.equal(isPrimaryBtn(rebindButtons[0]), true, 'suspended Change group must be primary');
          assert.equal(enableButtons.length, 1);
          assert.equal(isPrimaryBtn(enableButtons[0]), false, 'suspended Enable here must not be primary');

          // blocked_other_instance keeps Enable here as primary and Change group as outline.
          state = { binding: { ...activeBase, status: 'active', connection: 'blocked_other_instance', lastError: '已在另一处运行' } };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          assert.equal(isPrimaryBtn(findButtonsByText(tree.root, '在这里启用')[0]), true, 'blocked Enable here must be primary');
          assert.equal(isPrimaryBtn(findButtonsByText(tree.root, '换群')[0]), false, 'blocked Change group must not be primary');

          // Rebind group sends changeOwner: false.
          state = { binding: activeBase };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换群')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换群')[0].props.onClick();
          });
          await flushUi();
          const rebindCalls = () => calls.filter((c) => c.method === 'POST' && c.url === '/api/p/feishu/bots/bot-r9/rebind');
          assert.deepEqual(rebindCalls()[0]?.body, { changeOwner: false }, 'rebind group must send changeOwner: false');

          // Rebind owner mentions 开启新话题 and sends changeOwner: true.
          state = { binding: activeBase };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换主人')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          assert.ok(nodeText(tree.toJSON()).includes('开启新话题'), 'rebind owner dialog must mention 开启新话题');
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换主人')[0].props.onClick();
          });
          await flushUi();
          assert.deepEqual(rebindCalls()[1]?.body, { changeOwner: true }, 'rebind owner must send changeOwner: true');

          // Active unbind requires confirmation before DELETE.
          state = { binding: activeBase };
          await renderer.act(async () => { await controller.loadState(); });
          await flushUi();
          const deletes = () => calls.filter((c) => c.method === 'DELETE' && c.url === '/api/p/feishu/bots/bot-r9');
          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          assert.equal(deletes().length, 0, 'clicking Unbind must not DELETE before confirmation');
          assert.ok(nodeText(tree.toJSON()).includes('确认解绑飞书'));
          await renderer.act(async () => {
            findButtonsByText(tree.root, '取消')[0].props.onClick();
          });
          await flushUi();
          assert.equal(deletes().length, 0, 'cancelling Unbind must not DELETE');

          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick({ currentTarget: { isConnected: true, focus() {} } });
          });
          await flushUi();
          assert.equal(deletes().length, 0);
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认解绑')[0].props.onClick();
          });
          await flushUi();
          assert.equal(deletes().length, 1, 'confirming Unbind must send DELETE');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});


test('loadState restores registerSession when binding is null (https guard, clock skew) and ignores it when binding exists', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let stateBody: FeishuState = {
    binding: null,
    registerSession: {
      sessionId: 'sid-restore',
      url: 'https://open.feishu.cn/restore',
      expiresAt: sched.now() + 60_000,
    },
  };
  let regStatus: { status: 'pending' | 'success' } = { status: 'pending' };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-rs' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/p/feishu/bots/bot-rs/register/sid-restore' && call.method === 'GET') {
        return jsonRes(regStatus);
      }
      if (call.url.includes('/register/') && call.method === 'GET') {
        return jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { registerPollMs: 2000, waitingPollMs: 2500, tickMs: 1000 });
      controller.sync({ botId: 'bot-rs', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 1a. Restores QR, safe https link, countdown, and polling identically to startRegister.
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-restore');
      assert.equal(controller.getSnapshot().remainingMs, 60_000);
      const restoredHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-rs', controller }));
      assert.ok(restoredHtml.includes('请用飞书扫码授权'));
      assert.ok(restoredHtml.includes('href="https://open.feishu.cn/restore"'));
      assert.ok(restoredHtml.includes('01:00'));

      await sched.advanceBy(1000);
      assert.equal(controller.getSnapshot().remainingMs, 59_000);
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-restore')).length, 0);

      await sched.advanceBy(1000);
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-restore')).length, 1);

      regStatus = { status: 'success' };
      stateBody = {
        binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] },
        registerSession: { sessionId: 'sid-ignored', url: 'https://open.feishu.cn/ignored', expiresAt: sched.now() + 60_000 },
      };
      await sched.advanceBy(2000);
      // 1c. When binding is present, registerSession is ignored.
      assert.equal(controller.getSnapshot().phase, 'binding');
      assert.equal(controller.getSnapshot().registerSession, null);
      assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-ignored')).length, 0);
      const boundHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-rs', controller }));
      assert.ok(boundHtml.includes('等待绑定群'));
      assert.equal(boundHtml.includes('请用飞书扫码授权'), false);

      // 1b. Restored unsafe URLs reuse existing https guard.
      for (const badUrl of ['http://open.feishu.cn/r', 'javascript:alert(1)', 'https://user:pass@open.feishu.cn/r']) {
        stateBody = {
          binding: null,
          registerSession: { sessionId: `sid-bad-${badUrl.length}`, url: badUrl, expiresAt: sched.now() + 60_000 },
        };
        await controller.loadState();
        assert.equal(controller.getSnapshot().phase, 'registering');
        const badHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-rs', controller }));
        assert.equal(badHtml.includes('target="_blank"'), false, `unsafe restored URL rendered link: ${badUrl}`);
        assert.ok(badHtml.includes('授权链接格式无效'), `missing invalid URL notice for ${badUrl}`);
      }

      // 1d. Clock skew (expiresAt already in past) shows confirming copy and still polls.
      regStatus = { status: 'pending' };
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-restore', url: 'https://open.feishu.cn/restore', expiresAt: sched.now() - 30_000 },
      };
      await controller.loadState();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().remainingMs, 0);
      const skewHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-rs', controller }));
      assert.ok(skewHtml.includes('正在确认…'));
      assert.equal(skewHtml.includes('00:00'), false);
      const pollsBeforeSkew = calls.filter((c) => c.url.endsWith('/register/sid-restore')).length;
      await sched.advanceBy(2000);
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-restore')).length, pollsBeforeSkew + 1);

      controller.dispose();
    },
  );
});

test('no duplicate polling across tab switch, visibility change, and modal close/reopen', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const doc = createFakeVisibilityDoc('visible');
  const pendingGets: Array<{ def: ReturnType<typeof deferred<Response>>; signal?: AbortSignal | null }> = [];
  const pendingRegPolls: Array<{ def: ReturnType<typeof deferred<Response>>; signal?: AbortSignal | null }> = [];
  let deferGet = false;
  let deferPoll = false;
  let regStatusBody: { status: 'pending' | 'error' } = { status: 'pending' };
  const activeSession = () => ({
    sessionId: 'sid-dup',
    url: 'https://open.feishu.cn/dup',
    expiresAt: sched.now() + 120_000,
  });

  await withMockFetch(
    (call, init) => {
      if (call.url === '/api/p/feishu/bots/bot-dup' && call.method === 'GET') {
        if (deferGet) {
          const def = deferred<Response>();
          pendingGets.push({ def, signal: init?.signal });
          return def.promise;
        }
        return jsonRes({ binding: null, registerSession: activeSession() } satisfies FeishuState);
      }
      if (call.url === '/api/p/feishu/bots/bot-dup/register/sid-dup' && call.method === 'GET') {
        if (deferPoll) {
          const def = deferred<Response>();
          pendingRegPolls.push({ def, signal: init?.signal });
          return def.promise;
        }
        return jsonRes(regStatusBody);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const regPolls = () => calls.filter((c) => c.url.endsWith('/register/sid-dup')).length;
      const controller = makeController(sched, { doc, registerPollMs: 2000, tickMs: 1000 });
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(doc.listenerCount(), 1);

      // 2a. Repeated tab switches leave exactly one poll stream.
      const beforeTab = regPolls();
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: false });
      assert.equal(sched.pendingCount(), 0);
      assert.equal(doc.listenerCount(), 0);
      await sched.advanceBy(10_000);
      assert.equal(regPolls(), beforeTab);

      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: true });
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: true });
      assert.equal(doc.listenerCount(), 1);
      await sched.advanceBy(0);
      assert.equal(regPolls(), beforeTab + 1, 'tab return fires exactly one immediate poll');
      await sched.advanceBy(2000);
      assert.equal(regPolls(), beforeTab + 2, 'only one poll fires per interval after tab return');

      // 2a (reconcile in flight): switching tab away/back during reconcileRegisterFailure must not resume polling.
      deferGet = true;
      regStatusBody = { status: 'error' };
      const beforeReconcile = regPolls();
      await sched.advanceBy(2000);
      assert.equal(regPolls(), beforeReconcile + 1);
      const reconcileGet = pendingGets.shift()!;
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: true });
      await sched.advanceBy(4000);
      assert.equal(regPolls(), beforeReconcile + 1, 'must not resume register polling while reconcile GET is in flight');
      reconcileGet.def.resolve(jsonRes({ binding: null }));
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      deferGet = false;
      regStatusBody = { status: 'pending' };

      // 2b. Visibility hidden -> visible and spurious duplicate visible while polling.
      await controller.loadState();
      assert.equal(controller.getSnapshot().phase, 'registering');
      const beforeDupVisible = regPolls();
      deferPoll = true;
      await sched.advanceBy(2000);
      assert.equal(regPolls(), beforeDupVisible + 1);
      const inFlightPoll = pendingRegPolls.shift()!;
      doc.setState('visible');
      await sched.advanceBy(0);
      assert.equal(regPolls(), beforeDupVisible + 1, 'spurious visible event must not start duplicate in-flight poll');

      doc.setState('hidden');
      assert.equal(inFlightPoll.signal?.aborted, true);
      assert.equal(sched.pendingCount(), 0);
      await sched.advanceBy(10_000);
      assert.equal(regPolls(), beforeDupVisible + 1);
      deferPoll = false;
      doc.setState('visible');
      await sched.advanceBy(0);
      assert.equal(regPolls(), beforeDupVisible + 2, 'foreground return fires one poll');
      await sched.advanceBy(2000);
      assert.equal(regPolls(), beforeDupVisible + 3, 'exactly one poll per interval after foreground return');

      // 2c. Close and reopen modal with late pre-close GET and poll leaves exactly one poll.
      deferPoll = true;
      const beforeClosePoll = regPolls();
      await sched.advanceBy(2000);
      assert.equal(regPolls(), beforeClosePoll + 1);
      const oldPoll = pendingRegPolls.shift()!;
      deferGet = true;
      const oldLoadPromise = controller.loadState();
      const oldGet = pendingGets.shift()!;

      controller.sync({ botId: 'bot-dup', modalOpen: false, tabActive: false });
      assert.equal(sched.pendingCount(), 0);
      assert.equal(doc.listenerCount(), 0);
      assert.equal(oldPoll.signal?.aborted, true);
      assert.equal(oldGet.signal?.aborted, true);

      deferGet = false;
      deferPoll = false;
      controller.sync({ botId: 'bot-dup', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(doc.listenerCount(), 1);
      assert.equal(controller.getSnapshot().phase, 'registering');

      // Late pre-close responses must be discarded.
      oldPoll.def.resolve(jsonRes({ status: 'denied' }));
      oldGet.def.resolve(jsonRes({ binding: null }));
      await oldLoadPromise;
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'registering');

      const afterReopen = regPolls();
      await sched.advanceBy(2000);
      assert.equal(regPolls(), afterReopen + 1, 'reopening modal must leave exactly one poll per interval');
      await sched.advanceBy(2000);
      assert.equal(regPolls(), afterReopen + 2, 'second interval after reopen must still fire only one poll');

      controller.dispose();
      assert.equal(doc.listenerCount(), 0);
    },
  );
});

test('cancelRegister ignores late old state, blocks polling while cancelling, and surfaces 500 failure', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const doc = createFakeVisibilityDoc('visible');
  let deferGet = false;
  let deferDelete = false;
  const deferredGets: Array<{ def: ReturnType<typeof deferred<Response>>; signal?: AbortSignal | null }> = [];
  const deferredDeletes: Array<ReturnType<typeof deferred<Response>>> = [];
  let deleteStatus = 200;
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call, init) => {
      if (call.url === '/api/p/feishu/bots/bot-can' && call.method === 'GET') {
        if (deferGet) {
          const def = deferred<Response>();
          deferredGets.push({ def, signal: init?.signal });
          return def.promise;
        }
        return jsonRes(stateBody);
      }
      if (call.url === '/api/p/feishu/bots/bot-can/register' && call.method === 'POST') {
        return jsonRes({ sessionId: 'sid-c1', url: 'https://open.feishu.cn/c1', expiresAt: sched.now() + 60_000 });
      }
      if (call.method === 'DELETE' && call.url === '/api/p/feishu/bots/bot-can/register/sid-c1') {
        if (deferDelete) {
          const def = deferred<Response>();
          deferredDeletes.push(def);
          return def.promise;
        }
        return jsonRes(deleteStatus === 200 ? { ok: true } : { error: 'boom' }, deleteStatus);
      }
      return jsonRes({ status: 'pending' });
    },
    async (calls) => {
      const regPolls = () => calls.filter((c) => c.method === 'GET' && c.url.includes('/register/')).length;
      const controller = makeController(sched, { doc, registerPollMs: 2000, tickMs: 1000 });
      controller.sync({ botId: 'bot-can', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 3a. Pre-cancel in-flight GET is aborted, tab/visibility during DELETE cannot poll, stale GET with sid-c1 cannot restore QR.
      await controller.startRegister();
      const staleSession = { sessionId: 'sid-c1', url: 'https://open.feishu.cn/c1', expiresAt: sched.now() + 60_000 };
      stateBody = { binding: null, registerSession: staleSession };
      deferGet = true;
      const preCancelLoad = controller.loadState();
      const preCancelGet = deferredGets.shift()!;

      deferGet = false;
      deferDelete = true;
      const cancelPromise = controller.cancelRegister();
      assert.equal(preCancelGet.signal?.aborted, true, 'cancelRegister must abort in-flight GET');

      const pollsAtCancel = regPolls();
      controller.sync({ botId: 'bot-can', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-can', modalOpen: true, tabActive: true });
      doc.setState('hidden');
      doc.setState('visible');
      await sched.advanceBy(4000);
      assert.equal(regPolls(), pollsAtCancel, 'must not resume polling while DELETE is in flight');

      deferredDeletes.shift()!.resolve(jsonRes({ ok: true }));
      await cancelPromise;
      preCancelGet.def.resolve(jsonRes({ binding: null, registerSession: staleSession }));
      await preCancelLoad;
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'unbound', 'stale sid-c1 after cancel must not restore QR');
      assert.equal(controller.getSnapshot().registerSession, null);
      assert.equal(sched.pendingCount(), 0);
      assert.equal(regPolls(), pollsAtCancel);

      // Tab switch back with server still returning stale sid-c1 keeps unbound.
      controller.sync({ botId: 'bot-can', modalOpen: true, tabActive: false });
      controller.sync({ botId: 'bot-can', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'unbound');
      assert.equal(sched.pendingCount(), 0);

      // 3b. DELETE 404/409 with stale sid-c1 stays unbound with no error.
      deferDelete = false;
      for (const status of [404, 409]) {
        deleteStatus = status;
        stateBody = { binding: null };
        await controller.startRegister();
        stateBody = { binding: null, registerSession: staleSession };
        await controller.cancelRegister();
        assert.equal(controller.getSnapshot().phase, 'unbound', `DELETE ${status} with stale sid-c1 must stay unbound`);
        assert.equal(controller.getSnapshot().error, '', `DELETE ${status} must not surface error`);
      }

      // 3c. A different registerSession (sid-c2) after cancel is still restored.
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-c2', url: 'https://open.feishu.cn/c2', expiresAt: sched.now() + 60_000 },
      };
      await controller.loadState();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-c2');

      // 3d. DELETE 500 when server still has sid-c1 restores QR and displays actionFailed error.
      stateBody = { binding: null };
      await controller.loadState();
      await controller.startRegister();
      deleteStatus = 500;
      stateBody = { binding: null, registerSession: staleSession };
      await controller.cancelRegister();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-c1');
      assert.equal(controller.getSnapshot().error, '操作失败，请稍后重试。');

      controller.dispose();
    },
  );
});

test('startRegister 409 reloads binding page or shows load_error + Retry without scan failed copy', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let startStatus = 409;
  let stateStatus = 200;
  const activeState: FeishuState = {
    binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '研发群', connection: 'connected', candidates: [] },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-409' && call.method === 'GET') {
        return stateStatus === 200 ? jsonRes(activeState) : jsonRes({ error: 'down' }, stateStatus);
      }
      if (call.url === '/api/p/feishu/bots/bot-409/register' && call.method === 'POST') {
        return jsonRes({ error: 'already bound' }, startStatus);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched);
      const getCalls = () => calls.filter((c) => c.method === 'GET' && c.url === '/api/p/feishu/bots/bot-409').length;

      // 4a. 409 followed by GET success enters binding page (not register_failed).
      controller.sync({ botId: 'bot-409', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      controller.patch({ phase: 'unbound', binding: null });
      const getsBefore409 = getCalls();
      await controller.startRegister();
      assert.equal(getCalls(), getsBefore409 + 1);
      assert.equal(controller.getSnapshot().phase, 'binding');
      assert.equal(controller.getSnapshot().binding?.chatName, '研发群');
      assert.equal(controller.getSnapshot().registerOutcome, null);
      const boundHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-409', controller }));
      assert.ok(boundHtml.includes('已绑定飞书'));
      assert.equal(boundHtml.includes('授权出错'), false);
      assert.equal(boundHtml.includes('重新扫码'), false);

      // 4b. 409 followed by GET failure shows load_error + Retry, never scan failed copy.
      controller.patch({ phase: 'unbound', binding: null });
      stateStatus = 500;
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'load_error');
      assert.equal(controller.getSnapshot().registerOutcome, null);
      const errHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-409', controller }));
      assert.ok(errHtml.includes('读取飞书状态失败，请稍后重试。'));
      assert.ok(errHtml.includes('重试'));
      assert.equal(errHtml.includes('授权出错'), false);
      assert.equal(errHtml.includes('重新扫码'), false);

      // Clicking retry (loadState) recovers into binding page.
      stateStatus = 200;
      await controller.loadState();
      assert.equal(controller.getSnapshot().phase, 'binding');

      // 4c. Non-409 error still enters register_failed.
      controller.patch({ phase: 'unbound', binding: null });
      startStatus = 500;
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'error');

      controller.dispose();
    },
  );
});

test('FeishuTab clicking Connect Feishu hitting 409 clears pending focus target and never steals focus on later restore', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-f409' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-f409/register' && call.method === 'POST') {
        return jsonRes({ error: 'already bound' }, 409);
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched);
        let headingFocused = 0;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(
            h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-f409', controller }),
            {
              createNodeMock: (el: any) => ({
                isConnected: true,
                focus: () => { if (el.type === 'h3') headingFocused += 1; },
              }),
            },
          );
        });
        try {
          await flushUi();
          stateBody = {
            binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] },
          };
          await renderer.act(async () => {
            findButtonsByText(tree.root, '接入飞书')[0].props.onClick();
          });
          await flushUi();
          assert.equal(controller.getSnapshot().phase, 'binding');
          assert.equal(headingFocused, 0);

          // Later closing & reopening onto a restored registerSession must not steal focus.
          stateBody = {
            binding: null,
            registerSession: { sessionId: 'sid-later', url: 'https://open.feishu.cn/later', expiresAt: sched.now() + 60_000 },
          };
          await renderer.act(async () => {
            tree.update(h(FeishuTab, { active: false, modalOpen: false, botId: 'bot-f409', controller }));
          });
          await flushUi();
          await renderer.act(async () => {
            tree.update(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-f409', controller }));
          });
          await flushUi();
          assert.equal(controller.getSnapshot().phase, 'registering');
          assert.equal(headingFocused, 0, '409 must clear pending register focus target');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});

test('empty registerSession.url reuses retained credentials (POST and GET): shows Connecting across locales, no QR/link/countdown/invalidUrl, keeps polling', async () => {
  const sched = createFakeScheduler(100_000);
  let startCount = 0;
  let regStatus: { status: 'pending' | 'success' } = { status: 'pending' };
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-reuse' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-reuse/register' && call.method === 'POST') {
        startCount += 1;
        return jsonRes({ sessionId: `sid-reuse-${startCount}`, url: '', expiresAt: sched.now() + 60_000 });
      }
      if (call.url.startsWith('/api/p/feishu/bots/bot-reuse/register/') && call.method === 'GET') {
        return jsonRes(regStatus);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = makeController(sched, { registerPollMs: 2000, tickMs: 1000 });
      controller.sync({ botId: 'bot-reuse', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      const assertReuseUi = async (locale: 'zh-Hans' | 'zh-Hant' | 'en', expected: string) => {
        i18n.setLocalePreference(locale);
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-reuse', controller }));
        assert.ok(html.includes(expected), `expected ${expected} in ${locale}`);
        assert.equal(html.includes('target="_blank"'), false, `no auth link in ${locale}`);
        assert.equal(html.includes('Generating QR code'), false);
        assert.equal(html.includes('正在生成二维码'), false);
        assert.equal(html.includes('正在產生 QR 碼'), false);
        assert.equal(html.includes('飞书授权二维码'), false);
        assert.equal(html.includes('飛書授權 QR 碼'), false);
        assert.equal(html.includes('Feishu authorization QR code'), false);
        assert.equal(html.includes('授权链接格式无效'), false);
        assert.equal(html.includes('授權連結格式無效'), false);
        assert.equal(html.includes('invalid authorization URL'), false);
        assert.equal(html.includes('剩余有效时间'), false);
        assert.equal(html.includes('剩餘有效時間'), false);
        assert.equal(html.includes('Expires in'), false);
        assert.equal(html.includes('正在确认'), false);
        assert.equal(html.includes('正在確認'), false);
        assert.equal(html.includes('Confirming'), false);
      };

      // POST /register returning empty url.
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'registering');
      await assertReuseUi('zh-Hans', '正在接入…');
      await assertReuseUi('zh-Hant', '正在接入…');
      await assertReuseUi('en', 'Connecting…');

      const pollsBefore = calls.filter((c) => c.url.endsWith('/register/sid-reuse-1')).length;
      await sched.advanceBy(2000);
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-reuse-1')).length, pollsBefore + 1);
      regStatus = { status: 'success' };
      stateBody = { binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] } };
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'binding');

      // GET state returning registerSession with empty url.
      regStatus = { status: 'pending' };
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-reuse-get', url: '', expiresAt: sched.now() + 60_000 },
      };
      await controller.loadState();
      assert.equal(controller.getSnapshot().phase, 'registering');
      await assertReuseUi('zh-Hans', '正在接入…');
      await assertReuseUi('zh-Hant', '正在接入…');
      await assertReuseUi('en', 'Connecting…');
      await sched.advanceBy(2000);
      assert.equal(calls.filter((c) => c.url.endsWith('/register/sid-reuse-get')).length, 1);

      // Non-empty unsafe URL (including whitespace-only) is still rejected.
      i18n.setLocalePreference('zh-Hans');
      for (const badUrl of ['http://open.feishu.cn/r', 'javascript:alert(1)', 'https://user:pass@open.feishu.cn/r', '   ']) {
        stateBody = {
          binding: null,
          registerSession: { sessionId: `sid-bad-${badUrl.length}`, url: badUrl, expiresAt: sched.now() + 60_000 },
        };
        await controller.loadState();
        const badHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-reuse', controller }));
        assert.equal(badHtml.includes('正在接入…'), false, `bad URL must not render reuse state: ${JSON.stringify(badUrl)}`);
        assert.equal(badHtml.includes('target="_blank"'), false, `bad URL must not render link: ${JSON.stringify(badUrl)}`);
        assert.ok(badHtml.includes('授权链接格式无效'), `bad URL must render invalidUrl: ${JSON.stringify(badUrl)}`);
      }

      controller.dispose();
    },
  );
});

test('late startRegister failure does not overwrite restored registerSession or binding', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let hungStart = deferred<Response>();
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-late' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-late/register' && call.method === 'POST') return hungStart.promise;
      if (call.url.includes('/register/') && call.method === 'GET') return jsonRes({ status: 'pending' });
      return jsonRes({ ok: true });
    },
    async () => {
      const controller = makeController(sched, { registerPollMs: 2000, registerExpiryGraceMs: 20_000 });
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 2a. POST loses response; tab switch restores session; late POST failure keeps QR and deadline.
      const startPromise = controller.startRegister();
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: false });
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-restored', url: 'https://open.feishu.cn/restored', expiresAt: sched.now() + 10_000 },
      };
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-restored');

      hungStart.reject(new Error('network timeout'));
      await startPromise;
      assert.equal(controller.getSnapshot().phase, 'registering', 'late failure must not overwrite restored session');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-restored');
      assert.equal(controller.getSnapshot().registerOutcome, null);
      assert.equal(controller.getSnapshot().starting, false);
      const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-late', controller }));
      assert.ok(html.includes('href="https://open.feishu.cn/restored"'));
      assert.equal(html.includes('授权出错'), false);
      assert.equal(html.includes('重新扫码'), false);

      // Restored session deadline must remain intact and expire when server drops session.
      stateBody = { binding: null };
      await sched.advanceBy(32_000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');

      // 2b. Late 409 error also must not wipe an already restored session.
      hungStart = deferred<Response>();
      stateBody = { binding: null };
      await controller.loadState();
      const start409 = controller.startRegister();
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: false });
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-restored-2', url: 'https://open.feishu.cn/restored-2', expiresAt: sched.now() + 60_000 },
      };
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      hungStart.resolve(jsonRes({ error: 'conflict' }, 409));
      await start409;
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-restored-2');

      // 2c. Late network error when binding was already restored keeps binding and clears starting.
      hungStart = deferred<Response>();
      stateBody = { binding: null };
      await controller.loadState();
      const startBound = controller.startRegister();
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: false });
      stateBody = {
        binding: { status: 'active', ownerKnown: true, ownerName: '杜伟', chatName: '群', connection: 'connected', candidates: [] },
      };
      controller.sync({ botId: 'bot-late', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      hungStart.reject(new Error('late failure'));
      await startBound;
      assert.equal(controller.getSnapshot().phase, 'binding');
      assert.equal(controller.getSnapshot().starting, false);
      assert.equal(controller.getSnapshot().registerOutcome, null);

      controller.dispose();
    },
  );
});

test('fast wall clock keeps waiting while same registerSession is active and stops at 15-minute monotonic cap', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let wallOffsetMs = 11 * 60_000;
  const wallNow = () => sched.now() + wallOffsetMs;
  let stateBody: FeishuState = { binding: null };
  let statusBody: { status: 'pending' | 'success' | 'expired' } = { status: 'pending' };
  let sessionSeq = 0;
  let currentSession = { sessionId: 'sid-skew-1', url: 'https://open.feishu.cn/skew/1', expiresAt: 0 };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-skew' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-skew/register' && call.method === 'POST') {
        sessionSeq += 1;
        currentSession = {
          sessionId: `sid-skew-${sessionSeq}`,
          url: `https://open.feishu.cn/skew/${sessionSeq}`,
          // Server sets expiresAt = realNow + 5m, while client wall clock is 11m fast.
          expiresAt: sched.now() + 5 * 60_000,
        };
        stateBody = { binding: null, registerSession: currentSession };
        return jsonRes(currentSession);
      }
      if (call.url.startsWith('/api/p/feishu/bots/bot-skew/register/') && call.method === 'GET') {
        return jsonRes(statusBody);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = new FeishuController({
        now: wallNow,
        monotonicNow: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        registerPollMs: 2000,
        tickMs: 1000,
        loadFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.loadFailed'),
        actionFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.actionFailed'),
        pollFailedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.waiting.pollError'),
        stateChangedError: () => translateFeishu(resolveFeishuLocale(i18n.getActiveLocale()), 'feishu.stateChanged'),
      });
      controller.sync({ botId: 'bot-skew', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 3a. Clock 11m fast: past 60s grace, server still reports same registerSession -> keep waiting.
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().remainingMs, 0);
      await sched.advanceBy(65_000);
      assert.equal(controller.getSnapshot().phase, 'registering', 'must not expire while same session is still active');
      assert.equal(controller.getSnapshot().registerOutcome, null);

      // Jumping wall clock forward +30m while monotonic elapsed is only ~2m still keeps waiting.
      wallOffsetMs += 30 * 60_000;
      await sched.advanceBy(60_000);
      assert.equal(controller.getSnapshot().phase, 'registering', 'wall clock jump must not trigger 15m monotonic cap');

      // At 14m monotonic elapsed, still waiting.
      await sched.advanceBy(12 * 60_000 - 5_000);
      assert.equal(controller.getSnapshot().phase, 'registering', 'should still wait before 15m monotonic cap');

      // At 15m+ monotonic elapsed, stops polling and marks expired even if server still echoes same session.
      await sched.advanceBy(62_000);
      assert.equal(controller.getSnapshot().phase, 'register_failed', 'must stop at 15m monotonic cap');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0);
      const callsAfterCap = calls.filter((c) => c.url.includes('/register/sid-skew-1')).length;
      await sched.advanceBy(60_000);
      assert.equal(calls.filter((c) => c.url.includes('/register/sid-skew-1')).length, callsAfterCap, 'must not poll after cap');

      // 3b. Server-authoritative status=expired still fails immediately even if GET echoes same session.
      stateBody = { binding: null };
      await controller.loadState();
      statusBody = { status: 'pending' };
      await controller.startRegister();
      statusBody = { status: 'expired' };
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed', 'server expired must still fail even if state echoes session');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');

      controller.dispose();
    },
  );
});

test('startRegister 409 followed by binding:null and no registerSession shows state changed error across locales', async () => {
  const sched = createFakeScheduler(100_000);
  let stateBody: FeishuState = { binding: null };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-409-empty' && call.method === 'GET') return jsonRes(stateBody);
      if (call.url === '/api/p/feishu/bots/bot-409-empty/register' && call.method === 'POST') {
        return jsonRes({ error: 'conflict' }, 409);
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      const controller = makeController(sched);
      controller.sync({ botId: 'bot-409-empty', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      for (const [locale, expected] of [
        ['zh-Hans', '状态已变化，请重试'],
        ['zh-Hant', '狀態已變化，請重試'],
        ['en', 'State has changed. Please try again.'],
      ] as const) {
        i18n.setLocalePreference(locale);
        stateBody = { binding: null };
        await controller.startRegister();
        assert.equal(controller.getSnapshot().phase, 'unbound');
        assert.equal(controller.getSnapshot().binding, null);
        assert.equal(controller.getSnapshot().registerSession, null);
        assert.equal(controller.getSnapshot().registerOutcome, null);
        assert.ok(controller.getSnapshot().error.includes(expected), `expected ${expected} in ${locale}`);
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-409-empty', controller }));
        assert.ok(html.includes(expected), `expected rendered ${expected} in ${locale}`);
        assert.ok(html.includes('role="alert"'));
      }

      // 409 followed by an active registerSession restores it with no error.
      i18n.setLocalePreference('zh-Hans');
      stateBody = {
        binding: null,
        registerSession: { sessionId: 'sid-409-rs', url: 'https://open.feishu.cn/409-rs', expiresAt: sched.now() + 60_000 },
      };
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().error, '');
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-409-rs');

      controller.dispose();
    },
  );
});

test('clicking load-error and poll-error Retry buttons invokes loadState and retryPoll', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let stateAttempt = 0;
  let mode: 'load_fail' | 'unbound' | 'waiting' | 'poll_fail' = 'load_fail';

  await withMockFetch(
    (call) => {
      if (call.url === '/api/p/feishu/bots/bot-retry-btn' && call.method === 'GET') {
        stateAttempt += 1;
        if (mode === 'load_fail') return jsonRes({ error: 'boom' }, 500);
        if (mode === 'poll_fail') return jsonRes({ error: 'gone' }, 404);
        if (mode === 'waiting') {
          return jsonRes({ binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } } satisfies FeishuState);
        }
        return jsonRes({ binding: null } satisfies FeishuState);
      }
      return jsonRes({ ok: true });
    },
    async () => {
      await withMinimalDom(async () => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const controller = makeController(sched, { waitingPollMs: 2000 });
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-retry-btn', controller }));
        });
        try {
          await flushUi();

          // 5a. Real click on load-error Retry button reloads state.
          assert.equal(controller.getSnapshot().phase, 'load_error');
          const attemptsBeforeLoadRetry = stateAttempt;
          mode = 'unbound';
          const loadRetryBtn = findButtonsByText(tree.root, '重试')[0];
          assert.ok(loadRetryBtn, 'load_error must render Retry button');
          await renderer.act(async () => {
            loadRetryBtn.props.onClick();
          });
          await flushUi();
          assert.equal(stateAttempt, attemptsBeforeLoadRetry + 1, 'load Retry click must send GET');
          assert.equal(controller.getSnapshot().phase, 'unbound');
          assert.equal(controller.getSnapshot().error, '');

          // 5b. Real click on poll-error Retry button resumes polling and clears error.
          mode = 'waiting';
          await renderer.act(async () => {
            await controller.loadState();
          });
          await flushUi();
          assert.equal(controller.getSnapshot().phase, 'binding');

          mode = 'poll_fail';
          await renderer.act(async () => {
            await sched.advanceBy(2000);
          });
          await flushUi();
          assert.equal(controller.getSnapshot().pollStopped, true);

          const attemptsBeforePollRetry = stateAttempt;
          mode = 'waiting';
          const pollRetryBtn = findButtonsByText(tree.root, '重试')[0];
          assert.ok(pollRetryBtn, 'pollStopped must render Retry button');
          await renderer.act(async () => {
            pollRetryBtn.props.onClick();
          });
          await renderer.act(async () => {
            await sched.advanceBy(0);
          });
          await flushUi();
          assert.equal(stateAttempt, attemptsBeforePollRetry + 1, 'poll Retry click must send GET');
          assert.equal(controller.getSnapshot().pollStopped, false);
          assert.equal(controller.getSnapshot().pollError, '');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});
