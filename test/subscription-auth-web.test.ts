import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderAuthStatus } from '../src/contracts/provider-auth.js';
import { PROVIDER_AUTH_HEADER, PROVIDER_AUTH_PATH, SUBSCRIPTION_PROVIDER } from '../src/contracts/provider-auth.js';
import { h, importWeb, renderUi } from './helpers/web.js';

const { subscriptionAuth } = await importWeb('lib/api');
const { subscriptionErrorText } = await importWeb('features/settings/provider/useSubscriptionAuth');
const { SubscriptionAuthSection } = await importWeb('features/settings/provider/SubscriptionAuthSection');

const disconnected: ProviderAuthStatus = {
  provider: SUBSCRIPTION_PROVIDER, enabled: true, connection: 'disconnected',
  account: null, attempt: null, catalog: 'empty', models: [],
};

test('subscription requests use the session scope and send the callback only in the JSON body', async (t) => {
  const tokenlessCallback = 'http://127.0.0.1:47219/auth/callback?code=fixture&state=fixture';
  const signal = new AbortController().signal;
  const calls: [string, string, unknown][] = [];

  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get(PROVIDER_AUTH_HEADER), '1');
    assert.equal(headers.get('content-type'), 'application/json');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.signal, signal);
    assert.ok(input.startsWith(PROVIDER_AUTH_PATH));
    calls.push([init.method ?? 'GET', input.slice(PROVIDER_AUTH_PATH.length), init.body ? JSON.parse(String(init.body)) : null]);
    return Response.json(init.method === 'DELETE' && input === PROVIDER_AUTH_PATH
      ? { status: disconnected, revoked: false } : disconnected);
  });

  await subscriptionAuth.session(signal);
  await subscriptionAuth.status(signal);
  await subscriptionAuth.start(true, signal);
  await subscriptionAuth.callback('attempt/id', tokenlessCallback, signal);
  await subscriptionAuth.cancel('attempt/id', signal);
  await subscriptionAuth.refreshModels(signal);
  assert.deepEqual(await subscriptionAuth.disconnect(signal), { status: disconnected, revoked: false });
  assert.deepEqual(calls, [
    ['POST', '/session', null],
    ['GET', '', null],
    ['POST', '/attempts', { newAccount: true }],
    ['POST', '/attempts/attempt%2Fid/callback', { callbackUrl: tokenlessCallback }],
    ['DELETE', '/attempts/attempt%2Fid', null],
    ['POST', '/models', null],
    ['DELETE', '', null],
  ]);
});

test('subscription renders safe, distinct errors and mounts without launching authorization', async () => {
  assert.match(subscriptionErrorText('callback_invalid'), /回调地址无效/);
  assert.match(subscriptionErrorText('permission_missing'), /套餐使用权限/);
  assert.match(subscriptionErrorText('release_maintenance'), /维护/);
  assert.match(subscriptionErrorText('https://fixture.invalid/callback?secret=fixture'), /暂时无法连接/);
  assert.match(subscriptionErrorText('constructor'), /暂时无法连接/);
  const markup = await renderUi(h(SubscriptionAuthSection));
  assert.match(markup, /ChatGPT \/ Codex 订阅/);
  assert.match(markup, /正在读取授权状态/);
  assert.doesNotMatch(markup, /确认授权|打开 ChatGPT 登录页|输入 API Key/);
});
