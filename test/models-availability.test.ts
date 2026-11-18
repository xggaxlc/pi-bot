import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createProvider } from '@earendil-works/pi-ai';
import { CredentialSynchronizationError, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuthInteractionBridge } from '../src/runtime/auth-interaction.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'availability-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_MODELS_PATH = path.join(root, 'models.json');
process.env.PI_OFFLINE = '1';
const { AuthOperationError, ModelManager } = await import('../src/runtime/models.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('real runtime: explicit keyless catalog plus stored OAuth snapshot, refresh failure and reload ordering', async (t) => {
  const config = JSON.stringify({ providers: { local: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'local-model' }],
  } } });
  fs.writeFileSync(process.env.PI_MODELS_PATH!, config);
  const create = ModelRuntime.create.bind(ModelRuntime);
  const createMock = t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const runtime = await create(options);
    runtime.registerNativeProvider(createProvider({
      id: 'mock-subscription',
      models: [{ id: 'mock-chat', name: 'Mock Chat', api: 'openai-completions', provider: 'mock-subscription',
        reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      api: {
        stream() { throw new Error('Unexpected inference'); },
        streamSimple() { throw new Error('Unexpected inference'); },
      },
      auth: { oauth: {
        name: 'Mock', isSubscription: true,
        async login() { return { type: 'oauth', access: 'mock-access', refresh: 'mock-refresh', expires: Date.now() + 3600000 }; },
        async refresh() { throw new Error('Unexpected network refresh'); },
        async toAuth(credential) { return { apiKey: credential.access }; },
      } },
    }));
    return runtime;
  });
  const manager = new ModelManager();
  await manager.init();
  const ids = () => manager.list().map(m => m.id);
  assert.deepEqual(ids(), ['local-model']);
  const bridge = new AuthInteractionBridge();
  await manager.models.login('mock-subscription', 'oauth', bridge);
  assert.deepEqual(ids(), ['local-model'], 'readers retain snapshot until explicit refresh');
  await manager.refreshAvailability();
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  const returned = manager.list();
  returned.pop();
  assert.equal(manager.list().length, 2, 'caller cannot mutate snapshot');

  fs.unlinkSync(process.env.PI_MODELS_PATH!);
  assert.deepEqual(ids(), ['mock-chat'], 'missing config does not hide deliberately authenticated extras');
  fs.writeFileSync(process.env.PI_MODELS_PATH!, config);

  const version = manager.catalogVersion;
  const runtime = manager.models;
  const original = runtime.getAvailable.bind(runtime);
  const failure = t.mock.method(runtime, 'getAvailable', async () => { throw new Error('mock availability failure'); });
  await assert.rejects(manager.refreshAvailability(), /mock availability failure/);
  assert.equal(manager.catalogVersion, version);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  failure.mock.restore();

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = t.mock.method(runtime, 'getAvailable', async (...args: Parameters<typeof runtime.getAvailable>) => {
    await gate;
    return original(...args);
  });
  // Park the queue instead of watching it finish: with the earlier refresh still blocked, reload must
  // have done nothing yet. "It eventually finished" stays green when `updates.then(operation)` is dropped,
  // a create count and a published runtime do not.
  const drainQueue = async () => {
    for (let i = 0; i < 25; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const createsBeforeReload = createMock.mock.callCount();
  const refresh = manager.refreshAvailability();
  const reload = manager.reload();
  await drainQueue();
  assert.equal(
    createMock.mock.callCount(),
    createsBeforeReload,
    'reload must not build a runtime while an earlier refresh is still in flight',
  );
  assert.equal(
    manager.models,
    runtime,
    'reload must not publish its runtime while an earlier refresh is still in flight',
  );
  assert.equal(manager.catalogVersion, version, 'a refresh parked on the queue publishes no catalog version');
  release();
  await Promise.all([refresh, reload]);
  blocked.mock.restore();
  assert.equal(
    createMock.mock.callCount(),
    createsBeforeReload + 2,
    'the queued reload builds the base and isolated direct runtimes only after earlier refresh settles',
  );
  assert.notEqual(manager.models, runtime);
  assert.equal(manager.catalogVersion, version + 2);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  const stable = manager.models;
  const stableVersion = manager.catalogVersion;
  const failedCandidate = t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const candidate = await create(options);
    t.mock.method(candidate, 'listCredentials', async () => { throw new Error('mock candidate failure'); });
    return candidate;
  });
  await assert.rejects(manager.reload(), /mock candidate failure/);
  assert.equal(manager.models, stable);
  assert.equal(manager.catalogVersion, stableVersion);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  failedCandidate.mock.restore();
  await manager.models.logout('mock-subscription');
  assert.equal(manager.list().length, 2);
  await manager.refreshAvailability();
  assert.deepEqual(ids(), ['local-model']);
  assert.equal(fs.readFileSync(process.env.PI_MODELS_PATH!, 'utf8'), config);
  bridge.close();
});

/** Everything an error chain could serialize: own props, name/message/stack, and the cause/errors links. */
function dumpError(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value !== 'object' || value === null || seen.has(value)) return '';
  seen.add(value);
  const record = value as Record<string, unknown>;
  const parts = [JSON.stringify(record)];
  if (value instanceof Error) parts.push(value.name, value.message, value.stack ?? '');
  for (const key of Object.keys(record)) parts.push(dumpError(record[key], seen));
  parts.push(dumpError(record.cause, seen));
  return parts.join('\n');
}

test('credential failure keeps the primary error and the auth.json warning, and never carries a credential', async (t) => {
  const config = JSON.stringify({ providers: { local: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'local-model' }],
  } } });
  fs.writeFileSync(process.env.PI_MODELS_PATH!, config);
  // Start from an empty credential store so this test does not depend on what an earlier one left behind.
  fs.rmSync(path.join(process.env.PI_BOT_DATA!, 'model-runtime'), { recursive: true, force: true });
  const secret = {
    type: 'oauth' as const, access: 'AUDIT_ACCESS_SECRET', refresh: 'AUDIT_REFRESH_SECRET',
    expires: Date.now() + 3600000,
  };
  const create = ModelRuntime.create.bind(ModelRuntime);
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const runtime = await create(options);
    runtime.registerNativeProvider(createProvider({
      id: 'mock-audit',
      models: [{ id: 'mock-audit-chat', name: 'Mock Audit', api: 'openai-completions', provider: 'mock-audit',
        reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      api: {
        stream() { throw new Error('Unexpected inference'); },
        streamSimple() { throw new Error('Unexpected inference'); },
      },
      auth: { oauth: {
        name: 'Mock Audit', isSubscription: true,
        async login() { return secret; },
        async refresh() { throw new Error('Unexpected network refresh'); },
        async toAuth(credential) { return { apiKey: credential.access }; },
      } },
    }));
    return runtime;
  });
  const manager = new ModelManager();
  await manager.init();
  const ids = () => manager.list().map(m => m.id);
  const bridge = new AuthInteractionBridge();
  assert.deepEqual(ids(), ['local-model']);

  // The runtime commits the credential and then fails to synchronize its own snapshot. That error is the only
  // hint that auth.json may already hold a credential, so a second failure must not replace it.
  const runtime = manager.models;
  const commitFailure = new CredentialSynchronizationError('mock-audit', 'login', secret, {
    cause: new Error('AUDIT_RUNTIME_SNAPSHOT_FAILURE'),
  });
  const commit = t.mock.method(runtime, 'login', async () => { throw commitFailure; });
  const brokenCatalog = t.mock.method(runtime, 'listCredentials', async () => {
    throw new Error('AUDIT_LOGIN_SYNC_FAILURE');
  });
  const loginVersion = manager.catalogVersion;
  const loginFailure: unknown = await manager.login('mock-audit', 'oauth', bridge)
    .then(() => undefined, (error: unknown) => error);
  assert.ok(loginFailure instanceof AuthOperationError);
  assert.equal(loginFailure.operation, 'login');
  assert.equal(loginFailure.providerId, 'mock-audit');
  assert.equal(loginFailure.credentialCommitted, true);
  assert.equal(loginFailure.credentialWriteFailed, false);
  assert.equal(loginFailure.catalogSyncFailed, true);
  assert.match(loginFailure.message, /Credential login committed for mock-audit/);
  assert.match(loginFailure.message, /AUDIT_LOGIN_SYNC_FAILURE/);
  assert.match(loginFailure.message, /凭据可能已写入，需要人工核对实例 auth\.json/);
  assert.equal(manager.catalogVersion, loginVersion + 1, 'a failed synchronization still bumps the catalog');
  const loginCause = loginFailure.cause as Error & { providerId?: string };
  assert.equal(loginCause.name, 'CredentialSynchronizationError', 'the primary error stays reachable as cause');
  assert.equal(loginCause.providerId, 'mock-audit');
  const loginDump = dumpError(loginFailure);
  assert.doesNotMatch(loginDump, /AUDIT_ACCESS_SECRET|AUDIT_REFRESH_SECRET/);
  assert.doesNotMatch(loginDump, /"credential"/, 'no credential field anywhere in the error chain');
  commit.mock.restore();
  brokenCatalog.mock.restore();

  // A plain provider rejection arrives with its own message, and without a credential warning it cannot back up.
  const rejected = t.mock.method(runtime, 'login', async () => { throw new Error('AUDIT_PROVIDER_REJECTED'); });
  const plainVersion = manager.catalogVersion;
  const plain: unknown = await manager.login('mock-audit', 'oauth', bridge)
    .then(() => undefined, (error: unknown) => error);
  assert.ok(plain instanceof AuthOperationError);
  assert.equal(plain.credentialWriteFailed, true);
  assert.equal(plain.credentialCommitted, false);
  assert.equal(plain.catalogSyncFailed, false);
  assert.match(plain.message, /登录失败：AUDIT_PROVIDER_REJECTED/);
  assert.doesNotMatch(plain.message, /凭据可能已写入/);
  assert.equal(manager.catalogVersion, plainVersion + 1);
  rejected.mock.restore();

  // Logout commits the removal and then fails to synchronize: the authenticated extras must still be dropped,
  // the version bumped, and the credential of the SDK error shape must not come out (the SDK passes undefined
  // for logout today; injecting one proves the boundary does not depend on that).
  await manager.login('mock-audit', 'oauth', bridge);
  assert.deepEqual(ids(), ['local-model', 'mock-audit-chat']);
  const logoutVersion = manager.catalogVersion;
  const logoutCommit = t.mock.method(runtime, 'logout', async () => {
    throw new CredentialSynchronizationError('mock-audit', 'logout', secret, {
      cause: new Error('AUDIT_LOGOUT_COMMIT_FAILURE'),
    });
  });
  const brokenAvailability = t.mock.method(runtime, 'getAvailable', async () => {
    throw new Error('AUDIT_LOGOUT_SYNC_FAILURE');
  });
  const logoutFailure: unknown = await manager.logout('mock-audit')
    .then(() => undefined, (error: unknown) => error);
  assert.ok(logoutFailure instanceof AuthOperationError);
  assert.equal(logoutFailure.operation, 'logout');
  assert.equal(logoutFailure.providerId, 'mock-audit');
  assert.equal(logoutFailure.credentialCommitted, true);
  assert.equal(logoutFailure.catalogSyncFailed, true);
  assert.match(logoutFailure.message, /Credential logout committed for mock-audit/);
  assert.match(logoutFailure.message, /AUDIT_LOGOUT_SYNC_FAILURE/);
  assert.match(logoutFailure.message, /需要人工核对/);
  assert.deepEqual(ids(), ['local-model'], 'a failed logout synchronization drops the authenticated extras');
  assert.equal(manager.catalogVersion, logoutVersion + 1);
  assert.doesNotMatch(dumpError(logoutFailure), /AUDIT_ACCESS_SECRET|AUDIT_REFRESH_SECRET|"credential"/);
  logoutCommit.mock.restore();
  brokenAvailability.mock.restore();
  bridge.close();
});
