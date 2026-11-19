import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mcp-google-offline-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const mcpConfigPath = path.join(testDir, 'mcp.json');
const CALLBACK_URL = 'https://example.com/oauth/callback';
const GOOGLE_AUTH_URL =
  'https://accounts.google.com/o/oauth2/v2/auth?client_id=pi-bot.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fexample.com%2Foauth%2Fcallback&response_type=code&scope=openid%20email&state=state-123&code_challenge=abc123&code_challenge_method=S256';
const OTHER_AUTH_URL =
  'https://auth.example.com/authorize?client_id=plain-client&redirect_uri=https%3A%2F%2Fexample.com%2Foauth%2Fcallback&response_type=code&state=state-123&code_challenge=abc123&code_challenge_method=S256';

fs.writeFileSync(
  mcpConfigPath,
  JSON.stringify(
    {
      mcpServers: {
        colab: {
          url: 'https://colaboratory.googleapis.com/mcp',
          oauth: { clientId: 'pi-bot-test-client', callbackUrl: CALLBACK_URL },
        },
      },
    },
    null,
    2,
  ),
  { mode: 0o600 },
);

const { McpOAuthFlowManager, withGoogleOfflineAccess } = await import('../src/runtime/mcp-oauth.js');

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('withGoogleOfflineAccess adds access_type=offline and prompt=consent for Google', () => {
  const before = new URL(GOOGLE_AUTH_URL);
  const raw = withGoogleOfflineAccess(GOOGLE_AUTH_URL);
  const patched = new URL(raw);
  assert.equal(patched.hostname, 'accounts.google.com');
  assert.equal(patched.searchParams.get('access_type'), 'offline');
  assert.equal(patched.searchParams.get('prompt'), 'consent');
  for (const key of [
    'client_id',
    'redirect_uri',
    'response_type',
    'scope',
    'state',
    'code_challenge',
    'code_challenge_method',
  ]) {
    assert.equal(patched.searchParams.get(key), before.searchParams.get(key), `${key} must survive`);
  }
  assert.ok(raw.includes('client_id=pi-bot.apps.googleusercontent.com'));
  assert.ok(raw.includes('redirect_uri=https%3A%2F%2Fexample.com%2Foauth%2Fcallback'));
});

test('withGoogleOfflineAccess leaves non-Google authorization URLs untouched', () => {
  assert.equal(withGoogleOfflineAccess(OTHER_AUTH_URL), OTHER_AUTH_URL);
  // lookalike host must not be treated as Google
  const lookalike = OTHER_AUTH_URL.replace('https://auth.example.com', 'https://accounts.google.com.evil.test');
  assert.equal(withGoogleOfflineAccess(lookalike), lookalike);
});

test('withGoogleOfflineAccess returns malformed URLs as-is', () => {
  assert.equal(withGoogleOfflineAccess('not a url'), 'not a url');
  assert.equal(withGoogleOfflineAccess(''), '');
});

test('startSignIn hands out and stores the Google authorization URL with offline access', async () => {
  let startCalls = 0;
  const manager = new McpOAuthFlowManager({
    startMcpSignIn: async () => {
      startCalls += 1;
      return {
        kind: 'redirect' as const,
        authorizationUrl: GOOGLE_AUTH_URL,
        redirectUrl: CALLBACK_URL,
        state: 'state-123',
      };
    },
    listenForLoopbackSignIn: async () => {
      throw new Error('the configured callbackUrl must keep the loopback listener out of this test');
    },
    reconnectServer: async () => {
      throw new Error('a pending sign-in must not reconnect the server');
    },
  });

  try {
    const result = await manager.startSignIn('colab', mcpConfigPath);
    assert.equal(startCalls, 1);
    assert.equal(result.status, 'pending');
    if (result.status !== 'pending') throw new Error('unreachable');

    const expected = withGoogleOfflineAccess(GOOGLE_AUTH_URL);
    assert.match(expected, /access_type=offline/);
    assert.match(expected, /prompt=consent/);

    // URL returned to the browser
    assert.equal(result.authorizationUrl, expected);
    assert.equal(new URL(result.authorizationUrl).hostname, 'accounts.google.com');

    // URL stored on the attempt (used for the code exchange, surfaced by the API view)
    const view = manager.getAttempt('colab', result.attemptId);
    assert.ok(view, 'attempt must exist');
    assert.equal(view.status, 'pending');
    if (view.status !== 'pending') throw new Error('unreachable');
    assert.equal(view.authorizationUrl, expected);
    assert.equal(view.redirectUrl, CALLBACK_URL);

    // redirect_uri / state / PKCE params survive verbatim
    const stored = new URL(view.authorizationUrl);
    assert.equal(stored.searchParams.get('redirect_uri'), CALLBACK_URL);
    assert.equal(stored.searchParams.get('state'), 'state-123');
    assert.equal(stored.searchParams.get('code_challenge'), 'abc123');
    assert.equal(stored.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(stored.searchParams.get('client_id'), 'pi-bot.apps.googleusercontent.com');
  } finally {
    manager.closeAll();
  }
});

test('startSignIn leaves non-Google authorization URLs untouched', async () => {
  const manager = new McpOAuthFlowManager({
    startMcpSignIn: async () => ({
      kind: 'redirect' as const,
      authorizationUrl: OTHER_AUTH_URL,
      redirectUrl: CALLBACK_URL,
      state: 'state-123',
    }),
    listenForLoopbackSignIn: async () => {
      throw new Error('the configured callbackUrl must keep the loopback listener out of this test');
    },
    reconnectServer: async () => {
      throw new Error('a pending sign-in must not reconnect the server');
    },
  });

  try {
    const result = await manager.startSignIn('colab', mcpConfigPath);
    if (result.status !== 'pending') throw new Error('unreachable');
    assert.equal(result.authorizationUrl, OTHER_AUTH_URL);
    const view = manager.getAttempt('colab', result.attemptId);
    assert.ok(view);
    if (view.status !== 'pending') throw new Error('unreachable');
    assert.equal(view.authorizationUrl, OTHER_AUTH_URL);
  } finally {
    manager.closeAll();
  }
});
