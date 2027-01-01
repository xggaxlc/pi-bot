/**
 * Issue #1192 verification:
 * One-time idempotent migration from legacy v0.48.x core `bot.db` webhook tables
 * (`webhook_endpoints`, `webhook_events`) and `<PI_BOT_DATA>/webhook-secrets.json`
 * into the built-in `webhooks` kernel plugin (`webhooks.db` + `secrets/plugins/webhooks.json`).
 */
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-wh-mig-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-wh-mig-data-'));
const extraDirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
};

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';
delete process.env.PI_BOT_PASSWORD;

const LEGACY_BOT_ID = 'legacy-wh-bot';
const LEGACY_EP_ENABLED_ID = 'wh_legacy_gh1';
const LEGACY_EP_DISABLED_ID = 'wh_legacy_off';
const LEGACY_SECRET_ENABLED = 'whsec_legacy_github_secret_0123456789';
const LEGACY_SECRET_DISABLED = 'whsec_legacy_disabled_secret_9876543210';
const LEGACY_EVENT_PENDING_ID = 'whev_legacy_pending_1';
const LEGACY_EVENT_PROCESSED_ID = 'whev_legacy_done_1';
const LEGACY_EVENT_PROCESSING_ID = 'whev_legacy_inflight_1';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSig(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function createLegacyWebhookTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'generic',
      secret_hash TEXT NOT NULL,
      secret_prefix TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_event_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_bot ON webhook_endpoints(bot_id, created_at);

    CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_event_id TEXT,
      event_type TEXT NOT NULL DEFAULT '',
      headers_json TEXT NOT NULL DEFAULT '{}',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      batch_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      processed_at INTEGER,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_events_dedup
      ON webhook_events(bot_id, source, external_event_id)
      WHERE external_event_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
      ON webhook_events(bot_id, status, created_at);
  `);
}

function makeMemorySecrets(options?: { failSetFor?: Set<string>; failCode?: string }) {
  const map = new Map<string, { value: string; label?: string }>();
  const now = () => Date.now();
  return {
    map,
    scoped: {
      get(key: string) {
        return map.get(key)?.value;
      },
      set(key: string, value: string, label?: string) {
        if (options?.failSetFor?.has(key)) {
          const err = new Error('simulated vault write error') as NodeJS.ErrnoException;
          err.code = options.failCode ?? 'EIO';
          throw err;
        }
        map.set(key, { value, label });
        return { name: key, ...(label ? { label } : {}), createdAt: now(), updatedAt: now() };
      },
      delete(key: string) {
        return map.delete(key);
      },
      list() {
        return [...map.entries()].map(([name, rec]) => ({
          name,
          ...(rec.label ? { label: rec.label } : {}),
          createdAt: now(),
          updatedAt: now(),
        }));
      },
    },
  };
}

// Local mock LLM provider so migrated pending webhook events can drain end-to-end.
const provider = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: '已收到迁移的 Webhook 事件。' }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

// Seed legacy v0.48.1 tables in <data>/bot.db and legacy <data>/webhook-secrets.json BEFORE platform boots.
const legacyBotDbFile = path.join(data, 'bot.db');
const seedDb = new DatabaseSync(legacyBotDbFile);
createLegacyWebhookTables(seedDb);
seedDb
  .prepare(
    `INSERT INTO webhook_endpoints
       (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  .run(
    LEGACY_EP_ENABLED_ID,
    LEGACY_BOT_ID,
    'Legacy GitHub',
    'github',
    sha256Hex(LEGACY_SECRET_ENABLED),
    LEGACY_SECRET_ENABLED.slice(0, 8),
    1,
    1_700_000_000_000,
    1_700_000_001_000,
    1_700_000_002_000,
  );
seedDb
  .prepare(
    `INSERT INTO webhook_endpoints
       (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
  .run(
    LEGACY_EP_DISABLED_ID,
    LEGACY_BOT_ID,
    'Legacy Disabled',
    'generic',
    sha256Hex(LEGACY_SECRET_DISABLED),
    LEGACY_SECRET_DISABLED.slice(0, 8),
    0,
    1_700_000_003_000,
    1_700_000_004_000,
  );

const pendingPayload = JSON.stringify({
  action: 'opened',
  repository: { full_name: 'octo/legacy-repo' },
  pull_request: { number: 12, title: 'Migrate legacy webhook' },
  sender: { login: 'alice' },
});
const pendingHeaders = JSON.stringify({
  'x-github-event': 'pull_request',
  'x-github-delivery': 'legacy-deliv-pending',
  'content-type': 'application/json',
});
seedDb
  .prepare(
    `INSERT INTO webhook_events
       (id, bot_id, endpoint_id, source, external_event_id, event_type, headers_json, payload_json, status, batch_id, attempts, created_at, processed_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, NULL, '')`,
  )
  .run(
    LEGACY_EVENT_PENDING_ID,
    LEGACY_BOT_ID,
    LEGACY_EP_ENABLED_ID,
    'github',
    'legacy-deliv-pending',
    'pull_request',
    pendingHeaders,
    pendingPayload,
    1_700_000_005_000,
  );
seedDb
  .prepare(
    `INSERT INTO webhook_events
       (id, bot_id, endpoint_id, source, external_event_id, event_type, headers_json, payload_json, status, batch_id, attempts, created_at, processed_at, error)
     VALUES (?, ?, ?, ?, ?, ?, '{}', '{}', 'processed', 'old-batch-1', 1, ?, ?, '')`,
  )
  .run(
    LEGACY_EVENT_PROCESSED_ID,
    LEGACY_BOT_ID,
    LEGACY_EP_ENABLED_ID,
    'github',
    'legacy-deliv-done',
    'push',
    1_700_000_001_000,
    1_700_000_001_500,
  );
seedDb
  .prepare(
    `INSERT INTO webhook_events
       (id, bot_id, endpoint_id, source, external_event_id, event_type, headers_json, payload_json, status, batch_id, attempts, created_at, processed_at, error)
     VALUES (?, ?, ?, ?, ?, ?, '{}', '{}', 'processing', 'old-batch-2', 1, ?, NULL, '')`,
  )
  .run(
    LEGACY_EVENT_PROCESSING_ID,
    LEGACY_BOT_ID,
    LEGACY_EP_ENABLED_ID,
    'github',
    'legacy-deliv-inflight',
    'issues',
    1_700_000_002_000,
  );
seedDb.close();

const legacySecretsFile = path.join(data, 'webhook-secrets.json');
const legacySecretsRaw = `${JSON.stringify(
  {
    [LEGACY_EP_ENABLED_ID]: LEGACY_SECRET_ENABLED,
    [LEGACY_EP_DISABLED_ID]: LEGACY_SECRET_DISABLED,
  },
  null,
  2,
)}\n`;
fs.writeFileSync(legacySecretsFile, legacySecretsRaw, { encoding: 'utf8', mode: 0o600 });
const legacySecretsHashBefore = sha256Hex(fs.readFileSync(legacySecretsFile, 'utf8'));

const { app, platform } = await import('../src/server.js');
const { PluginKernel } = await import('../src/kernel/host/host.js');
const { installKernelModuleHooks, registerKernelPluginRoot } = await import('../src/kernel/host/module-hooks.js');
const { KernelPluginsDb } = await import('../src/db/kernel-plugins.js');

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/webhooks'));

const { createWebhooksSchema } = await import('../kernel-plugins/webhooks/server/schema.js');
const { migrateLegacyWebhooksState } = await import('../kernel-plugins/webhooks/server/migrate.js');
const { webhookSecretKey } = await import('../kernel-plugins/webhooks/server/db.js');
const { WebhookInboxService } = await import('../kernel-plugins/webhooks/server/service.js');

const fakeModel = { provider: 'fake', modelId: 'fake-1' };

function webhooksService() {
  const svc = (
    platform.kernel.root as {
      webhooks?: { service: import('../kernel-plugins/webhooks/server/service.js').WebhookInboxService };
    }
  ).webhooks?.service;
  assert.ok(svc, 'webhooks plugin service must be active');
  return svc;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  for (const dir of extraDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('启用 webhooks 插件后一次性迁入旧端点、密钥与 pending 事件，旧表与旧文件保持原样且重复加载幂等', async () => {
  const plugin = platform.kernel.getPlugin('webhooks');
  assert.ok(plugin, 'webhooks 内置插件应被发现');
  assert.equal(plugin.enabled, false, 'defaultEnabled: false 应保持默认停用');

  // Legacy core path and disabled plugin route remain 404 before enabling.
  assert.equal(
    (
      await app.request(`http://localhost/api/webhooks/in/${LEGACY_EP_ENABLED_ID}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
    404,
  );
  assert.equal(
    (await app.request(`http://localhost/api/webhooks/p/webhooks/in/${LEGACY_EP_ENABLED_ID}`, { method: 'POST', body: '{}' })).status,
    404,
  );

  // Create the matching Bot before enabling so the migrated pending event can be delivered end-to-end.
  platform.store.createBot({ id: LEGACY_BOT_ID, name: 'LegacyWebhookBot', model: fakeModel });
  await platform.ensureDmThread(LEGACY_BOT_ID);

  await platform.kernel.updatePluginState('webhooks', { enabled: true });
  assert.equal(platform.kernel.getPlugin('webhooks')?.status, 'active');

  // Endpoints list shows both migrated endpoints with original metadata, events=[], and no plaintext secret leak.
  const listRes = await app.request(`http://localhost/api/p/webhooks/bots/${LEGACY_BOT_ID}/endpoints`);
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.equal(listText.includes(LEGACY_SECRET_ENABLED), false);
  assert.equal(listText.includes(LEGACY_SECRET_DISABLED), false);
  const listBody = JSON.parse(listText) as {
    endpoints: Array<{
      id: string;
      botId: string;
      name: string;
      source: string;
      events: string[];
      secretPrefix: string;
      enabled: boolean;
      url: string;
      createdAt: number;
      updatedAt: number;
      lastEventAt: number | null;
    }>;
  };
  assert.equal(listBody.endpoints.length, 2);

  const ghEp = listBody.endpoints.find((ep) => ep.id === LEGACY_EP_ENABLED_ID);
  const offEp = listBody.endpoints.find((ep) => ep.id === LEGACY_EP_DISABLED_ID);
  assert.ok(ghEp);
  assert.ok(offEp);
  assert.deepEqual(ghEp, {
    id: LEGACY_EP_ENABLED_ID,
    botId: LEGACY_BOT_ID,
    name: 'Legacy GitHub',
    source: 'github',
    events: [],
    secretPrefix: LEGACY_SECRET_ENABLED.slice(0, 8),
    enabled: true,
    url: `/api/webhooks/p/webhooks/in/${LEGACY_EP_ENABLED_ID}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    lastEventAt: 1_700_000_002_000,
  });
  assert.equal(offEp.enabled, false);
  assert.equal(offEp.lastEventAt, null);
  assert.deepEqual(offEp.events, []);

  // Migrated secrets live in secrets/plugins/webhooks.json with 0600 permissions.
  const pluginSecretsFile = path.join(data, 'secrets', 'plugins', 'webhooks.json');
  assert.equal(fs.existsSync(pluginSecretsFile), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(pluginSecretsFile).mode & 0o777, 0o600);
  }

  // Migrated pending event preserves its original fields and gets drained automatically.
  await waitFor(
    () => webhooksService().listEvents(LEGACY_BOT_ID, { status: 'processed' }).some((ev) => ev.id === LEGACY_EVENT_PENDING_ID),
    'migrated pending webhook event delivered',
  );
  const pluginDb = platform.kernel.storage.openDb('webhooks', 'webhooks.db');
  const migratedEvRow = pluginDb
    .prepare('SELECT id, external_event_id, event_type, summary, headers_json, payload_json, status FROM webhook_events WHERE id = ?')
    .get(LEGACY_EVENT_PENDING_ID) as Record<string, unknown> | undefined;
  assert.ok(migratedEvRow);
  assert.equal(migratedEvRow.external_event_id, 'legacy-deliv-pending');
  assert.equal(migratedEvRow.event_type, 'pull_request');
  assert.equal(migratedEvRow.headers_json, pendingHeaders);
  assert.equal(migratedEvRow.payload_json, pendingPayload);
  assert.match(String(migratedEvRow.summary ?? ''), /octo\/legacy-repo#12/);
  assert.equal(migratedEvRow.status, 'processed');

  // Historical processed and in-flight processing rows are NOT migrated.
  assert.equal(
    pluginDb.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(LEGACY_EVENT_PROCESSED_ID),
    undefined,
  );
  assert.equal(
    pluginDb.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(LEGACY_EVENT_PROCESSING_ID),
    undefined,
  );

  // Old endpointId accepts valid HMAC-SHA256 and Bearer auth, rejects invalid HMAC; disabled endpoint returns 403.
  const body = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'octo/legacy-repo' },
    issue: { number: 99, title: 'After migration' },
    sender: { login: 'bob' },
  });
  const badHmac = await app.request(`http://localhost${ghEp.url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'issues',
      'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
    },
    body,
  });
  assert.equal(badHmac.status, 401);

  const okHmac = await app.request(`http://localhost${ghEp.url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'issues',
      'x-github-delivery': 'post-mig-hmac-1',
      'x-hub-signature-256': hmacSig(LEGACY_SECRET_ENABLED, body),
    },
    body,
  });
  assert.equal(okHmac.status, 202);
  const hmacAck = (await okHmac.json()) as { accepted: boolean; deduplicated: boolean };
  assert.equal(hmacAck.accepted, true);
  assert.equal(hmacAck.deduplicated, false);

  const okBearer = await app.request(`http://localhost${ghEp.url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'issues',
      'x-github-delivery': 'post-mig-bearer-1',
      authorization: `Bearer ${LEGACY_SECRET_ENABLED}`,
    },
    body,
  });
  assert.equal(okBearer.status, 202);

  const disabledRes = await app.request(`http://localhost${offEp.url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-token': LEGACY_SECRET_DISABLED },
    body: '{}',
  });
  assert.equal(disabledRes.status, 403);

  // Legacy bot.db tables and webhook-secrets.json stay completely untouched.
  assert.equal(Number(platform.db.db.prepare('SELECT count(*) AS n FROM webhook_endpoints').get()!.n), 2);
  assert.equal(Number(platform.db.db.prepare('SELECT count(*) AS n FROM webhook_events').get()!.n), 3);
  assert.equal(sha256Hex(fs.readFileSync(legacySecretsFile, 'utf8')), legacySecretsHashBefore);

  // Reloading plugin does not duplicate migrated endpoints.
  await platform.kernel.reloadPlugin('webhooks');
  assert.equal(webhooksService().listEndpoints(LEGACY_BOT_ID).length, 2);

  // Deleting all migrated endpoints and reloading does NOT resurrect legacy endpoints.
  assert.equal(webhooksService().deleteEndpoint(LEGACY_BOT_ID, LEGACY_EP_ENABLED_ID), true);
  assert.equal(webhooksService().deleteEndpoint(LEGACY_BOT_ID, LEGACY_EP_DISABLED_ID), true);
  assert.equal(webhooksService().listEndpoints(LEGACY_BOT_ID).length, 0);
  await platform.kernel.reloadPlugin('webhooks');
  assert.equal(webhooksService().listEndpoints(LEGACY_BOT_ID).length, 0);
});

test('插件库非空或旧表不存在/为空时跳过迁移，不修改旧数据', () => {
  const { scoped, map } = makeMemorySecrets();

  // Case 1: legacy table does not exist.
  const freshLegacy = new DatabaseSync(':memory:');
  const freshPlugin = new DatabaseSync(':memory:');
  createWebhooksSchema(freshPlugin);
  const r1 = migrateLegacyWebhooksState({
    webhooksDb: freshPlugin,
    legacyBotDb: freshLegacy,
    secrets: scoped,
  });
  assert.equal(r1.skipped, true);
  assert.equal(r1.migratedEndpoints, 0);
  assert.equal(r1.migratedPendingEvents, 0);
  assert.equal(r1.migratedSecrets, 0);
  assert.equal(freshPlugin.prepare("SELECT value FROM webhook_meta WHERE key = 'migrated_legacy_v1'").get()?.value, '1');
  assert.equal(map.size, 0);

  // Case 2: legacy table exists but is empty.
  const emptyLegacy = new DatabaseSync(':memory:');
  createLegacyWebhookTables(emptyLegacy);
  const emptyPlugin = new DatabaseSync(':memory:');
  createWebhooksSchema(emptyPlugin);
  const r2 = migrateLegacyWebhooksState({
    webhooksDb: emptyPlugin,
    legacyBotDb: emptyLegacy,
    secrets: scoped,
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.migratedEndpoints, 0);
  assert.equal(emptyPlugin.prepare("SELECT value FROM webhook_meta WHERE key = 'migrated_legacy_v1'").get()?.value, '1');

  // Case 3: plugin DB already has an endpoint while legacy DB also has rows.
  const nonEmptyLegacy = new DatabaseSync(':memory:');
  createLegacyWebhookTables(nonEmptyLegacy);
  nonEmptyLegacy
    .prepare(
      `INSERT INTO webhook_endpoints
         (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
       VALUES ('wh_old', 'bot-1', 'Old', 'generic', ?, 'whsec_ol', 1, 100, 100, NULL)`,
    )
    .run(sha256Hex('whsec_old_secret_123456'));
  const nonEmptyPlugin = new DatabaseSync(':memory:');
  createWebhooksSchema(nonEmptyPlugin);
  nonEmptyPlugin
    .prepare(
      `INSERT INTO webhook_endpoints
         (id, bot_id, name, source, events_json, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
       VALUES ('wh_new', 'bot-1', 'New', 'generic', '[]', ?, 'whsec_ne', 1, 200, 200, NULL)`,
    )
    .run(sha256Hex('whsec_new_secret_123456'));
  const r3 = migrateLegacyWebhooksState({
    webhooksDb: nonEmptyPlugin,
    legacyBotDb: nonEmptyLegacy,
    secrets: scoped,
  });
  assert.equal(r3.skipped, true);
  assert.equal(r3.migratedEndpoints, 0);
  assert.equal(Number(nonEmptyPlugin.prepare('SELECT count(*) AS n FROM webhook_endpoints').get()!.n), 1);
  assert.equal(nonEmptyPlugin.prepare('SELECT id FROM webhook_endpoints').get()?.id, 'wh_new');
  assert.equal(Number(nonEmptyLegacy.prepare('SELECT count(*) AS n FROM webhook_endpoints').get()!.n), 1);
});

test('旧密钥文件异常（缺失/符号链接/损坏/哈希不匹配/非法键名）只告警跳过，不泄露明文且保留端点迁入', () => {
  const dir = makeTemp('pi-bot-wh-mig-edge-');
  const outsideDir = makeTemp('pi-bot-wh-mig-outside-');
  const outsideTarget = path.join(outsideDir, 'trap.json');
  const trapSecret = 'whsec_trap_secret_must_never_leak_123';
  const goodSecret = 'whsec_good_secret_0123456789';
  const mismatchSecret = 'whsec_wrong_secret_0123456789';
  const realSecretForMismatch = 'whsec_real_secret_0123456789';
  fs.writeFileSync(outsideTarget, JSON.stringify({ wh_good: trapSecret }), 'utf8');

  const buildLegacy = () => {
    const db = new DatabaseSync(':memory:');
    createLegacyWebhookTables(db);
    const ins = db.prepare(
      `INSERT INTO webhook_endpoints
         (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
       VALUES (?, 'bot-1', ?, 'generic', ?, ?, 1, 100, 100, NULL)`,
    );
    ins.run('wh_good', 'Good', sha256Hex(goodSecret), goodSecret.slice(0, 8));
    ins.run('wh_mismatch', 'Mismatch', sha256Hex(realSecretForMismatch), realSecretForMismatch.slice(0, 8));
    ins.run('wh_missing', 'Missing', sha256Hex('whsec_missing_secret_0123456789'), 'whsec_mi');
    ins.run('wh bad id', 'BadId', sha256Hex('whsec_badid_secret_0123456789'), 'whsec_ba');
    return db;
  };

  // Missing file (ENOENT)
  {
    const pluginDb = new DatabaseSync(':memory:');
    createWebhooksSchema(pluginDb);
    const { scoped, map } = makeMemorySecrets();
    const warnings: string[] = [];
    const res = migrateLegacyWebhooksState({
      webhooksDb: pluginDb,
      legacyBotDb: buildLegacy(),
      secrets: scoped,
      legacySecretsFile: path.join(dir, 'does-not-exist.json'),
      log: { info() {}, warn: (m) => warnings.push(m) },
    });
    assert.equal(res.skipped, false);
    assert.equal(res.migratedEndpoints, 4);
    assert.equal(res.migratedSecrets, 0);
    assert.ok(res.warnings >= 1);
    assert.equal(res.retryPending, undefined);
    assert.equal(map.size, 0);
  }

  // Symlink trap
  {
    const symlinkPath = path.join(dir, 'symlink-secrets.json');
    fs.symlinkSync(outsideTarget, symlinkPath);
    const pluginDb = new DatabaseSync(':memory:');
    createWebhooksSchema(pluginDb);
    const { scoped, map } = makeMemorySecrets();
    const warnings: string[] = [];
    const res = migrateLegacyWebhooksState({
      webhooksDb: pluginDb,
      legacyBotDb: buildLegacy(),
      secrets: scoped,
      legacySecretsFile: symlinkPath,
      log: { info() {}, warn: (m) => warnings.push(m) },
    });
    assert.equal(res.migratedEndpoints, 4);
    assert.equal(res.migratedSecrets, 0);
    assert.equal(map.size, 0);
    assert.equal(warnings.some((w) => w.includes(trapSecret)), false);
  }

  // Corrupt JSON
  {
    const corruptPath = path.join(dir, 'corrupt-secrets.json');
    fs.writeFileSync(corruptPath, '{not json', 'utf8');
    const pluginDb = new DatabaseSync(':memory:');
    createWebhooksSchema(pluginDb);
    const { scoped, map } = makeMemorySecrets();
    const res = migrateLegacyWebhooksState({
      webhooksDb: pluginDb,
      legacyBotDb: buildLegacy(),
      secrets: scoped,
      legacySecretsFile: corruptPath,
    });
    assert.equal(res.migratedEndpoints, 4);
    assert.equal(res.migratedSecrets, 0);
    assert.equal(map.size, 0);
    assert.equal(res.retryPending, undefined);
  }

  // Partial valid secrets + mismatch + missing + invalid key
  {
    const mixedPath = path.join(dir, 'mixed-secrets.json');
    fs.writeFileSync(
      mixedPath,
      JSON.stringify({
        wh_good: goodSecret,
        wh_mismatch: mismatchSecret,
        'wh bad id': 'whsec_badid_secret_0123456789',
      }),
      'utf8',
    );
    const pluginDb = new DatabaseSync(':memory:');
    createWebhooksSchema(pluginDb);
    const { scoped, map } = makeMemorySecrets();
    const warnings: string[] = [];
    const res = migrateLegacyWebhooksState({
      webhooksDb: pluginDb,
      legacyBotDb: buildLegacy(),
      secrets: scoped,
      legacySecretsFile: mixedPath,
      log: { info() {}, warn: (m) => warnings.push(m) },
    });
    assert.equal(res.migratedEndpoints, 4);
    assert.equal(res.migratedSecrets, 1);
    assert.equal(scoped.get(webhookSecretKey('wh_good')), goodSecret);
    assert.equal(scoped.get(webhookSecretKey('wh_mismatch')), undefined);
    assert.equal(scoped.get(webhookSecretKey('wh_missing')), undefined);
    assert.equal(map.size, 1);
    assert.ok(res.warnings >= 3);
    for (const w of warnings) {
      assert.equal(w.includes(goodSecret), false);
      assert.equal(w.includes(mismatchSecret), false);
    }
  }
});

test('临时性凭据写入失败时保留 secrets_pending 并支持下次启动只补缺、不覆盖已轮换密钥，且兼容旧表无 error 列', () => {
  const dir = makeTemp('pi-bot-wh-mig-retry-');
  const secA = 'whsec_retry_secret_alpha_12345';
  const secB = 'whsec_retry_secret_bravo_12345';
  const rotatedA = 'whsec_rotated_secret_alpha_99999';
  const secretsPath = path.join(dir, 'webhook-secrets.json');
  fs.writeFileSync(secretsPath, JSON.stringify({ wh_a: secA, wh_b: secB }), 'utf8');

  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE webhook_endpoints (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      secret_prefix TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_event_at INTEGER
    );
    CREATE TABLE webhook_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_event_id TEXT,
      event_type TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  const insEp = legacyDb.prepare(
    'INSERT INTO webhook_endpoints VALUES (?, ?, ?, ?, ?, ?, 1, 100, 100, NULL)',
  );
  insEp.run('wh_a', 'bot-1', 'Alpha', 'generic', sha256Hex(secA), secA.slice(0, 8));
  insEp.run('wh_b', 'bot-1', 'Bravo', 'generic', sha256Hex(secB), secB.slice(0, 8));
  legacyDb
    .prepare('INSERT INTO webhook_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('whev_no_err_col', 'bot-1', 'wh_a', 'generic', 'ext-1', 'ping', '{}', '{"ok":true}', 'pending', 150);

  const pluginDb = new DatabaseSync(':memory:');
  createWebhooksSchema(pluginDb);

  const failSet = new Set([webhookSecretKey('wh_b')]);
  const vault = makeMemorySecrets({ failSetFor: failSet });

  const first = migrateLegacyWebhooksState({
    webhooksDb: pluginDb,
    legacyBotDb: legacyDb,
    secrets: vault.scoped,
    legacySecretsFile: secretsPath,
  });
  assert.equal(first.migratedEndpoints, 2);
  assert.equal(first.migratedPendingEvents, 1);
  assert.equal(first.migratedSecrets, 1);
  assert.equal(first.retryPending, true);
  assert.equal(
    pluginDb.prepare("SELECT value FROM webhook_meta WHERE key = 'migrated_legacy_v1'").get()?.value,
    'secrets_pending',
  );
  assert.equal(
    pluginDb.prepare('SELECT error FROM webhook_events WHERE id = ?').get('whev_no_err_col')?.error,
    '',
  );

  // Simulate user rotating wh_a before next start, then transient I/O failure clears.
  vault.scoped.set(webhookSecretKey('wh_a'), rotatedA, 'Webhook: Alpha');
  failSet.clear();

  const second = migrateLegacyWebhooksState({
    webhooksDb: pluginDb,
    legacyBotDb: legacyDb,
    secrets: vault.scoped,
    legacySecretsFile: secretsPath,
  });
  assert.equal(second.skipped, false);
  assert.equal(second.migratedEndpoints, 0);
  assert.equal(second.migratedPendingEvents, 0);
  assert.equal(second.migratedSecrets, 1);
  assert.equal(second.retryPending, undefined);
  assert.equal(vault.scoped.get(webhookSecretKey('wh_a')), rotatedA, '不得覆盖已轮换的新密钥');
  assert.equal(vault.scoped.get(webhookSecretKey('wh_b')), secB);
  assert.equal(
    pluginDb.prepare("SELECT value FROM webhook_meta WHERE key = 'migrated_legacy_v1'").get()?.value,
    '1',
  );
});

test('插件只对部分 Bot 启用时，未启用 Bot 的迁入事件保持 pending，启用后再投递', async () => {
  const legacyDb = new DatabaseSync(':memory:');
  createLegacyWebhookTables(legacyDb);
  for (const botId of ['bot-on', 'bot-off', 'bot-off-acp']) {
    legacyDb
      .prepare(
        `INSERT INTO webhook_endpoints (id, bot_id, name, source, secret_hash, created_at, updated_at)
         VALUES (?, ?, 'Ep', 'generic', ?, 100, 100)`,
      )
      .run(`wh_${botId}`, botId, sha256Hex(`whsec_${botId}_0123456789`));
    legacyDb
      .prepare(
        `INSERT INTO webhook_events (id, bot_id, endpoint_id, source, payload_json, created_at)
         VALUES (?, ?, ?, 'generic', '{"ok":true}', 150)`,
      )
      .run(`whev_${botId}`, botId, `wh_${botId}`);
  }
  const pluginDb = new DatabaseSync(':memory:');
  createWebhooksSchema(pluginDb);
  const { scoped } = makeMemorySecrets();
  const migrated = migrateLegacyWebhooksState({ webhooksDb: pluginDb, legacyBotDb: legacyDb, secrets: scoped });
  assert.equal(migrated.migratedPendingEvents, 3);

  const enabledBots = new Set(['bot-on']);
  const delivered: string[] = [];
  const startService = async () => {
    const service = new WebhookInboxService({
      db: pluginDb,
      secrets: scoped,
      getBot: (id) => ({ id, ...(id === 'bot-off-acp' ? { acpAgentId: 'acp' } : {}) }),
      isEnabledForBot: (id) => enabledBots.has(id),
      ensureDmThread: async (id) => ({ id: `dm-${id}` }) as never,
      subscribe: () => {},
      refreshBeforeDispatch: async () => {},
      submitNativeInput: async (input) => {
        delivered.push(input.conversationId);
      },
      inspectSubmission: async () => undefined,
      // Same contract as KernelChannelService.enqueuePersistedAcpWake.
      enqueuePersistedAcpWake: async (input) => {
        if (!enabledBots.has(input.bot.id)) throw new Error('plugin not enabled for bot');
        delivered.push(input.conversationId);
      },
      hasPersistedAcpWake: () => false,
      log: { info() {}, warn() {} },
    });
    service.start();
    for (const id of ['bot-on', 'bot-off', 'bot-off-acp']) await service.drainBotNow(id);
    await service.stop();
  };
  const statusOf = (botId: string) =>
    pluginDb.prepare('SELECT status FROM webhook_events WHERE id = ?').get(`whev_${botId}`)?.status;

  await startService();
  assert.deepEqual(delivered, ['dm-bot-on']);
  assert.equal(statusOf('bot-on'), 'processed');
  assert.equal(statusOf('bot-off'), 'pending');
  assert.equal(statusOf('bot-off-acp'), 'pending');

  enabledBots.add('bot-off').add('bot-off-acp');
  await startService();
  assert.deepEqual([...delivered].sort(), ['dm-bot-off', 'dm-bot-off-acp', 'dm-bot-on']);
  assert.equal(statusOf('bot-off'), 'processed');
  assert.equal(statusOf('bot-off-acp'), 'processed');
});

test('插件升级前已处于启用状态时，首次启动 apply 自动完成迁移', async () => {
  const root = makeTemp('pi-bot-wh-mig-boot-');
  const legacyData = path.join(root, 'data');
  const pluginsDir = path.join(root, 'user-plugins');
  const storageDir = path.join(root, 'plugin-data');
  fs.mkdirSync(legacyData, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  const bootEpId = 'wh_boot_ep_1';
  const bootSecret = 'whsec_boot_enabled_secret_123456';
  const coreSqlite = new DatabaseSync(':memory:');
  createLegacyWebhookTables(coreSqlite);
  coreSqlite
    .prepare(
      `INSERT INTO webhook_endpoints
         (id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at)
       VALUES (?, 'bot-boot', 'Boot Ep', 'generic', ?, ?, 1, 500, 500, 600)`,
    )
    .run(bootEpId, sha256Hex(bootSecret), bootSecret.slice(0, 8));
  fs.writeFileSync(
    path.join(legacyData, 'webhook-secrets.json'),
    JSON.stringify({ [bootEpId]: bootSecret }),
    { encoding: 'utf8', mode: 0o600 },
  );

  // Pre-seed kernel-plugins.db so webhooks starts already enabled on boot.
  const kernelDbFile = path.join(root, 'kernel-plugins.db');
  const kdb = new KernelPluginsDb(kernelDbFile);
  kdb.upsertRegistry({
    pluginId: 'webhooks',
    enabled: true,
    scope: { scope: 'global', bots: [], deny: [] },
    config: {},
    now: Date.now(),
  });
  kdb.close();

  const bootRoot = makeTemp('pi-bot-wh-mig-boot-builtins-');
  fs.cpSync(path.resolve('kernel-plugins/webhooks'), path.join(bootRoot, 'webhooks'), { recursive: true });

  const kernel = new PluginKernel({
    builtinPluginsDir: bootRoot,
    pluginsDir,
    dataDir: storageDir,
    dbFile: kernelDbFile,
  });

  kernel.bindCoreServices({
    store: {
      getBot: (id: string) => (id === 'bot-boot' ? { id: 'bot-boot', name: 'BootBot' } : undefined),
      listBots: () => [{ id: 'bot-boot', name: 'BootBot' }],
    } as never,
    db: { db: coreSqlite } as never,
    conversations: {
      ensureDmThread: async () => {
        throw new Error('unused');
      },
    } as never,
  } as never);

  kernel.channels.bindRuntime({
    isEnabledForBot: (pluginId, botId) => kernel.isEnabledForBot(pluginId, botId),
  } as never);

  kernel.lifecycle.bindRuntime({
    dataDir: legacyData,
    isTestMode: () => true,
    listTrashBots: () => [],
    resetThread: async () => {},
    harness: () => ({}) as never,
    subscribeConversation: () => {},
    refreshBeforeDispatch: async () => {},
    isConversationRecovering: () => false,
    hasActiveAcpRun: () => false,
  });

  const miniApp = new Hono();
  miniApp.all('/api/webhooks/p/:pluginId/*', async (c) => await kernel.http.handleWebhookRequest(c.req.param('pluginId'), c));

  try {
    await kernel.start();
    assert.equal(kernel.getPlugin('webhooks')?.status, 'active');

    const svc = (
      kernel.root as {
        webhooks?: { service: import('../kernel-plugins/webhooks/server/service.js').WebhookInboxService };
      }
    ).webhooks?.service;
    assert.ok(svc);
    const eps = svc.listEndpoints('bot-boot');
    assert.equal(eps.length, 1);
    assert.equal(eps[0]!.id, bootEpId);
    assert.equal(eps[0]!.lastEventAt, 600);
    assert.equal(kernel.secrets.scoped('webhooks').get(webhookSecretKey(bootEpId)), bootSecret);

    // Confirm legacy HMAC works immediately after boot without manual intervention.
    const payload = JSON.stringify({ eventId: 'boot-evt-1', ok: true });
    const res = await miniApp.request(`http://localhost/api/webhooks/p/webhooks/in/${bootEpId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': hmacSig(bootSecret, payload),
      },
      body: payload,
    });
    assert.equal(res.status, 202);
  } finally {
    kernel.secrets.scoped('webhooks').delete(webhookSecretKey(bootEpId));
    await kernel.stop();
    coreSqlite.close();
  }
});
