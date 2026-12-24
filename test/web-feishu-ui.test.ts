/**
 * Feishu integration UI & controller tests (`web/src/features/feishu/*` + `EditBotModal` tab wiring).
 *
 * Uses mocked `fetch`, deterministic fake clock/timers, fake visibility document,
 * SSR static markup (`renderUi`), and `react-test-renderer` (`installMinimalDom`) for real effect/dialog coverage.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';
import type { FeishuBindingView, FeishuState } from '../src/contracts/feishu.js';

installSsrDialogPortal();

const i18n = await importWeb<{
  setLocalePreference: (pref: 'auto' | 'zh-Hans' | 'zh-Hant' | 'en') => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
}>('lib/i18n');

const { FeishuController, formatCountdownMs } = await importWeb<{
  FeishuController: any;
  formatCountdownMs: (ms: number) => string;
}>('features/feishu/controller');

const { FeishuTab } = await importWeb<{ FeishuTab: any }>('features/feishu/FeishuTab');
const { FeishuQrCode, generateQrSvgData } = await importWeb<{
  FeishuQrCode: any;
  generateQrSvgData: (text: string) => Promise<{ size: number; path: string }>;
}>('features/feishu/FeishuQrCode');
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
    for (let i = 0; i < 8; i += 1) {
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
      for (const fn of [...listeners]) fn();
    },
  };
}

function makeController(sched: ReturnType<typeof createFakeScheduler>, extra: Record<string, unknown> = {}) {
  return new FeishuController({
    now: sched.now,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    loadFailedError: () => i18n.t('feishu.loadFailed'),
    actionFailedError: () => i18n.t('feishu.actionFailed'),
    pollFailedError: () => i18n.t('feishu.waiting.pollError'),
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

  const html = await renderUi(h(FeishuQrCode, { value: 'https://open.feishu.cn/test' }));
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
    assert.ok(html.includes('id="edit-bot-tab-feishu"'), `missing feishu tab for ${bot.id}`);
    assert.ok(html.includes('id="edit-bot-panel-feishu"'), `missing feishu tabpanel for ${bot.id}`);
    assert.ok(html.includes('飞书'), `missing Feishu label for ${bot.id}`);
    assert.ok(html.includes(WARNING_ZH), `missing single-instance warning for ${bot.id}`);
  }
});

test('unbound state & load error retry: friendly copy only, no raw error, no polling', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler();
  let attempt = 0;

  await withMockFetch(
    (call) => {
      assert.equal(call.url, '/api/bots/bot-a/feishu');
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
        startCount += 1;
        return jsonRes({
          sessionId: `sid-${startCount}`,
          url: `https://open.feishu.cn/register/${startCount}`,
          expiresAt: sched.now() + 60_000,
        });
      }
      if (call.url.startsWith('/api/bots/bot-a/feishu/register/sid-') && call.method === 'GET') {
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
      if (call.url === '/api/bots/bot-a/feishu') return jsonRes({ binding: null });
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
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

test('cancelRegister re-reads state when server just succeeded; closing modal never sends DELETE', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  const lateStart = deferred<Response>();
  let startAttempt = 0;
  let stateBody: FeishuState = { binding: null };
  let cancelStatus = 409;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(stateBody);
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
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
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu/register/sid-1'));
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(states[Math.min(stateCalls++, states.length - 1)]);
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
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
      if (call.url === '/api/bots/bot-a/feishu/candidates/m1/confirm') return botAConfirm.promise;
      if (call.url === '/api/bots/bot-a/feishu/register') return botAStart.promise;
      if (call.url === '/api/bots/bot-b/feishu' && call.method === 'GET') {
        return jsonRes({
          binding: { status: 'active', ownerKnown: true, ownerName: 'BotBOwner', chatName: 'BotBChat', connection: 'connected', candidates: [] },
        });
      }
      if (call.url === '/api/bots/bot-c/feishu' && call.method === 'GET') return botAGet.promise;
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') return jsonRes(currentState);
      if (call.url.includes('m-ext/confirm')) throw new Error('refused candidate must never be confirmed');
      if (call.url === '/api/bots/bot-a/feishu/candidates/m-unreadable' && call.method === 'DELETE') {
        currentState = { binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: candidates.slice(0, 2) } };
        return jsonRes(currentState);
      }
      if (call.url === '/api/bots/bot-a/feishu/candidates/m-ok/confirm' && call.method === 'POST') {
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
          assert.equal(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu'), false, 'must require confirmation');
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
          assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu'));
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') return jsonRes(state);
      if (call.url === '/api/bots/bot-a/feishu/rebind' && call.method === 'POST') {
        if (rebindShouldFail) return jsonRes({ error: 'rebind conflict internal trace' }, 409);
        const body = call.body as { changeOwner: boolean };
        return jsonRes({ binding: { status: 'waiting_group', ownerKnown: !body.changeOwner, connection: 'connected', candidates: [] } });
      }
      if (call.url === '/api/bots/bot-a/feishu/enable' && call.method === 'POST') {
        return jsonRes({ binding: { ...activeBase, status: 'active', connection: 'connected', lastError: undefined } });
      }
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'DELETE') return jsonRes({ ok: true });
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
          assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/bots/bot-a/feishu/enable'));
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
      if (call.url === '/api/bots/bot-edit/feishu') return jsonRes({ binding: null });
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
          const feishuTab = tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-feishu');
          await renderer.act(async () => { feishuTab.props.onClick(); });
          await flushUi();

          const updatedTab = tree.root.find((n: any) => n.type === 'button' && n.props.id === 'edit-bot-tab-feishu');
          const feishuPanel = tree.root.find((n: any) => n.type === 'div' && n.props.id === 'edit-bot-panel-feishu');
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
      if (call.url === '/api/bots/bot-u/feishu') {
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
  const enKeys = Object.keys(i18n.LOCALE_MESSAGES.en).filter(
    (k) => k.startsWith('feishu.') || k.startsWith('dialogs.editBot.tab.feishu') || k === 'dialogs.editBot.unsavedOtherTabs',
  );
  assert.ok(enKeys.length >= 44, `expected Feishu i18n keys, got ${enKeys.length}`);
  for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
    for (const key of enKeys) {
      const value = i18n.LOCALE_MESSAGES[locale][key];
      assert.ok(typeof value === 'string' && value.trim().length > 0, `missing ${locale}:${key}`);
      assert.equal(/实例|執行個體|\binstance\b/i.test(value), false, `avoid instance wording in ${locale}:${key}: ${value}`);
    }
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
      if (call.url === '/api/bots/bot-f/feishu') return jsonRes({ binding: null });
      if (call.url === '/api/bots/bot-f/feishu/register') {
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
