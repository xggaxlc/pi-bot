import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { importWeb } from './helpers/web.js';

const { getAuthState, resetAuthState, probeAuthRequired } = await importWeb<
  typeof import('../web/src/lib/auth.js')
>('lib/auth');
const { answerWorkDecision } = await importWeb<typeof import('../web/src/lib/api/client.js')>(
  'lib/api/client',
);
const { submitSecretRequest } = await importWeb<typeof import('../web/src/lib/api/security-secrets.js')>(
  'lib/api/security-secrets',
);
const { submitExtCardAction } = await importWeb<typeof import('../web/src/lib/api/extensions.js')>(
  'lib/api/extensions',
);
const { scanEnvironment, probeEnvironment } = await importWeb<typeof import('../web/src/lib/api/environments-ssh.js')>(
  'lib/api/environments-ssh',
);

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  resetAuthState();
});

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('answerWorkDecision locks session on 401 unauthorized and ignores other failures', async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'nope', code: 'other' }, 401);
  await answerWorkDecision('w1', 'p1', { optionId: 'o1' });
  assert.equal(getAuthState().required, false);

  globalThis.fetch = async () => jsonResponse({ error: 'conflict' }, 409);
  await answerWorkDecision('w1', 'p1', { optionId: 'o1' });
  assert.equal(getAuthState().required, false);

  globalThis.fetch = async () => jsonResponse({ error: 'login required', code: 'unauthorized' }, 401);
  const res = await answerWorkDecision('w1', 'p1', { optionId: 'o1' });
  assert.equal(res.status, 401);
  assert.equal(getAuthState().required, true);
});

test('submitSecretRequest and submitExtCardAction lock session on 401 unauthorized', async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'bad secret' }, 400);
  await assert.rejects(() => submitSecretRequest('sr-1', { value: 'x' }));
  assert.equal(getAuthState().required, false);

  globalThis.fetch = async () => jsonResponse({ error: 'unauth', code: 'unauthorized' }, 401);
  await assert.rejects(() => submitSecretRequest('sr-1', { value: 'x' }));
  assert.equal(getAuthState().required, true);

  resetAuthState();
  globalThis.fetch = async () => jsonResponse({ error: 'unauth', code: 'unauthorized' }, 401);
  await assert.rejects(() => submitExtCardAction('ext-1', 'card-1', { actionId: 'ok' }));
  assert.equal(getAuthState().required, true);
});

test('scanEnvironment and probeEnvironment lock session on 401 unauthorized', async () => {
  globalThis.fetch = async () => jsonResponse({ error: 'unauth', code: 'unauthorized' }, 401);
  await assert.rejects(() => scanEnvironment('env-1'));
  assert.equal(getAuthState().required, true);

  resetAuthState();
  globalThis.fetch = async () => jsonResponse({ error: 'unauth', code: 'unauthorized' }, 401);
  const probed = await probeEnvironment('env-1');
  assert.equal(probed.ok, false);
  assert.equal(getAuthState().required, true);

  resetAuthState();
  globalThis.fetch = async () => jsonResponse({ error: 'ssh failed', code: 'ssh_error' }, 500);
  const other = await probeEnvironment('env-1');
  assert.equal(other.ok, false);
  assert.equal(getAuthState().required, false);
});

test('probeAuthRequired locks session only when auth is enabled and unauthenticated', async () => {
  assert.equal(await probeAuthRequired(async () => jsonResponse({ enabled: false, authenticated: true }, 200)), false);
  assert.equal(getAuthState().required, false);

  assert.equal(await probeAuthRequired(async () => jsonResponse({ enabled: true, authenticated: true }, 200)), false);
  assert.equal(getAuthState().required, false);

  assert.equal(
    await probeAuthRequired(async () => {
      throw new Error('offline');
    }),
    false,
  );
  assert.equal(getAuthState().required, false);

  assert.equal(await probeAuthRequired(async () => jsonResponse({ enabled: true, authenticated: false }, 200)), true);
  assert.equal(getAuthState().required, true);
});
