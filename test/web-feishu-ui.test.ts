/**
 * Feishu integration UI & controller tests (`web/src/features/feishu/*` + `EditBotModal` tab wiring).
 *
 * Uses mocked `fetch`, deterministic fake clock/timers, SSR static markup (`renderUi`),
 * and `react-test-renderer` (`renderElement` + `installMinimalDom`) for real effect/dialog coverage.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';
import type { FeishuBindingView, FeishuState } from '../src/contracts/feishu.js';

installSsrDialogPortal();

const i18n = await importWeb<{
  setLocalePreference: (pref: 'auto' | 'zh-Hans' | 'zh-Hant' | 'en') => void;
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
}>('lib/i18n');

const { FeishuController, formatCountdownMs, isSafeFeishuUrl } = await importWeb<{
  FeishuController: any;
  formatCountdownMs: (ms: number) => string;
  isSafeFeishuUrl: (url: string) => boolean;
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
    for (let i = 0; i < 6; i += 1) {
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

async function flushUi(steps = 6): Promise<void> {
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

test('helpers: formatCountdownMs and isSafeFeishuUrl validate edge cases', () => {
  assert.equal(formatCountdownMs(0), '00:00');
  assert.equal(formatCountdownMs(-5000), '00:00');
  assert.equal(formatCountdownMs(59_100), '01:00');
  assert.equal(formatCountdownMs(600_000), '10:00');
  assert.equal(formatCountdownMs(65_000), '01:05');

  assert.equal(isSafeFeishuUrl('https://open.feishu.cn/register?t=abc'), true);
  assert.equal(isSafeFeishuUrl('http://localhost:3400/reg'), true);
  assert.equal(isSafeFeishuUrl('javascript:alert(1)'), false);
  assert.equal(isSafeFeishuUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeFeishuUrl('not a url'), false);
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
  const acpBot = {
    ...nativeBot,
    id: 'bot-acp',
    name: 'AcpBot',
    acpAgentId: 'claude-acp',
  };

  for (const bot of [nativeBot, acpBot]) {
    const html = await renderUi(
      h(EditBotModal, { open: true, onOpenChange: () => {}, bot, onSaved: async () => {} }),
    );
    assert.ok(html.includes('id="edit-bot-tab-feishu"'), `missing feishu tab for ${bot.id}`);
    assert.ok(html.includes('id="edit-bot-panel-feishu"'), `missing feishu tabpanel for ${bot.id}`);
    assert.ok(html.includes('飞书'), `missing Feishu label for ${bot.id}`);
    assert.ok(html.includes(WARNING_ZH), `missing single-instance warning for ${bot.id}`);
  }
});

test('unbound state & load error retry: renders warning, button, no polling', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler();
  let attempt = 0;

  await withMockFetch(
    (call) => {
      assert.equal(call.url, '/api/bots/bot-a/feishu');
      attempt += 1;
      if (attempt === 1) return jsonRes({ error: 'service unavailable' }, 500);
      return jsonRes({ binding: null } satisfies FeishuState);
    },
    async (calls) => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      assert.equal(controller.getSnapshot().phase, 'load_error');
      const errHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(errHtml.includes(WARNING_ZH));
      assert.ok(errHtml.includes('service unavailable'));
      assert.ok(errHtml.includes('重试'));

      await controller.loadState();
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().phase, 'unbound');
      assert.equal(sched.pendingCount(), 0, 'unbound state must not schedule polling');

      const unboundHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(unboundHtml.includes(WARNING_ZH));
      assert.ok(unboundHtml.includes('接入飞书'));

      await sched.advanceBy(20_000);
      assert.equal(calls.length, 2, 'must not poll while unbound');
      controller.dispose();
    },
  );
});

test('registering flow: QR, safe link, countdown, expiry, denied, error, network error, and retry', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let startCount = 0;
  let statusQueue: Array<Response | 'throw'> = [];

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes({ binding: null });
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
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        registerPollMs: 2000,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      // 1. Start register -> pending -> server expired -> retry ("重新扫码")
      statusQueue = [jsonRes({ status: 'pending' }), jsonRes({ status: 'expired' })];
      await controller.startRegister();
      assert.equal(controller.getSnapshot().phase, 'registering');
      const regHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(regHtml.includes('href="https://open.feishu.cn/register/1"'));
      assert.ok(regHtml.includes('剩余有效时间 01:00'));
      assert.ok(regHtml.includes('取消'));

      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'registering');
      assert.equal(controller.getSnapshot().remainingMs, 58_000);

      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0, 'polling must stop on expiry');
      const expiredHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(expiredHtml.includes('二维码已过期'));
      assert.ok(expiredHtml.includes('重新扫码'));

      // 2. Retry -> denied
      statusQueue = [jsonRes({ status: 'denied', message: 'user declined' })];
      await controller.startRegister();
      assert.equal(controller.getSnapshot().registerSession?.sessionId, 'sid-2');
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().registerOutcome, 'denied');
      assert.equal(controller.getSnapshot().registerMessage, 'user declined');
      const deniedHtml = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(deniedHtml.includes('已拒绝授权'));
      assert.ok(deniedHtml.includes('user declined'));

      // 3. Retry -> poll network error stops attempt
      statusQueue = ['throw'];
      await controller.startRegister();
      await sched.advanceBy(2000);
      assert.equal(controller.getSnapshot().registerOutcome, 'error');
      assert.equal(controller.getSnapshot().registerMessage, 'network dropped');
      assert.equal(sched.pendingCount(), 0);

      // 4. Retry -> local countdown expiry before server responds
      statusQueue = [jsonRes({ status: 'pending' }), jsonRes({ status: 'pending' })];
      await controller.startRegister();
      await sched.advanceBy(60_000);
      assert.equal(controller.getSnapshot().phase, 'register_failed');
      assert.equal(controller.getSnapshot().registerOutcome, 'expired');
      assert.equal(sched.pendingCount(), 0);

      controller.dispose();
    },
  );
});

test('registering rejects javascript: URL from clickable link and QR code', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu') return jsonRes({ binding: null });
      if (call.url === '/api/bots/bot-a/feishu/register') {
        return jsonRes({
          sessionId: 'sid-xss',
          url: 'javascript:alert(1)',
          expiresAt: sched.now() + 60_000,
        });
      }
      return jsonRes({ status: 'pending' });
    },
    async () => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      await controller.startRegister();
      const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.equal(html.includes('href="javascript:'), false);
      assert.ok(html.includes('授权链接格式无效'));
      controller.dispose();
    },
  );
});

test('register success loads waiting_group binding and polls until active', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(100_000);
  let stateCalls = 0;

  const waitingState: FeishuState = {
    binding: {
      status: 'waiting_group',
      ownerKnown: true,
      connection: 'connected',
      candidates: [],
    },
  };
  const activeState: FeishuState = {
    binding: {
      status: 'active',
      ownerKnown: true,
      ownerName: '杜伟',
      chatName: '研发群',
      connection: 'connected',
      candidates: [],
    },
  };

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        stateCalls += 1;
        if (stateCalls === 1) return jsonRes({ binding: null });
        if (stateCalls === 2) return jsonRes(waitingState);
        return jsonRes(activeState);
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
        return jsonRes({ sessionId: 'sid-ok', url: 'https://open.feishu.cn/ok', expiresAt: sched.now() + 60_000 });
      }
      if (call.url === '/api/bots/bot-a/feishu/register/sid-ok' && call.method === 'GET') {
        return jsonRes({ status: 'success' });
      }
      return jsonRes({ ok: true });
    },
    async () => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        registerPollMs: 2000,
        waitingPollMs: 2500,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      await controller.startRegister();
      await sched.advanceBy(2000);

      assert.equal(controller.getSnapshot().phase, 'binding');
      assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');

      await sched.advanceBy(2500);
      assert.equal(controller.getSnapshot().binding?.status, 'active');
      assert.equal(sched.pendingCount(), 0, 'polling must stop once binding becomes active');
      await sched.advanceBy(20_000);
      assert.equal(stateCalls, 3, 'no extra polling in active state');
      controller.dispose();
    },
  );
});

test('close modal cancels active session, stops polling, and cancels late startRegister', async () => {
  const sched = createFakeScheduler(100_000);
  const lateStart = deferred<Response>();
  let startAttempt = 0;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes({ binding: null });
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
        startAttempt += 1;
        if (startAttempt === 1) {
          return jsonRes({ sessionId: 'sid-active', url: 'https://open.feishu.cn/a', expiresAt: sched.now() + 60_000 });
        }
        return lateStart.promise;
      }
      if (call.method === 'GET' && call.url.includes('/register/')) {
        return jsonRes({ status: 'pending' });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        registerPollMs: 2000,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      await controller.startRegister();
      assert.ok(sched.pendingCount() > 0);

      // Closing modal stops polling and cancels active register session.
      controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
      await sched.flushMicrotasks();
      assert.equal(sched.pendingCount(), 0);
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu/register/sid-active'));

      // Re-open, start register, close BEFORE start resolves -> late session cancelled immediately.
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const pendingStart = controller.startRegister();
      controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
      lateStart.resolve(jsonRes({ sessionId: 'sid-late', url: 'https://open.feishu.cn/late', expiresAt: sched.now() + 60_000 }));
      await pendingStart;
      await sched.flushMicrotasks();
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu/register/sid-late'));
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.equal(sched.pendingCount(), 0);

      controller.dispose();
    },
  );
});

test('tab inactive pauses polling and resuming restarts polling', async () => {
  const sched = createFakeScheduler(100_000);
  let pollCalls = 0;

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes({
          binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] },
        });
      }
      pollCalls += 1;
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        waitingPollMs: 2000,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(calls.length, 1);

      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: false });
      assert.equal(sched.pendingCount(), 0, 'polling stops when tab becomes inactive');
      await sched.advanceBy(10_000);
      assert.equal(calls.length, 1, 'no requests while tab is inactive');

      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.advanceBy(0);
      assert.equal(calls.length, 2, 'resumes polling immediately when tab is re-activated');
      assert.equal(pollCalls, 0);
      controller.dispose();
    },
  );
});

test('switching Bot discards late GET, poll, and action responses from previous Bot', async () => {
  const sched = createFakeScheduler(100_000);
  const botAGet = deferred<Response>();
  const botAPoll = deferred<Response>();
  const botAConfirm = deferred<Response>();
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
              candidates: [
                {
                  messageId: 'm1',
                  senderName: 'OldOwner',
                  senderIdTail: '0001',
                  chatName: 'OldChat',
                  preview: 'hello',
                  createdAt: sched.now(),
                },
              ],
            },
          });
        }
        return botAPoll.promise;
      }
      if (call.url === '/api/bots/bot-a/feishu/candidates/m1/confirm') {
        return botAConfirm.promise;
      }
      if (call.url === '/api/bots/bot-b/feishu' && call.method === 'GET') {
        return jsonRes({
          binding: {
            status: 'active',
            ownerKnown: true,
            ownerName: 'BotBOwner',
            chatName: 'BotBChat',
            connection: 'connected',
            candidates: [],
          },
        });
      }
      if (call.url === '/api/bots/bot-c/feishu' && call.method === 'GET') {
        return botAGet.promise;
      }
      return jsonRes({ ok: true });
    },
    async () => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        waitingPollMs: 2000,
      });

      // Bot A loads waiting_group, starts poll & confirm in flight.
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const confirmPromise = controller.confirmCandidate('m1');
      await sched.advanceBy(2000);

      // Switch to Bot B before Bot A's poll and confirm resolve.
      controller.sync({ botId: 'bot-b', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().botId, 'bot-b');
      assert.equal(controller.getSnapshot().binding?.ownerName, 'BotBOwner');

      // Late Bot A responses arrive -> must NOT overwrite Bot B!
      botAPoll.resolve(
        jsonRes({
          binding: {
            status: 'active',
            ownerKnown: true,
            ownerName: 'STALE_POLL_A',
            chatName: 'STALE_A',
            connection: 'disconnected',
            candidates: [],
          },
        }),
      );
      botAConfirm.resolve(
        jsonRes({
          binding: {
            status: 'active',
            ownerKnown: true,
            ownerName: 'STALE_CONFIRM_A',
            chatName: 'STALE_A',
            connection: 'disconnected',
            candidates: [],
          },
        }),
      );
      await confirmPromise;
      await sched.flushMicrotasks();
      assert.equal(controller.getSnapshot().binding?.ownerName, 'BotBOwner');
      assert.equal(controller.getSnapshot().binding?.chatName, 'BotBChat');

      // Also check late initial load for Bot C discarded when switching back to Bot B.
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

test('switching Bot while startRegister is in flight cancels late session for old Bot', async () => {
  const sched = createFakeScheduler(100_000);
  const lateA = deferred<Response>();

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes({ binding: null });
      }
      if (call.url === '/api/bots/bot-a/feishu/register' && call.method === 'POST') {
        return lateA.promise;
      }
      if (call.url === '/api/bots/bot-b/feishu' && call.method === 'GET') {
        return jsonRes({ binding: null });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const pending = controller.startRegister();
      controller.sync({ botId: 'bot-b', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      lateA.resolve(jsonRes({ sessionId: 'sid-old-bot', url: 'https://open.feishu.cn/old', expiresAt: sched.now() + 60_000 }));
      await pending;
      await sched.flushMicrotasks();
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu/register/sid-old-bot'));
      assert.equal(controller.getSnapshot().botId, 'bot-b');
      assert.equal(controller.getSnapshot().phase, 'unbound');
      assert.equal(sched.pendingCount(), 0);
      controller.dispose();
    },
  );
});

test('waiting_group candidates: ownerKnown=true/false, refusal blocks confirm, confirm/reject, XSS escaped', async () => {
  i18n.setLocalePreference('zh-Hans');
  const sched = createFakeScheduler(1_700_000_000_000);
  const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';

  const makeState = (ownerKnown: boolean, candidates: FeishuBindingView['candidates']): FeishuState => ({
    binding: {
      status: 'waiting_group',
      ownerKnown,
      connection: 'connected',
      lastError: ownerKnown ? `external note ${xss}` : undefined,
      candidates,
    },
  });

  const candidates = [
    {
      messageId: 'm-ok',
      senderName: `张三 ${xss}`,
      senderIdTail: '9876',
      chatName: `研发群 ${xss}`,
      preview: `帮我看下 ${xss}`,
      createdAt: sched.now(),
    },
    {
      messageId: 'm-ext',
      senderName: '李四',
      senderIdTail: '1122',
      chatName: '外部协作群',
      preview: '外部消息',
      createdAt: sched.now(),
      refusal: 'external_group' as const,
    },
    {
      messageId: 'm-unreadable',
      senderName: '王五',
      senderIdTail: '3344',
      chatName: '神秘群',
      preview: '读不到群',
      createdAt: sched.now(),
      refusal: 'chat_unreadable' as const,
    },
  ];

  let currentState = makeState(true, candidates);

  await withMockFetch(
    (call) => {
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(currentState);
      }
      if (call.url === '/api/bots/bot-a/feishu/candidates/m-ext/confirm') {
        throw new Error('refused candidate must never be confirmed');
      }
      if (call.url === '/api/bots/bot-a/feishu/candidates/m-unreadable' && call.method === 'DELETE') {
        currentState = makeState(false, candidates.slice(0, 2));
        return jsonRes(currentState);
      }
      if (call.url === '/api/bots/bot-a/feishu/candidates/m-ok/confirm' && call.method === 'POST') {
        currentState = {
          binding: {
            status: 'active',
            ownerKnown: true,
            ownerName: '张三',
            chatName: '研发群',
            connection: 'connected',
            candidates: [],
          },
        };
        return jsonRes(currentState);
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
      controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();

      const htmlKnown = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(htmlKnown.includes('把机器人拉进群，然后在群里 @ 它一次'));
      assert.ok(htmlKnown.includes('是我'));
      assert.ok(htmlKnown.includes('不是我'));
      assert.ok(htmlKnown.includes('尾号 9876'));
      assert.ok(htmlKnown.includes('这是外部群，不能绑定'));
      assert.ok(htmlKnown.includes('读不到群信息'));
      assert.equal(htmlKnown.includes('<script>alert(1)</script>'), false, 'raw script tag must be escaped');
      assert.ok(htmlKnown.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
      assert.equal(htmlKnown.includes('<img src=x'), false, 'raw img tag must be escaped');

      // Refusal guard prevents POST even when called directly.
      await controller.confirmCandidate('m-ext');
      assert.equal(calls.some((c) => c.url.includes('m-ext/confirm')), false);

      // Reject unreadable candidate -> switches fixture to ownerKnown=false.
      await controller.rejectCandidate('m-unreadable');
      assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu/candidates/m-unreadable'));
      const htmlUnknown = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
      assert.ok(htmlUnknown.includes('设为主人'));
      assert.equal(htmlUnknown.includes('>是我<'), false);

      // Confirm valid candidate -> active.
      await controller.confirmCandidate('m-ok');
      assert.equal(controller.getSnapshot().binding?.status, 'active');
      assert.equal(sched.pendingCount(), 0);
      controller.dispose();
    },
  );
});

test('active, suspended, blocked_other_instance states and ConfirmDialog flows with error retention', async () => {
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
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'GET') {
        return jsonRes(state);
      }
      if (call.url === '/api/bots/bot-a/feishu/rebind' && call.method === 'POST') {
        if (rebindShouldFail) return jsonRes({ error: 'rebind conflict' }, 409);
        const body = call.body as { changeOwner: boolean };
        return jsonRes({
          binding: {
            status: 'waiting_group',
            ownerKnown: !body.changeOwner,
            connection: 'connected',
            candidates: [],
          },
        });
      }
      if (call.url === '/api/bots/bot-a/feishu/enable' && call.method === 'POST') {
        return jsonRes({ binding: { ...activeBase, connection: 'connected', lastError: undefined } });
      }
      if (call.url === '/api/bots/bot-a/feishu' && call.method === 'DELETE') {
        return jsonRes({ ok: true });
      }
      return jsonRes({ ok: true });
    },
    async (calls) => {
      // Check all 4 connection status labels via SSR.
      for (const [conn, expected] of [
        ['connecting', '连接中'],
        ['connected', '已连接'],
        ['disconnected', '未连接'],
        ['blocked_other_instance', '已在其他实例启用'],
      ] as const) {
        state = {
          binding: {
            ...activeBase,
            connection: conn,
            lastError: conn === 'blocked_other_instance' ? '这份数据是从别处复制来的' : undefined,
          },
        };
        const controller = new FeishuController({
          now: sched.now,
          setTimer: sched.setTimer,
          clearTimer: sched.clearTimer,
        });
        controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
        await sched.flushMicrotasks();
        const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }));
        assert.ok(html.includes(expected), `missing connection label ${expected} for ${conn}`);
        assert.ok(html.includes('杜伟'));
        assert.ok(html.includes('测试群'));
        if (conn === 'blocked_other_instance') {
          assert.ok(html.includes('这份数据是从别处复制来的'));
          assert.ok(html.includes('在这里启用'));
        }
        controller.dispose();
      }

      // Check suspended state + enable button via controller.
      state = {
        binding: {
          ...activeBase,
          status: 'suspended',
          connection: 'disconnected',
          lastError: '机器人已被移出群聊',
        },
      };
      const suspendedCtrl = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
      suspendedCtrl.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
      await sched.flushMicrotasks();
      const suspendedHtml = await renderUi(
        h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller: suspendedCtrl }),
      );
      assert.ok(suspendedHtml.includes('飞书绑定已停用'));
      assert.ok(suspendedHtml.includes('机器人已被移出群聊'));
      assert.ok(suspendedHtml.includes('在这里启用'));
      await suspendedCtrl.enable();
      assert.equal(suspendedCtrl.getSnapshot().binding?.status, 'active');
      suspendedCtrl.dispose();

      // Interactive ConfirmDialog tests via react-test-renderer.
      state = { binding: activeBase };
      await withMinimalDom(async () => {
        const controller = new FeishuController({
          now: sched.now,
          setTimer: sched.setTimer,
          clearTimer: sched.clearTimer,
        });
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        let tree: any;
        await renderer.act(async () => {
          tree = renderer.create(
            h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-a', controller }),
          );
        });
        try {
          await flushUi();

          // 1. 换群: opens confirm dialog, failure keeps dialog open with error, retry succeeds.
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换群')[0].props.onClick();
          });
          await flushUi();
          let dialogText = nodeText(tree.toJSON());
          assert.ok(dialogText.includes('未完成的消息会作废'));

          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换群')[0].props.onClick();
          });
          await flushUi();
          dialogText = nodeText(tree.toJSON());
          assert.ok(dialogText.includes('rebind conflict'), 'dialog must remain open showing error');

          rebindShouldFail = false;
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换群')[0].props.onClick();
          });
          await flushUi();
          assert.ok(
            calls.some((c) => c.url === '/api/bots/bot-a/feishu/rebind' && (c.body as any)?.changeOwner === false),
          );
          assert.equal(controller.getSnapshot().binding?.status, 'waiting_group');
          assert.equal(controller.getSnapshot().binding?.ownerKnown, true);

          // 2. Restore active, test 换主人 mentions 新话题 and sends { changeOwner: true }.
          controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
          controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '换主人')[0].props.onClick();
          });
          await flushUi();
          const ownerDialogText = nodeText(tree.toJSON());
          assert.ok(ownerDialogText.includes('未完成的消息会作废'));
          assert.ok(ownerDialogText.includes('开启新话题'));
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认换主人')[0].props.onClick();
          });
          await flushUi();
          assert.ok(
            calls.some((c) => c.url === '/api/bots/bot-a/feishu/rebind' && (c.body as any)?.changeOwner === true),
          );
          assert.equal(controller.getSnapshot().binding?.ownerKnown, false);

          // 3. Restore active, test 解绑 mentions 未完成的消息会作废 and sends DELETE.
          controller.sync({ botId: 'bot-a', modalOpen: false, tabActive: false });
          controller.sync({ botId: 'bot-a', modalOpen: true, tabActive: true });
          await flushUi();
          await renderer.act(async () => {
            findButtonsByText(tree.root, '解绑')[0].props.onClick();
          });
          await flushUi();
          const unbindDialogText = nodeText(tree.toJSON());
          assert.ok(unbindDialogText.includes('未完成的消息会作废'));
          await renderer.act(async () => {
            findButtonsByText(tree.root, '确认解绑')[0].props.onClick();
          });
          await flushUi();
          assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === '/api/bots/bot-a/feishu'));
          assert.equal(controller.getSnapshot().phase, 'unbound');
        } finally {
          await renderer.act(async () => { tree.unmount(); });
          controller.dispose();
        }
      });
    },
  );
});

test('all supported locales (zh-Hans, zh-Hant, en) have complete Feishu translations', async () => {
  const enKeys = Object.keys(i18n.LOCALE_MESSAGES.en).filter((k) => k.startsWith('feishu.') || k.startsWith('dialogs.editBot.tab.feishu'));
  assert.ok(enKeys.length >= 45, `expected Feishu i18n keys, got ${enKeys.length}`);
  for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
    for (const key of enKeys) {
      const value = i18n.LOCALE_MESSAGES[locale][key];
      assert.ok(typeof value === 'string' && value.trim().length > 0, `missing ${locale}:${key}`);
    }
  }

  const sched = createFakeScheduler();
  await withMockFetch(
    () => jsonRes({ binding: null }),
    async () => {
      const controller = new FeishuController({
        now: sched.now,
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
      });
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
