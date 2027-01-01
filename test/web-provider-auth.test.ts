import { test } from 'node:test';
import assert from 'node:assert/strict';
import { h, importWeb, renderUi, readWebSource } from './helpers/web.js';

const mod = await importWeb('features/settings/lib/providerAuth');
const ui = await importWeb('features/settings/provider/ProviderAccounts');
function client(overrides: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const mock = {
    methods: async () => [], start: async () => ({ id: 'owner-handle' }),
    status: async (id: string) => ({ id, state: 'running', interaction: { closed: false, events: [] } }),
    answer: async (...args: unknown[]) => { calls.push(['answer', ...args]); },
    cancel: async (id: string) => { calls.push(['cancel', id]); }, logout: async () => {}, ...overrides,
  };
  return { mock, calls };
}

test('late start is cancelled after settings unmount, never orphaned', async () => {
  let resolve!: (value: { id: string }) => void;
  const { mock, calls } = client({ start: () => new Promise((done) => { resolve = done; }) });
  const attempt = new mod.ProviderAuthAttempt(mock);
  const pending = attempt.start('mock', 'oauth');
  attempt.dispose(); resolve({ id: 'late-owner-handle' }); await pending;
  assert.deepEqual(calls, [['cancel', 'late-owner-handle']]);
  assert.equal(await attempt.status(), undefined);
});

test('unmount cancels existing attempt and discards all late status', async () => {
  let resolve!: (value: unknown) => void;
  const { mock, calls } = client({ status: () => new Promise((done) => { resolve = done; }) });
  const attempt = new mod.ProviderAuthAttempt(mock);
  await attempt.start('mock', 'oauth'); const pending = attempt.status(); attempt.dispose();
  resolve({ state: 'running', interaction: { events: [] } });
  assert.equal(await pending, undefined);
  assert.deepEqual(calls, [['cancel', 'owner-handle']]);
});

test('failed cancellation preserves handle for explicit retry', async () => {
  let count = 0;
  const { mock } = client({ cancel: async () => { if (++count === 1) throw new Error('offline'); }, status: async (id: string) => ({ id, state: 'cancelled', settled: true, interaction: { closed: true, events: [] } }) });
  const attempt = new mod.ProviderAuthAttempt(mock);
  await attempt.start('mock', 'oauth'); await assert.rejects(attempt.cancel()); await attempt.cancel();
  assert.equal(count, 2); assert.equal((await attempt.status())?.state, 'cancelled'); assert.equal(await attempt.status(), undefined);
});

test('terminal states stop status access and old answers cannot be resubmitted', async () => {
  for (const state of ['succeeded', 'failed', 'cancelled', 'expired']) {
    const { mock } = client({ status: async () => ({ state }) });
    const attempt = new mod.ProviderAuthAttempt(mock);
    await attempt.start('mock', 'oauth'); assert.equal((await attempt.status()).state, state);
    await assert.rejects(attempt.answer('old-step', 'never-persist'));
    assert.equal(await attempt.status(), undefined);
  }
});

test('cancelled UI keeps handle until credential/catalog queue settles', async () => {
  let settled = false;
  const { mock } = client({ status: async () => ({ id: 'owner-handle', state: 'cancelled', settled, interaction: { closed: true, events: [] } }) });
  const attempt = new mod.ProviderAuthAttempt(mock);
  await attempt.start('openai-codex', 'oauth'); await attempt.cancel();
  assert.equal((await attempt.status()).settled, false);
  settled = true; assert.equal((await attempt.status()).settled, true);
  assert.equal(await attempt.status(), undefined);
});

test('revoked/replaced handle expires locally, network interruption remains retryable', async () => {
  for (const status of [401, 403, 404]) {
    const { mock } = client({ status: async () => { throw Object.assign(new Error('revoked'), { status }); } });
    const attempt = new mod.ProviderAuthAttempt(mock); await attempt.start('mock', 'oauth');
    assert.equal((await attempt.status()).state, 'expired');
    assert.equal(await attempt.status(), undefined);
  }
  const { mock } = client({ status: async () => { throw new Error('offline'); } });
  const attempt = new mod.ProviderAuthAttempt(mock); await attempt.start('mock', 'oauth');
  await assert.rejects(attempt.status(), /offline/); await assert.rejects(attempt.status(), /offline/);
});

test('answer is forwarded once and controller retains no answer field', async () => {
  const { mock, calls } = client(); const attempt = new mod.ProviderAuthAttempt(mock);
  await attempt.start('mock', 'api_key'); await attempt.answer('step', 'mock-secret');
  assert.deepEqual(calls, [['answer', 'owner-handle', 'step', 'mock-secret']]);
  assert.doesNotMatch(JSON.stringify(attempt), /mock-secret/);
});

test('external auth URLs fail closed for scripts, data, credentials and HTTP', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'http://example.test', 'https://user:password@example.test', '/relative']) assert.equal(mod.safeAuthorizationUrl(url), undefined);
  assert.equal(mod.safeAuthorizationUrl('https://example.test/auth'), 'https://example.test/auth');
  const html = await renderUi(h(ui.ProviderAuthEvent, { event: { type: 'auth_url', url: 'javascript:alert(1)' } }));
  assert.doesNotMatch(html, /href=/); assert.match(html, /授权链接不安全/);
});

test('prompt renders accessible secret input and options as real controls', async () => {
  const html = await renderUi(h(ui.ProviderAuthPrompt, { step: { type: 'manual_code', message: 'Paste mock callback' }, disabled: false, onAnswer() {} }));
  // 授权码 / API Key 也是凭据：走 SecretInput（text + 打码 + 忽略属性），不是浏览器会存/填的 password 框
  const inputTag = html.match(/<input\b[^>]*data-secret-input[^>]*>/)?.[0] ?? '';
  assert.ok(inputTag, '授权步骤应渲染 SecretInput');
  assert.match(inputTag, /type="text"/);
  assert.doesNotMatch(inputTag, /type="password"/);
  assert.match(inputTag, /-webkit-text-security:\s*disc/i);
  assert.match(inputTag, /autocomplete="off"/i);
  assert.match(inputTag, /data-1p-ignore="true"/);
  assert.match(inputTag, /data-lpignore="true"/);
  assert.match(inputTag, /data-bwignore="true"/);
  const labelFor = html.match(/<label[^>]*for="([^"]+)"/)?.[1] ?? '';
  const inputId = inputTag.match(/id="([^"]+)"/)?.[1] ?? '';
  assert.ok(labelFor && labelFor === inputId, 'label 的 for 必须指向凭据输入框的 id');
  assert.doesNotMatch(html, /type="password"/);
  const select = await renderUi(h(ui.ProviderAuthPrompt, { step: { type: 'select', message: 'Choose', options: [{ id: 'browser', label: 'Browser' }] }, disabled: false, onAnswer() {} }));
  assert.match(select, /<legend[^>]*>Choose/); assert.match(select, /<button/);
});

test('device verification displays only user code and safe verification URL', async () => {
  const html = await renderUi(h(ui.ProviderAuthEvent, { event: { type: 'device_code', userCode: 'MOCK-USER', deviceAuthId: 'mock-secret-device', verificationUri: 'https://example.test' } }));
  assert.match(html, /MOCK-USER/); assert.doesNotMatch(html, /mock-secret-device/);
});

test('passwordless SSR disables account controls without weakening chat', async () => {
  const html = await renderUi(h(ui.ProviderAccounts, {}));
  assert.match(html, /无密码局域网与 Bearer/); assert.doesNotMatch(html, /<button/);
  assert.match(html, /订阅账号/);
  assert.match(html, /不覆盖下方 API Key/);
  // 无密码或 Bearer 模式下整块订阅选择器与按钮均不渲染，不出现半个死入口。
  assert.doesNotMatch(html, /选择要连接的订阅或 OAuth 账号/);
  assert.doesNotMatch(html, /连接订阅账号/);
});

test('unified subscription picker displays all OAuth/subscription providers without duplicating OpenAI API key', async () => {
  const fixture: { providerId: string; name?: string; modelCount?: number; credentialType?: 'oauth' | 'api_key'; methods: { type: 'oauth' | 'api_key'; name: string; isSubscription?: boolean }[] }[] = [
    { providerId: 'chatgpt-subscription', methods: [{ type: 'oauth', name: 'ChatGPT', isSubscription: true }] },
    { providerId: 'openai', name: 'OpenAI', methods: [{ type: 'api_key', name: 'OpenAI API key' }] },
    { providerId: 'deepseek', name: 'DeepSeek', methods: [{ type: 'api_key', name: 'DeepSeek API key' }] },
    { providerId: 'anthropic', name: 'Anthropic', modelCount: 18, methods: [{ type: 'api_key', name: 'Anthropic API key' }, { type: 'oauth', name: 'Anthropic (Claude Pro/Max)', isSubscription: true }] },
    { providerId: 'openai-codex', name: 'OpenAI Codex', modelCount: 8, credentialType: 'oauth', methods: [{ type: 'oauth', name: 'OpenAI (ChatGPT Plus/Pro)', isSubscription: true }] },
    { providerId: 'github-copilot', name: 'GitHub Copilot', modelCount: 27, credentialType: 'oauth', methods: [{ type: 'oauth', name: 'GitHub Copilot', isSubscription: true }] },
    { providerId: 'openrouter', name: 'OpenRouter', modelCount: 403, credentialType: 'api_key', methods: [{ type: 'api_key', name: 'OpenRouter key' }, { type: 'oauth', name: 'OpenRouter OAuth', isSubscription: false }] },
    { providerId: 'xai', name: 'xAI', modelCount: 4, methods: [{ type: 'oauth', name: 'xAI (Grok/X subscription)', isSubscription: true }] },
  ];

  assert.deepEqual(
    mod.oauthAuthProviders(fixture).map((provider: { providerId: string }) => provider.providerId),
    ['anthropic', 'openai-codex', 'github-copilot', 'xai', 'openrouter'],
    'only non-Direct OAuth/subscription providers appear in subscription grid; pure API-key providers stay out',
  );

  const html = await renderUi(h(ui.SubscriptionAuthGrid, { methods: fixture, directAvailable: true, directConnected: false, busy: false, onStart() {}, onLogout() {} }));
  assert.match(html, /aria-label="选择要连接的订阅或 OAuth 账号"/);
  assert.match(html, /ChatGPT 订阅（浏览器）/);
  for (const provider of ['anthropic', 'openai-codex', 'github-copilot', 'openrouter', 'xai']) {
    assert.match(html, new RegExp(provider));
  }
  assert.doesNotMatch(html, /deepseek/, 'API-key-only providers do not appear in OAuth picker');
  assert.match(html, /已连接/); assert.match(html, /API Key/);
  assert.match(html, /重连/); assert.match(html, /登录/); assert.match(html, /授权/); assert.match(html, /断开/);

  const busy = await renderUi(h(ui.SubscriptionAuthGrid, { methods: fixture, directAvailable: true, directConnected: true, busy: true, onStart() {}, onLogout() {} }));
  const buttons = busy.match(/<button/g) ?? [];
  assert.ok(buttons.length > 0);
  assert.equal((busy.match(/<button[^>]*disabled/g) ?? []).length, buttons.length, 'a running attempt disables every provider control');

  const source = readWebSource('features/settings/provider/ProviderAccounts');
  assert.match(source, /<SubscriptionAuthGrid/);
  assert.match(source, /oauthAuthProviders\(methods\)/);
  assert.match(source, /t\('prov\.acct\.footerDesc'\)/);
  assert.match(
    readWebSource('lib/i18n/locales/zh-Hans/settingsProviders.ts'),
    /取消不回滚凭据/,
    '简体目录保留这条口径',
  );
});

test('polling is visible-only and ProvidersTab orders subscriptions -> API key/custom -> visibility', () => {
  assert.equal(mod.authPollDelay(false, true), undefined); assert.equal(mod.authPollDelay(true, false), undefined);
  assert.equal(mod.authPollDelay(true, true), 1500);
  const providersSource = readWebSource('features/settings/ProvidersTab');
  assert.match(providersSource, /<ProviderAccounts onChanged={handleProviderSaved}/);
  assert.match(providersSource, /syncProviderCatalog/);
  assert(
    providersSource.indexOf('<ProviderAccounts') < providersSource.indexOf('<ModelVisibilitySettings'),
    'subscriptions and providers appear before chat model menu visibility settings',
  );
  assert.doesNotMatch(readWebSource('features/settings/lib/providerAuth'), /localStorage|sessionStorage|console\./);
});

test('HTTP client uses exact routes, JSON api helper and keepalive cancellation', async () => {
  const old = globalThis.fetch; const calls: { url: string; options: RequestInit }[] = [];
  globalThis.fetch = async (url: string | URL | Request, options?: RequestInit) => { calls.push({ url: String(url), options: options ?? {} }); return new Response(JSON.stringify({ id: 'test' })); };
  try {
    await mod.providerAuth.start('mock', 'oauth'); await mod.providerAuth.answer('a/b', 'step', 'mock'); await mod.providerAuth.cancel('a/b'); await mod.providerAuth.logout('mock');
    assert.deepEqual(calls.map((call) => call.url), ['/api/provider-auth/start', '/api/provider-auth/a%2Fb/answer', '/api/provider-auth/a%2Fb/cancel', '/api/provider-auth/logout']);
    assert.ok(calls.every((call) => call.options.method === 'POST'));
    assert.equal(calls[2].options.keepalive, true);
    assert.deepEqual(JSON.parse(String(calls[0].options.body)), { providerId: 'mock', type: 'oauth' });
  } finally { globalThis.fetch = old; }
});
