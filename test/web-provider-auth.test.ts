import { test } from 'node:test';
import assert from 'node:assert/strict';
import { h, importWeb, renderUi, readWebSource } from './helpers/web.js';

const mod = await importWeb('lib/providerAuth');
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
  assert.match(html, /type="password"/); assert.match(html, /autoComplete="off"/); assert.match(html, /<label[^>]+for=/);
  const select = await renderUi(h(ui.ProviderAuthPrompt, { step: { type: 'select', message: 'Choose', options: [{ id: 'browser', label: 'Browser' }] }, disabled: false, onAnswer() {} }));
  assert.match(select, /<legend>Choose/); assert.match(select, /<button/);
});

test('device verification displays only user code and safe verification URL', async () => {
  const html = await renderUi(h(ui.ProviderAuthEvent, { event: { type: 'device_code', userCode: 'MOCK-USER', deviceAuthId: 'mock-secret-device', verificationUri: 'https://example.test' } }));
  assert.match(html, /MOCK-USER/); assert.doesNotMatch(html, /mock-secret-device/);
});

test('passwordless SSR disables account controls without weakening chat', async () => {
  const html = await renderUi(h(ui.ProviderAccounts, {}));
  assert.match(html, /无密码局域网与 Bearer/); assert.doesNotMatch(html, /<button/);
  assert.match(html, /取消不回滚凭据/);
  assert.match(html, /ChatGPT 订阅/);
  assert.match(html, /不覆盖下方厂商的 API key/);
  assert.doesNotMatch(html, /Codex订阅|设备验证码登录|登出 openai/);
  // 通用授权折叠区只靠实例凭据管理账号，无密码或 Bearer 模式下不该出现半个死入口。
  assert.doesNotMatch(html, /其他厂商授权/);
  assert.doesNotMatch(html, /二选一|1455 端口必须/);
});

test('generic authorization list restores every non-card provider without repeating card entries', async () => {
  const fixture: { providerId: string; credentialType?: 'oauth' | 'api_key'; methods: { type: 'oauth' | 'api_key'; name: string }[] }[] = [
    { providerId: 'chatgpt-subscription', methods: [{ type: 'oauth', name: 'ChatGPT' }] },
    { providerId: 'openai', credentialType: 'api_key', methods: [{ type: 'api_key', name: 'OpenAI API key' }] },
    { providerId: 'openai-codex', credentialType: 'oauth', methods: [{ type: 'oauth', name: 'Codex device login' }] },
    { providerId: 'anthropic', methods: [{ type: 'oauth', name: 'Claude Pro/Max' }] },
    { providerId: 'github-copilot', credentialType: 'oauth', methods: [{ type: 'oauth', name: 'GitHub Copilot' }] },
    { providerId: 'openrouter', credentialType: 'api_key', methods: [{ type: 'api_key', name: 'OpenRouter key' }] },
    { providerId: 'xai', methods: [{ type: 'oauth', name: 'xAI account' }] },
  ];
  assert.deepEqual(mod.otherProviderMethods(fixture).map((provider: { providerId: string }) => provider.providerId),
    ['anthropic', 'github-copilot', 'openrouter', 'xai'], 'card-managed providers never repeat in the generic list');
  const html = await renderUi(h(ui.OtherProviderAuth, { methods: fixture, busy: false, onStart() {}, onLogout() {} }));
  assert.match(html, /aria-label="其他厂商授权"/);
  assert.match(html, /<details>/);
  for (const provider of ['anthropic', 'github-copilot', 'openrouter', 'xai']) assert.match(html, new RegExp(provider));
  // 同一授权不能有两个入口：openai / openai-codex / chatgpt-subscription 一律不出现（大小写都不行）。
  for (const hidden of ['openai', 'codex', 'chatgpt']) assert.doesNotMatch(html, new RegExp(hidden, 'i'));
  assert.match(html, /已连接（账号授权）/); assert.match(html, /已连接（API key）/); assert.match(html, /未连接/);
  assert.match(html, /账号登录/); assert.match(html, /登出/); assert.match(html, /凭据保存于当前实例/);
  const busy = await renderUi(h(ui.OtherProviderAuth, { methods: fixture, busy: true, onStart() {}, onLogout() {} }));
  const buttons = busy.match(/<button/g) ?? [];
  assert.ok(buttons.length > 0);
  assert.equal((busy.match(/<button[^>]*disabled/g) ?? []).length, buttons.length, 'a running attempt disables every provider control');
  const source = readWebSource('features/settings/provider/ProviderAccounts');
  assert.match(source, /<OtherProviderAuth methods=\{methods\}/, 'the ChatGPT card renders the generic authorization section');
  assert.match(source, /otherProviderMethods\(methods\)/, 'the generic section filters out card-managed providers');
});

test('polling is visible-only and section wired through existing provider settings', () => {
  assert.equal(mod.authPollDelay(false, true), undefined); assert.equal(mod.authPollDelay(true, false), undefined);
  assert.equal(mod.authPollDelay(true, true), 1500);
  const providersSource = readWebSource('features/settings/ProvidersTab');
  assert.match(providersSource, /<ProviderAccounts onChanged={handleProviderSaved}/);
  assert(providersSource.indexOf('<ModelVisibilitySettings') < providersSource.indexOf('<ProviderAccounts'), 'model-menu settings precede the single subscription card');
  assert.doesNotMatch(readWebSource('lib/providerAuth'), /localStorage|sessionStorage|console\./);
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
