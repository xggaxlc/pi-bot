import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createSubscriptionBroker, SubscriptionBrokerClient } from '../src/runtime/subscription-broker.js';
import { ProviderAuth, ProviderAuthError } from '../src/runtime/provider-auth.js';

const issuer = 'https://auth.openai.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const rejected = (code: string) => (error: unknown) => error instanceof ProviderAuthError && error.code === code;

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(nonce: string, access: string, claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const token = `${encoded({ alg: 'RS256', kid: key.kid })}.${encoded({
    iss: issuer, aud: 'oaiapp_mock', exp: now + 3600, iat: now,
    sub: 'mock-subject', email: 'sample@example.test', email_verified: true,
    nonce, at_hash: createHash('sha256').update(access).digest().subarray(0, 16).toString('base64url'),
    ...claims,
  })}`;
  return `${token}.${sign('RSA-SHA256', Buffer.from(token), privateKey).toString('base64url')}`;
}

function fixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-subscription-'));
  const dir = path.join(parent, 'provider-auth');
  const state = {
    nonce: '', challenge: '', callback: '', requests: 0, refreshes: 0, expiresIn: 3600,
    claims: {} as Record<string, unknown>, catalogFails: false, revoked: false,
    refreshResponse: 200, missingScope: false, lastRefreshToken: null as string | null,
    pauseExchange: undefined as Promise<void> | undefined,
  };
  const fakeFetch: typeof fetch = async (url, init) => {
    if (url === `${issuer}/api/accounts/oauth/token`) {
      const form = init?.body as URLSearchParams;
      assert.equal(form.get('resource'), 'https://api.openai.com/v1');
      assert.equal(form.get('client_id'), 'oaiapp_mock');
      if (form.get('grant_type') === 'authorization_code') {
        state.requests++;
        assert.equal(form.get('redirect_uri'), state.callback);
        assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), state.challenge);
        await state.pauseExchange;
        init?.signal?.throwIfAborted();
        return Response.json({
          id_token: idToken(state.nonce, 'TEST_ACCESS', state.claims), access_token: 'TEST_ACCESS',
          refresh_token: 'TEST_REFRESH', expires_in: state.expiresIn, token_type: 'Bearer',
          scope: state.missingScope ? 'openid' : 'openid chatgpt.tokens.use.direct resource.invoke',
        });
      }
      state.refreshes++;
      state.lastRefreshToken = form.get('refresh_token');
      if (state.refreshResponse !== 200) return Response.json({ error: 'invalid_grant' }, { status: state.refreshResponse });
      return Response.json({
        access_token: 'TEST_ROTATED_ACCESS', refresh_token: 'TEST_ROTATED_REFRESH',
        expires_in: 3600, token_type: 'Bearer',
      });
    }
    if (url === `${issuer}/.well-known/jwks.json`) return Response.json({ keys: [key] });
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({ revocation_endpoint: `${issuer}/mock-revoke` });
    }
    if (url === `${issuer}/mock-revoke`) {
      const form = init?.body as URLSearchParams;
      assert.equal(form.get('token_type_hint'), 'refresh_token');
      state.revoked = true;
      return new Response();
    }
    if (url === 'https://api.openai.com/v1/responses') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer TEST_ROTATED_ACCESS');
      return new Response('data: {"type":"response.completed"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    assert.equal(url, 'https://api.openai.com/v1/models');
    assert.match(new Headers(init?.headers).get('authorization') ?? '', /^Bearer TEST_(?:ROTATED_)?ACCESS$/);
    if (state.catalogFails) return Response.json({ error: 'TEST_ACCESS unsafe error body' }, { status: 502 });
    return Response.json({ models: [
      { slug: 'accessible-model', display_name: 'Account model', visibility: 'list' },
      { slug: 'hidden-model', display_name: 'Hidden model', visibility: 'hidden' },
      { slug: 'explicit-visible', display_name: 'Other model', visibility: 'list' },
    ] });
  };
  const services: ProviderAuth[] = [];
  const service = (options: ConstructorParameters<typeof ProviderAuth>[1] = {}) => {
    const created = new ProviderAuth(dir, { fetch: fakeFetch, callbackPort: 0, ...options });
    services.push(created);
    return created;
  };
  const start = async (auth: Pick<ProviderAuth, 'start' | 'callback'>, owner = 'browser', newAccount = false) => {
    const attempt = (await auth.start(owner, newAccount)).attempt!;
    const authorize = new URL(attempt.authorizationUrl!);
    const redirect = authorize.searchParams.get('redirect_uri')!;
    state.challenge = authorize.searchParams.get('code_challenge')!;
    state.nonce = authorize.searchParams.get('nonce')!;
    state.callback = redirect;
    const result = new URL(redirect);
    result.searchParams.set('state', authorize.searchParams.get('state')!);
    result.searchParams.set('code', 'TEST_CALLBACK_CODE');
    result.searchParams.set('client_id', 'oaiapp_mock');
    return { attempt, authorize, result, complete: () => auth.callback(owner, attempt.id, result.href) };
  };
  return {
    dir, state, service, start,
    stop: async () => {
      for (const auth of services) await auth.stop();
      fs.rmSync(parent, { recursive: true, force: true });
    },
  };
}

test('manual loopback callback is session-bound and one-time; only the nonsecret host ID survives restart', async (t) => {
  const f = fixture();
  t.after(f.stop);
  const auth = f.service();
  const run = await f.start(auth);
  assert.equal(run.authorize.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(run.authorize.searchParams.get('agent_name_hint'), 'GEM-Bot');
  assert.match(run.authorize.searchParams.get('ext_agent_host_id')!, /^urn:uuid:/);
  assert.match(run.attempt.callbackBase!, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  const localCallback = await fetch(run.result);
  assert.equal(localCallback.status, 200);
  assert.doesNotMatch(await localCallback.text(), /TEST_CALLBACK_CODE/);
  assert.equal(f.state.requests, 0);
  assert.equal(auth.status('other').attempt, null);
  await assert.rejects(auth.callback('other', run.attempt.id, run.result.href), rejected('attempt_missing'));
  assert.throws(() => auth.cancel('other', run.attempt.id), rejected('attempt_missing'));
  const bad = new URL(run.result);
  bad.searchParams.set('state', 'wrong');
  await assert.rejects(auth.callback('browser', run.attempt.id, bad.href), rejected('callback_invalid'));
  bad.searchParams.set('error', 'access_denied');
  await assert.rejects(auth.callback('browser', run.attempt.id, bad.href), rejected('callback_invalid'));
  await assert.rejects(auth.callback('browser', run.attempt.id, 'https://evil.test/auth/callback'), rejected('callback_invalid'));
  assert.equal(f.state.requests, 0);

  const connected = await run.complete();
  assert.equal(connected.connection, 'connected');
  assert.equal(connected.account, 's•••@e•••');
  assert.equal(connected.attempt, null);
  assert.deepEqual(connected.models.map((m) => m.id), ['accessible-model', 'explicit-visible']);
  assert.doesNotMatch(JSON.stringify(connected), /TEST_|mock-subject|oaiapp_mock|sample@/);
  await assert.rejects(run.complete(), rejected('attempt_missing'));
  assert.equal(f.state.requests, 1);
  const hostFile = path.join(f.dir, 'chatgpt-subscription-host-id');
  assert.equal(fs.statSync(hostFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(f.dir), ['chatgpt-subscription-host-id']);
  assert.equal(fs.readFileSync(hostFile, 'utf8').trim(), run.authorize.searchParams.get('ext_agent_host_id'));

  const pending = await f.start(auth);
  assert.equal(pending.authorize.searchParams.get('client_id'), 'oaiapp_mock');
  assert.equal(pending.authorize.searchParams.get('agent_name_hint'), null);
  assert.equal(pending.authorize.searchParams.get('ext_agent_host_id'), run.authorize.searchParams.get('ext_agent_host_id'));
  await auth.stop();
  await assert.rejects(fetch(pending.attempt.callbackBase!));
  const restarted = f.service();
  assert.equal(restarted.status('browser').connection, 'disconnected');
  assert.equal(restarted.status('browser').attempt, null);
  await assert.rejects(restarted.modelToken(), rejected('reauthorization_required'));
  await assert.rejects(restarted.callback('browser', pending.attempt.id, pending.result.href), rejected('attempt_missing'));
  const newAttempt = await f.start(restarted);
  assert.equal(newAttempt.authorize.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(newAttempt.authorize.searchParams.get('ext_agent_host_id'), run.authorize.searchParams.get('ext_agent_host_id'));
});

test('expired, declined and failed reauthorization preserve the previous connection', async (t) => {
  const f = fixture();
  t.after(f.stop);
  let clock = Date.now();
  const auth = f.service({ now: () => clock, attemptMs: 1000 });
  await (await f.start(auth)).complete();
  const cancelled = await f.start(auth);
  assert.equal(auth.cancel('browser', cancelled.attempt.id).connection, 'connected');
  await assert.rejects(cancelled.complete(), rejected('attempt_missing'));

  const expired = await f.start(auth);
  clock += 1100;
  assert.equal(auth.status('browser').attempt?.error, 'attempt_expired');
  await assert.rejects(expired.complete(), rejected('attempt_expired'));
  await assert.rejects(fetch(expired.attempt.callbackBase!));

  const declined = await f.start(auth);
  declined.result.searchParams.set('error', 'access_denied');
  await assert.rejects(declined.complete(), rejected('consent_denied'));

  f.state.claims = { sub: 'invalid-returning-sub' };
  await assert.rejects((await f.start(auth)).complete(), rejected('identity_invalid'));
  f.state.claims = { aud: 'oaiapp_wrong' };
  await assert.rejects((await f.start(auth, 'browser', true)).complete(), rejected('identity_invalid'));
  f.state.claims = { nonce: 'invalid-nonce' };
  await assert.rejects((await f.start(auth)).complete(), rejected('identity_invalid'));
  f.state.claims = {};
  f.state.missingScope = true;
  await assert.rejects((await f.start(auth)).complete(), rejected('permission_missing'));

  assert.equal(auth.status('browser').connection, 'connected');
  assert.equal(await auth.modelToken(), 'TEST_ACCESS');
  const disconnected = await auth.disconnect('browser');
  assert.equal(disconnected.status.connection, 'disconnected');
  assert.equal(disconnected.revoked, true);
  assert.equal(f.state.revoked, true);
  await assert.rejects(auth.modelToken(), rejected('reauthorization_required'));
});

test('directory retry and refresh single-flight rotate credentials once without writing tokens', async (t) => {
  const f = fixture();
  t.after(f.stop);
  f.state.catalogFails = true;
  f.state.expiresIn = 30;
  const auth = f.service();
  const result = await (await f.start(auth)).complete();
  assert.equal(result.connection, 'connected');
  assert.equal(result.catalog, 'unavailable');
  assert.deepEqual(result.models, []);
  const tokens = await Promise.all(Array.from({ length: 5 }, () => auth.modelToken()));
  assert.deepEqual(new Set(tokens), new Set(['TEST_ROTATED_ACCESS']));
  assert.equal(f.state.refreshes, 1);
  assert.equal(f.state.lastRefreshToken, 'TEST_REFRESH');
  f.state.catalogFails = false;
  assert.equal((await auth.refreshCatalog('browser')).catalog, 'available');
  await auth.stop();
  const restarted = f.service();
  await assert.rejects(restarted.modelToken(), rejected('reauthorization_required'));
  assert.equal(f.state.refreshes, 1);
  assert.deepEqual(restarted.availableModels, []);
});

test('a revoked grant is marked for reauthorization and does not retry rotating tokens', async (t) => {
  const f = fixture();
  t.after(f.stop);
  const auth = f.service();
  f.state.expiresIn = 30;
  await (await f.start(auth)).complete();
  f.state.refreshResponse = 400;
  await assert.rejects(auth.modelToken(), rejected('reauthorization_required'));
  await assert.rejects(auth.modelToken(), rejected('reauthorization_required'));
  assert.equal(f.state.refreshes, 1);
  assert.equal(auth.status('browser').connection, 'reauthorization_required');
  assert.deepEqual(auth.availableModels, []);
  await auth.stop();
  assert.equal(f.service().status('browser').connection, 'disconnected');
});

test('stopping cancels a pending exchange and clears the active account', async (t) => {
  const f = fixture();
  t.after(f.stop);
  const auth = f.service();
  await (await f.start(auth)).complete();
  const waiting = await f.start(auth);
  let finish!: () => void;
  f.state.pauseExchange = new Promise<void>((resolve) => { finish = resolve; });
  const exchange = assert.rejects(waiting.complete(), rejected('release_maintenance'));
  while (f.state.requests < 2) await new Promise<void>((resolve) => setImmediate(resolve));
  const stop = auth.stop();
  finish();
  await Promise.all([exchange, stop]);
  assert.equal(auth.status('browser').connection, 'disconnected');
  await assert.rejects(auth.start('browser'), rejected('release_maintenance'));
});

test('an occupied callback port is reported and the occupying listener remains up', async (t) => {
  const f = fixture();
  t.after(f.stop);
  const other = createServer((_request, response) => response.end('still here'));
  t.after(() => other.close());
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const port = (other.address() as { port: number }).port;
  const auth = f.service({ callbackPort: port });
  await assert.rejects(auth.start('browser'), rejected('port_unavailable'));
  assert.equal((await fetch(`http://127.0.0.1:${port}`)).status, 200);
  assert.equal(auth.status('browser').attempt, null);
});

test('independent broker restores the grant and rotates it across service restarts', async (t) => {
  const fixtureAuth = fixture();
  t.after(fixtureAuth.stop);
  fixtureAuth.state.expiresIn = 30;
  const filename = path.join(fixtureAuth.dir, 'connection.json');
  const socket = path.join(path.dirname(fixtureAuth.dir), 'broker.sock');

  async function startBroker() {
    const auth = fixtureAuth.service({ persistent: true });
    const broker = createSubscriptionBroker(auth);
    broker.listen(socket);
    await once(broker, 'listening');
    const client = new SubscriptionBrokerClient(socket);
    t.after(() => client.stop());
    t.after(() => { broker.close(); broker.closeAllConnections(); });
    await client.initialize();
    return { client, auth, close: async () => {
      await client.stop();
      broker.close();
      broker.closeAllConnections();
      await once(broker, 'close');
      await auth.stop();
    } };
  }

  const first = await startBroker();
  const connected = await (await fixtureAuth.start(first.client)).complete();
  assert.equal(connected.connection, 'connected');
  assert.doesNotMatch(JSON.stringify(await first.client.status('browser')), /TEST_ACCESS|TEST_REFRESH/);
  assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
  await first.close();

  const second = await startBroker();
  assert.equal(second.client.connected, true);
  assert.equal(second.client.availableModels[0]?.id, 'accessible-model');
  const body = JSON.stringify({ model: 'accessible-model', input: [], store: false, stream: true });
  const response = await second.client.requestResponses(body);
  assert.match(await response.text(), /response.completed/);
  assert.equal(fixtureAuth.state.requests, 1);
  assert.equal(fixtureAuth.state.refreshes, 1);
  assert.match(fs.readFileSync(filename, 'utf8'), /TEST_ROTATED_REFRESH/);
  await second.close();

  const third = await startBroker();
  assert.equal(third.client.connected, true);
  assert.match(await (await third.client.requestResponses(body)).text(), /response.completed/);
  assert.equal(fixtureAuth.state.refreshes, 1);
  assert.equal((await third.client.disconnect('browser')).status.connection, 'disconnected');
  assert.doesNotMatch(fs.readFileSync(filename, 'utf8'), /TEST_ROTATED_REFRESH|TEST_ROTATED_ACCESS/);
  await third.close();
  const fourth = await startBroker();
  assert.equal(fourth.client.connected, false);
  await fourth.close();
});
