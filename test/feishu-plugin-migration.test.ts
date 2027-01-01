/**
 * Wave 3 migration & generic-channel verification:
 * 1. One-time idempotent migration from legacy v24 `bot.db` Feishu tables + `secrets/_feishu/*.json`
 *    (including symlink trap and corrupt JSON file) into `feishu.db` + `ctx.secrets.scoped('feishu')`.
 * 2. Built-in `feishu` plugin load / disable / re-enable / reload lifecycle via `PluginKernel`.
 * 3. Generic third-party channel plugin E2E using the new generic primitives with zero Feishu code.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-migration-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

const { EventBus } = await import('../src/runtime/events.js');
const { PluginKernel } = await import('../src/kernel/host/host.js');
const { installKernelModuleHooks, registerKernelPluginRoot } = await import('../src/kernel/host/module-hooks.js');
const { KernelSecretsService } = await import('../src/kernel/services/secrets-vault.js');

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));

const { createFeishuSchema } = await import('../kernel-plugins/feishu/server/schema.js');
const { createFeishuSecretStore, feishuSecretKey } = await import('../kernel-plugins/feishu/server/secrets.js');
const { migrateLegacyFeishuState } = await import('../kernel-plugins/feishu/server/migrate.js');

const extraDirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
};

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const dir of extraDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function expectedSecretKey(botId: string): string {
  return `s_${createHash('sha256').update(botId).digest('hex').slice(0, 32)}`;
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

function makeTestKernelHost(options: {
  builtinPluginsDir?: string;
  pluginsDir?: string;
} = {}) {
  const root = makeTemp('pi-bot-kernel-host-');
  const pluginsDir = options.pluginsDir ?? path.join(root, 'user-plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const storageDir = path.join(root, 'plugin-data');
  const kernelDbFile = path.join(root, 'kernel-plugins.db');
  const coreSqlite = new DatabaseSync(':memory:');
  const events = new EventBus();
  const publishedEvents: Array<{ type: string; data: any }> = [];
  events.subscribe((ev: any) => {
    if (ev?.type === 'plugin_event') publishedEvents.push(ev);
  });
  const requesterResolvers = new Map<string, (call: any) => Promise<any>>();
  const bots = new Map<string, { id: string; name: string; defaultEnv?: string }>([
    ['bot-1', { id: 'bot-1', name: 'Bot One', defaultEnv: 'local' }],
  ]);
  const registeredExtensions = new Map<string, any>();
  const fakeRegistry = {
    install: (ext: any) => {
      registeredExtensions.set(ext.name, ext);
    },
    uninstall: (ext: any) => {
      registeredExtensions.delete(typeof ext === 'string' ? ext : ext.name);
    },
  };

  const kernel = new PluginKernel({
    ...(options.builtinPluginsDir ? { builtinPluginsDir: options.builtinPluginsDir } : {}),
    pluginsDir,
    dataDir: storageDir,
    dbFile: kernelDbFile,
  });

  kernel.bindCoreServices({
    events,
    approvals: {
      registerRequesterResolver: (pluginId: string, resolver: (call: any) => Promise<any>) => {
        requesterResolvers.set(pluginId, resolver);
        return () => {
          if (requesterResolvers.get(pluginId) === resolver) requesterResolvers.delete(pluginId);
        };
      },
    } as never,
    store: {
      getBot: (id: string) => bots.get(id),
      listBots: () => Array.from(bots.values()),
    } as never,
    db: { db: coreSqlite } as never,
    conversations: {
      ensureDmThread: async () => {
        throw new Error('unused in migration test');
      },
    } as never,
  });

  kernel.bindHarnessRuntime({ registry: fakeRegistry as never });

  kernel.lifecycle.bindRuntime({
    dataDir,
    isTestMode: () => true,
    listTrashBots: () => [],
    resetThread: async () => {},
    harness: () => ({}) as never,
    subscribeConversation: () => {},
    refreshBeforeDispatch: async () => {},
    isConversationRecovering: () => false,
    hasActiveAcpRun: () => false,
  });

  kernel.channels.bindRuntime({
    isEnabledForBot: (pluginId, botId) => kernel.isEnabledForBot(pluginId, botId),
  });

  const app = new Hono();
  app.all('/api/p/:pluginId/*', async (c) => await kernel.http.handleApiRequest(c.req.param('pluginId'), c));

  return {
    root,
    pluginsDir,
    storageDir,
    coreSqlite,
    events,
    requesterResolvers,
    publishedEvents,
    registeredExtensions,
    kernel,
    app,
    close: async () => {
      await kernel.stop();
      coreSqlite.close();
    },
  };
}

test('legacy v24 bot.db + secrets/_feishu migration is faithful, safe against symlinks/corrupt JSON, and idempotent', () => {
  const legacyDb = new DatabaseSync(':memory:');
  createFeishuSchema(legacyDb);

  const botId = 'bot-legacy-1';
  const appId = 'cli_0123456789abcdef';
  const appSecret = 'sec_legacy_canary_999888';

  legacyDb
    .prepare(
      `INSERT INTO feishu_bindings
         (bot_id, app_id, bot_open_id, expected_owner_open_id, status, owner_open_id, owner_name,
          chat_id, chat_name, epoch, access_mode, warnings, topic_pending, last_error, updated_at)
       VALUES (?, ?, 'ou_bot', 'ou_owner', 'active', 'ou_owner', 'Alice', 'oc_chat', 'Dev Group', 3, 'everyone', '{"group":"warn"}', 0, '', 200)`,
    )
    .run(botId, appId);
  legacyDb
    .prepare(
      `INSERT INTO feishu_bind_candidates
         (bot_id, message_id, chat_id, chat_name, sender_open_id, sender_name, preview, refusal, created_at)
       VALUES (?, 'om_cand_1', 'oc_cand', 'Other', 'ou_c', 'Bob', 'hi', '', 150)`,
    )
    .run(botId);
  legacyDb
    .prepare(
      `INSERT INTO feishu_messages
         (bot_id, message_id, chat_id, epoch, sender_open_id, sender_name, body, status, engine, created_at)
       VALUES (?, 'om_msg_1', 'oc_chat', 3, 'ou_owner', 'Alice', 'hello', 'sent', 'native', 160)`,
    )
    .run(botId);
  legacyDb
    .prepare(
      `INSERT INTO feishu_outbox
         (bot_id, request_id, chat_id, epoch, status, text, image_name, parts_sent, error, created_at)
       VALUES (?, 'req_out_1', 'oc_chat', 3, 'sent', 'outbound', '', 1, '', 170)`,
    )
    .run(botId);
  legacyDb
    .prepare(
      `INSERT INTO feishu_sent (bot_id, message_id, chat_id, epoch, text, created_at)
       VALUES (?, 'om_sent_1', 'oc_chat', 3, 'remembered reply', 180)`,
    )
    .run(botId);

  const legacySecretsDir = makeTemp('legacy-feishu-secrets-');
  const outsideDir = makeTemp('legacy-feishu-outside-');
  const outsideTarget = path.join(outsideDir, 'trap.json');
  fs.writeFileSync(
    outsideTarget,
    JSON.stringify({
      secrets: {
        APP_ID: { value: 'cli_trap' },
        APP_SECRET: { value: 'sec_trap_must_not_migrate' },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(legacySecretsDir, `${botId}.json`),
    JSON.stringify({
      secrets: {
        APP_ID: { value: appId },
        APP_SECRET: { value: appSecret },
        OWNER_OPEN_ID: { value: 'ou_owner' },
        ENABLED_HOSTNAME: { value: 'host-legacy' },
        ENABLED_DATA_DIR: { value: '/srv/pi-bot' },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(legacySecretsDir, 'corrupt-bot.json'), '{not valid json', 'utf8');
  fs.symlinkSync(outsideTarget, path.join(legacySecretsDir, 'sym-bot.json'));

  const feishuDb = new DatabaseSync(':memory:');
  createFeishuSchema(feishuDb);
  const scoped = new KernelSecretsService().scoped('feishu');
  const secretStore = createFeishuSecretStore(feishuDb, scoped);
  const warnings: string[] = [];
  const log = { info() {}, warn: (msg: string) => warnings.push(msg), error() {}, debug() {} };

  const first = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore,
    legacySecretsDir,
    now: () => 500,
    log,
  });

  assert.equal(first.skipped, false);
  assert.equal(first.copiedRows, 5);
  assert.equal(first.migratedSecrets, 1);
  assert.ok(first.warnings >= 2, `expected warnings for corrupt + symlink files, got ${first.warnings}`);
  for (const w of warnings) {
    assert.equal(w.includes(appSecret), false, 'warning must never leak appSecret');
    assert.equal(w.includes('sec_trap_must_not_migrate'), false, 'warning must never leak symlink target secret');
  }

  // Verify all 5 tables copied identically into feishu.db and legacy tables remain untouched.
  for (const table of [
    'feishu_bindings',
    'feishu_bind_candidates',
    'feishu_messages',
    'feishu_outbox',
    'feishu_sent',
  ]) {
    assert.equal(Number(feishuDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n), 1, table);
    assert.equal(Number(legacyDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n), 1, `legacy ${table} untouched`);
  }

  // Vault stores ONLY raw appSecret under s_${sha256(botId).slice(0, 32)}.
  const expectedKey = expectedSecretKey(botId);
  assert.equal(feishuSecretKey(botId), expectedKey);
  assert.equal(scoped.get(expectedKey), appSecret);
  assert.equal(scoped.get(expectedSecretKey('sym-bot')), undefined);
  assert.equal(scoped.get(expectedSecretKey('corrupt-bot')), undefined);
  assert.deepEqual(secretStore.read(botId), {
    appId,
    appSecret,
    ownerOpenId: 'ou_owner',
    enabledOn: { hostname: 'host-legacy', dataDir: '/srv/pi-bot' },
  });
  assert.equal(secretStore.hasMetadata('sym-bot'), false);
  assert.equal(secretStore.hasMetadata('corrupt-bot'), false);

  // Confirm legacy secret files were NOT deleted (safe rollback).
  assert.equal(fs.existsSync(path.join(legacySecretsDir, `${botId}.json`)), true);

  // Second run is strictly idempotent (even after rows are deleted in feishu.db).
  feishuDb.prepare('DELETE FROM feishu_messages WHERE bot_id = ?').run(botId);
  const second = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore,
    legacySecretsDir,
    now: () => 600,
    log,
  });
  assert.deepEqual(second, { skipped: true, copiedRows: 0, migratedSecrets: 0, warnings: 0 });
  assert.equal(Number(feishuDb.prepare('SELECT count(*) AS n FROM feishu_messages').get()!.n), 0);

  feishuDb.close();
  legacyDb.close();
});

test('O2：旧凭据写入失败（可重试）不写迁移标记，下次启动重试补上', () => {
  const legacyDb = new DatabaseSync(':memory:');
  createFeishuSchema(legacyDb);
  const botId = 'bot-retry-1';
  const appId = 'cli_retry0123456789';
  const appSecret = 'retry-legacy-app-secret-0001';
  legacyDb
    .prepare(
      `INSERT INTO feishu_sent (bot_id, message_id, chat_id, epoch, text, created_at)
       VALUES (?, 'om_sent_retry', 'oc_chat', 1, 'remembered', 180)`,
    )
    .run(botId);

  const legacySecretsDir = makeTemp('legacy-feishu-retry-');
  fs.writeFileSync(
    path.join(legacySecretsDir, `${botId}.json`),
    JSON.stringify({ secrets: { APP_ID: { value: appId }, APP_SECRET: { value: appSecret } } }),
    'utf8',
  );

  const feishuDb = new DatabaseSync(':memory:');
  createFeishuSchema(feishuDb);
  const scoped = new KernelSecretsService().scoped('feishu');
  const secretStore = createFeishuSecretStore(feishuDb, scoped);
  const warnings: string[] = [];
  const log = { info() {}, warn: (msg: string) => warnings.push(msg), error() {}, debug() {} };

  const failingStore = {
    read: (id: string) => secretStore.read(id),
    write: () => {
      const error = new Error('EACCES: simulated secret write failure') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    },
    delete: (id: string) => secretStore.delete(id),
    hasMetadata: (id: string) => secretStore.hasMetadata(id),
  };

  const first = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore: failingStore,
    legacySecretsDir,
    now: () => 700,
    log,
  });
  assert.equal(first.skipped, false);
  assert.equal(first.migratedSecrets, 0);
  assert.equal(first.retryPending, true, '可重试失败必须不写迁移标记');
  assert.equal(first.warnings, 1);
  assert.equal(scoped.get(expectedSecretKey(botId)), undefined);
  assert.equal(secretStore.hasMetadata(botId), false);
  for (const w of warnings) assert.equal(w.includes(appSecret), false, 'warning must never leak appSecret');

  // 第二次（下次启动）凭据库恢复正常：补上凭据并写下标记。
  const second = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore,
    legacySecretsDir,
    now: () => 800,
    log,
  });
  assert.equal(second.skipped, false);
  assert.equal(second.migratedSecrets, 1);
  assert.equal(second.retryPending, undefined);
  assert.equal(scoped.get(expectedSecretKey(botId)), appSecret);
  assert.equal(secretStore.hasMetadata(botId), true);
  assert.deepEqual(secretStore.read(botId), { appId, appSecret });

  // 标记落盘后再跑是 skipped（幂等）；已迁的库行因 INSERT OR IGNORE 不重复。
  const third = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore,
    legacySecretsDir,
    now: () => 900,
    log,
  });
  assert.deepEqual(third, { skipped: true, copiedRows: 0, migratedSecrets: 0, warnings: 0 });
  assert.equal(Number(feishuDb.prepare('SELECT count(*) AS n FROM feishu_sent').get()!.n), 1);

  feishuDb.close();
  legacyDb.close();
});

test('O2：旧凭据目录读不了（可重试）不写迁移标记，恢复可读后重试成功', (t) => {
  if (process.getuid?.() === 0) return t.skip('root 不受目录权限限制');
  const legacyDb = new DatabaseSync(':memory:');
  createFeishuSchema(legacyDb);
  const botId = 'bot-unreadable-1';
  const appId = 'cli_unreadable0123';
  const appSecret = 'unreadable-legacy-app-secret-0002';

  const legacySecretsDir = makeTemp('legacy-feishu-unreadable-');
  fs.writeFileSync(
    path.join(legacySecretsDir, `${botId}.json`),
    JSON.stringify({ secrets: { APP_ID: { value: appId }, APP_SECRET: { value: appSecret } } }),
    'utf8',
  );
  fs.chmodSync(legacySecretsDir, 0o000);

  const feishuDb = new DatabaseSync(':memory:');
  createFeishuSchema(feishuDb);
  const scoped = new KernelSecretsService().scoped('feishu');
  const secretStore = createFeishuSecretStore(feishuDb, scoped);
  const log = { info() {}, warn() {}, error() {}, debug() {} };

  try {
    const blocked = migrateLegacyFeishuState({
      feishuDb,
      legacyBotDb: legacyDb,
      secretStore,
      legacySecretsDir,
      now: () => 1000,
      log,
    });
    assert.equal(blocked.skipped, false);
    assert.equal(blocked.migratedSecrets, 0);
    assert.equal(blocked.retryPending, true);
    assert.equal(scoped.get(expectedSecretKey(botId)), undefined);
  } finally {
    fs.chmodSync(legacySecretsDir, 0o700);
  }

  const retried = migrateLegacyFeishuState({
    feishuDb,
    legacyBotDb: legacyDb,
    secretStore,
    legacySecretsDir,
    now: () => 1100,
    log,
  });
  assert.equal(retried.skipped, false);
  assert.equal(retried.migratedSecrets, 1);
  assert.equal(scoped.get(expectedSecretKey(botId)), appSecret);

  feishuDb.close();
  legacyDb.close();
});

test('built-in feishu plugin supports load, disable, re-enable, and reload via PluginKernel without stale leaks', async () => {
  const host = makeTestKernelHost({ builtinPluginsDir: path.resolve('kernel-plugins') });
  try {
    await host.kernel.start();

    const loaded = host.kernel.getPlugin('feishu');
    assert.ok(loaded, 'built-in feishu plugin must be discovered');
    assert.equal(loaded.builtin, true);
    assert.equal(loaded.status, 'active');
    assert.ok(host.kernel.root.get('feishu'), 'feishu service must be provided');
    assert.equal(host.kernel.harness.hasTool('feishu_send'), true);
    assert.equal(host.kernel.acp.hasTool('feishu_send'), true);
    assert.ok(host.kernel.channels.getEntryKindSpec('app.feishu-message'));
    assert.equal(host.kernel.channels.isImmutableWakeSource('plugin:feishu:message'), true);
    assert.equal(host.kernel.channels.isImmutableWakeSource('feishu'), true);
    assert.equal(host.requesterResolvers.has('feishu'), true);
    assert.equal((await host.app.request('http://localhost/api/p/feishu/bots/bot-1')).status, 200);

    // Disable -> every registration, service, and route is torn down cleanly.
    const disabled = await host.kernel.updatePluginState('feishu', { enabled: false });
    assert.equal(disabled?.status, 'disabled');
    assert.equal(host.kernel.root.get('feishu'), undefined);
    assert.equal(host.kernel.harness.hasTool('feishu_send'), false);
    assert.equal(host.kernel.acp.hasTool('feishu_send'), false);
    assert.equal(host.kernel.channels.getEntryKindSpec('app.feishu-message'), undefined);
    assert.equal(host.kernel.channels.isImmutableWakeSource('plugin:feishu:message'), false);
    assert.equal(host.kernel.channels.isImmutableWakeSource('feishu'), false);
    assert.equal(host.requesterResolvers.has('feishu'), false);
    assert.equal((await host.app.request('http://localhost/api/p/feishu/bots/bot-1')).status, 404);

    // Re-enable -> everything comes back cleanly.
    const reenabled = await host.kernel.updatePluginState('feishu', { enabled: true });
    assert.equal(reenabled?.status, 'active');
    assert.ok(host.kernel.root.get('feishu'));
    assert.equal(host.kernel.harness.hasTool('feishu_send'), true);
    assert.equal(host.kernel.acp.hasTool('feishu_send'), true);
    assert.ok(host.kernel.channels.getEntryKindSpec('app.feishu-message'));
    assert.equal(host.requesterResolvers.has('feishu'), true);
    assert.equal((await host.app.request('http://localhost/api/p/feishu/bots/bot-1')).status, 200);

    // Reload -> single active instance, zero duplicate registration errors.
    const reloaded = await host.kernel.reloadPlugin('feishu');
    assert.equal(reloaded?.status, 'active');
    assert.ok(host.kernel.root.get('feishu'));
    assert.equal(host.kernel.harness.hasTool('feishu_send'), true);
    assert.equal(host.kernel.acp.hasTool('feishu_send'), true);
    assert.equal((await host.app.request('http://localhost/api/p/feishu/bots/bot-1')).status, 200);
  } finally {
    await host.close();
  }
});

test('O4：热重载 / 重新启用（无进程重启）时 start() 复位残留 sending 行，且不破坏 boot 语义', async () => {
  const host = makeTestKernelHost({ builtinPluginsDir: path.resolve('kernel-plugins') });
  try {
    await host.kernel.start();
    await host.kernel.lifecycle.runReady();
    const feishuDbFile = path.join(host.storageDir, 'feishu', 'feishu.db');
    assert.ok(fs.existsSync(feishuDbFile), 'feishu.db 应该在 plugin-data/feishu 下');
    const seedSending = () => {
      const db = new DatabaseSync(feishuDbFile);
      try {
        db.prepare(
          `INSERT OR REPLACE INTO feishu_messages
             (bot_id, message_id, chat_id, epoch, sender_open_id, sender_name, body, status, engine, created_at)
           VALUES ('bot-o4', 'om_o4', 'oc_o4', 1, 'ou_owner', 'Alice', 'hi', 'sending', 'native', 1)`,
        ).run();
        db.prepare(
          `INSERT OR REPLACE INTO feishu_outbox
             (bot_id, request_id, chat_id, epoch, status, text, image_name, parts_sent, error, created_at)
           VALUES ('bot-o4', 'req_o4', 'oc_o4', 1, 'sending', 'out', '', 0, '', 1)`,
        ).run();
      } finally {
        db.close();
      }
    };
    const readStatuses = () => {
      const db = new DatabaseSync(feishuDbFile, { readOnly: true });
      try {
        const msg = db
          .prepare("SELECT status, ambiguous FROM feishu_messages WHERE message_id = 'om_o4'")
          .get() as { status: string; ambiguous: number } | undefined;
        const out = db
          .prepare("SELECT status FROM feishu_outbox WHERE request_id = 'req_o4'")
          .get() as { status: string } | undefined;
        return { msg, out };
      } finally {
        db.close();
      }
    };
    const waitForReset = async () => {
      const deadline = Date.now() + 2000;
      for (;;) {
        const { msg, out } = readStatuses();
        if (msg?.status === 'ready' && msg.ambiguous === 1 && out?.status === 'unknown') return;
        if (Date.now() > deadline) throw new Error(`sending 行没有复位: ${JSON.stringify({ msg, out })}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    // boot 语义：本实例已经过 dropStaleOnBoot（onBeforeResume），此后进入 sending 的在途行不能被 start() 再复位（会重发）。
    const provided = host.kernel.root.get('feishu') as {
      service: { dropStaleOnBoot(): Promise<void>; start(): Promise<void> };
    };
    await provided.service.dropStaleOnBoot();
    seedSending();
    await provided.service.start();
    const inFlight = readStatuses();
    assert.equal(inFlight.msg?.status, 'sending', 'boot 后 start() 不得复位在途 sending 行（会重发）');
    assert.equal(inFlight.msg?.ambiguous, 0);
    assert.equal(inFlight.out?.status, 'sending');

    // 禁用→启用：新实例没有经过 onBeforeResume，start() 要像 boot 一样复位残留 sending 行。
    await host.kernel.updatePluginState('feishu', { enabled: false });
    seedSending();
    await host.kernel.updatePluginState('feishu', { enabled: true });
    await waitForReset();

    // 热重载：同样是新实例，start() 复位。
    seedSending();
    await host.kernel.reloadPlugin('feishu');
    await waitForReset();
  } finally {
    await host.close();
  }
});

test('generic third-party channel plugin works end-to-end on new primitives with zero Feishu code', async () => {
  const host = makeTestKernelHost();
  const pluginDir = path.join(host.pluginsDir, 'chat-demo');
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = {
    id: 'chat-demo',
    name: 'Chat Demo',
    version: '1.0.0',
    description: 'Generic channel test plugin',
    entry: 'index.ts',
  };
  const source = `
import { defineKernelPlugin } from 'pi-bot/kernel';

export default defineKernelPlugin({
  name: 'chat-demo',
  inject: ['channels', 'acp', 'approvals', 'lifecycle', 'uploads', 'events'],
  apply(ctx) {
    const calls: string[] = [];
    const settled: Array<{ sourceId: string; disposition: string }> = [];
    const withdrawn: string[] = [];

    const offWake = ctx.channels.registerWakeSource('chat-demo', 'plugin:chat-demo:msg', {
      isActionable: (id) => id === 'm-ok',
      onSettle: (sourceId, disposition) => { settled.push({ sourceId, disposition }); return true; },
      onSwitchToNative: () => { calls.push('switch'); },
      defaultDiscardDisposition: 'cancel',
      immutable: true,
    });
    const offReceipt = ctx.channels.registerReceiptHandler('chat-demo', {
      matchRequestId: (id) => id.startsWith('chat-demo:'),
      markWithdrawn: (id) => { withdrawn.push(id); },
      clearWithdrawn: () => {},
      recoverWithdrawn: () => {},
    });
    const offEntry = ctx.channels.registerEntryKind('chat-demo', 'app.chat-demo-message', {
      immutable: true,
      standalone: true,
      project: (record) => {
        const d = (record.data ?? {}) as { sender?: string; text?: string };
        return {
          text: 'Demo · ' + String(d.sender ?? '') + ': ' + String(d.text ?? ''),
          pluginData: { sender: String(d.sender ?? ''), text: String(d.text ?? '') },
          standalone: true,
        };
      },
    });
    const offSection = ctx.acp.registerPromptSection({
      pluginId: 'chat-demo',
      id: 'chat-demo:rules',
      tag: 'chat-demo-rules',
      sessionKinds: ['dm'],
      render: (context) => 'rules for ' + context.botId,
    });
    const offReq = ctx.approvals.registerRequesterResolver('chat-demo', async (call) => {
      if (call.conversationId === '42') {
        return { source: 'chat-demo', sourceLabel: '演示聊天', name: 'Alice', role: 'external' };
      }
      return null;
    });

    const disposers = [
      offWake,
      offReceipt,
      offEntry,
      offSection,
      offReq,
      ctx.lifecycle.onBeforeResume('chat-demo', () => { calls.push('beforeResume'); }),
      ctx.lifecycle.onReady('chat-demo', () => { calls.push('ready'); }),
      ctx.lifecycle.onBeforeStop('chat-demo', () => { calls.push('beforeStop'); }),
      ctx.lifecycle.onBotPurged('chat-demo', (botId, reason) => { calls.push('purge:' + botId + ':' + reason); }),
      ctx.lifecycle.onRetention('chat-demo', () => { calls.push('retention'); }),
      ctx.lifecycle.onConversationRunEnded('chat-demo', ({ botId }) => { calls.push('runEnded:' + botId); }),
    ];

    ctx.provide('chatDemo', {
      calls,
      settled,
      withdrawn,
      detectMime: (bytes: Uint8Array) => ctx.uploads.detectImageMime(bytes),
      emitOwn: (payload: Record<string, unknown>) =>
        ctx.events.publish({ type: 'plugin_event', data: { pluginId: 'chat-demo', topic: 'ping', payload } }),
      emitSpoofed: () =>
        ctx.events.publish({ type: 'plugin_event', data: { pluginId: 'other-plugin', topic: 'spoof', payload: {} } }),
    });

    ctx.effect(() => () => {
      for (const off of disposers.reverse()) off();
    });
  },
});
`;
  assert.equal(/feishu|lark/i.test(source), false, 'generic demo plugin must contain zero Feishu/Lark code');
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(pluginDir, 'index.ts'), source, 'utf8');

  try {
    await host.kernel.presetPluginState('chat-demo', { enabled: true });
    await host.kernel.start();
    const demo = host.kernel.root.get('chatDemo') as {
      calls: string[];
      settled: Array<{ sourceId: string; disposition: string }>;
      withdrawn: string[];
      detectMime: (bytes: Uint8Array) => { mime: string; ext: string } | undefined;
      emitOwn: (payload: Record<string, unknown>) => void;
      emitSpoofed: () => void;
    };
    assert.ok(demo, 'chatDemo service must be provided');

    // Lifecycle hooks fire cleanly.
    await host.kernel.lifecycle.runBeforeResume();
    await host.kernel.lifecycle.runReady();
    await host.kernel.lifecycle.notifyBotPurged('bot-1', 'deleted');
    await host.kernel.lifecycle.runRetention();
    host.kernel.lifecycle.notifyConversationRunEnded({ botId: 'bot-1', conversationId: '42', engine: 'native' });
    await host.kernel.lifecycle.runBeforeStop();
    assert.deepEqual(demo.calls, [
      'beforeResume',
      'ready',
      'purge:bot-1:deleted',
      'retention',
      'runEnded:bot-1',
      'beforeStop',
    ]);

    // Upload MIME sniffing via generic ctx.uploads primitive.
    assert.deepEqual(demo.detectMime(PNG_HEADER), { mime: 'image/png', ext: '.png' });

    // Entry kind projection & immutability.
    const spec = host.kernel.channels.getEntryKindSpec('app.chat-demo-message');
    assert.equal(spec?.immutable, true);
    assert.equal(spec?.standalone, true);
    assert.deepEqual(
      spec?.project?.({ id: 1, conversationId: 1, kind: 'app.chat-demo-message', data: { sender: 'Bob', text: 'yo' } } as never),
      { text: 'Demo · Bob: yo', pluginData: { sender: 'Bob', text: 'yo' }, standalone: true },
    );

    // ACP prompt section scoped to dm only.
    const dmSections = host.kernel.acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: '42', sessionKind: 'dm' });
    assert.equal(dmSections.length, 1);
    assert.equal(await dmSections[0]!.render({ botId: 'bot-1', conversationId: '42', sessionKind: 'dm' }), 'rules for bot-1');
    const subSections = host.kernel.acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: '42', sessionKind: 'subagent' });
    assert.equal(subSections.length, 0);

    // Generic approval requester resolver.
    const resolver = host.requesterResolvers.get('chat-demo');
    assert.ok(resolver);
    assert.deepEqual(await resolver({ conversationId: '42' }), {
      source: 'chat-demo',
      sourceLabel: '演示聊天',
      name: 'Alice',
      role: 'external',
    });
    assert.equal(await resolver({ conversationId: '99' }), null);

    // Wake source & receipt handler.
    assert.equal(host.kernel.channels.isImmutableWakeSource('plugin:chat-demo:msg'), true);
    const wake = host.kernel.channels.getWakeSourceHandler('plugin:chat-demo:msg');
    assert.ok(wake);
    assert.equal(wake.defaultDiscardDisposition, 'cancel');
    assert.equal(wake.isActionable?.('m-ok'), true);
    assert.equal(wake.isActionable?.('m-no'), false);
    wake.onSettle?.('m-ok', 'cancel', 123);
    assert.deepEqual(demo.settled, [{ sourceId: 'm-ok', disposition: 'cancel' }]);
    assert.equal(host.kernel.channels.markWithdrawnReceipt('chat-demo:r1'), true);
    assert.deepEqual(demo.withdrawn, ['chat-demo:r1']);

    // Event publishing fenced to own pluginId.
    demo.emitOwn({ hello: 'world' });
    assert.equal(host.publishedEvents.length, 1);
    assert.equal(host.publishedEvents[0]!.data.pluginId, 'chat-demo');
    assert.throws(() => demo.emitSpoofed(), /pluginId|spoof|mismatch|another plugin/i);

    // Disable tears down every registration cleanly.
    await host.kernel.updatePluginState('chat-demo', { enabled: false });
    assert.equal(host.kernel.channels.getEntryKindSpec('app.chat-demo-message'), undefined);
    assert.equal(host.kernel.channels.isImmutableWakeSource('plugin:chat-demo:msg'), false);
    assert.equal(host.requesterResolvers.has('chat-demo'), false);
    assert.equal(host.kernel.acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: '42', sessionKind: 'dm' }).length, 0);
  } finally {
    await host.close();
  }
});
