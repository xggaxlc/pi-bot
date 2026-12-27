import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { KernelPluginsDb, type KernelPluginRegistryRow } from '../src/db/kernel-plugins.js';

function makeTempDbDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-kernel-db-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function closeQuietly(db: KernelPluginsDb): void {
  try {
    db.close();
  } catch {
    // already closed by the test
  }
}

test('deleteRegistry removes only the kernel_plugin_registry row and keeps kernel_plugin_bot_config intact', (t) => {
  const dir = makeTempDbDir(t);
  const dbFile = path.join(dir, 'kernel-plugins.db');
  let db = new KernelPluginsDb(dbFile);
  t.after(() => closeQuietly(db));

  db.upsertRegistry({
    pluginId: 'demo-plugin',
    enabled: true,
    scope: { scope: 'selected', bots: ['bot-a', 'bot-b'], deny: ['bot-c'] },
    config: { nested: { a: 1, b: [true, 'x'] }, tag: 'v1' },
    now: 1_700_000_000_000,
  });
  db.upsertRegistry({ pluginId: 'other-plugin', enabled: true, now: 1_700_000_000_100 });
  db.setBotConfig('demo-plugin', 'bot-a', { greeting: 'hi', deep: { n: 2 } }, 1_700_000_000_200);
  db.setBotConfig('demo-plugin', 'bot-b', { greeting: 'yo' }, 1_700_000_000_300);
  db.setBotConfig('other-plugin', 'bot-a', { keep: true }, 1_700_000_000_400);

  assert.ok(db.getRegistry('demo-plugin'), 'precondition: registry row exists before delete');

  db.deleteRegistry('demo-plugin');

  assert.equal(db.getRegistry('demo-plugin'), undefined, 'registry row is gone from the in-memory read path');
  assert.equal(db.getRegistry('other-plugin')?.pluginId, 'other-plugin', 'other registry rows untouched');
  assert.deepEqual(
    db.listBotConfigs('demo-plugin'),
    { 'bot-a': { greeting: 'hi', deep: { n: 2 } }, 'bot-b': { greeting: 'yo' } },
    'bot_config rows for the plugin survive deleteRegistry',
  );
  assert.deepEqual(db.getBotConfig('other-plugin', 'bot-a'), { keep: true });

  // Verify persistence from a fresh connection on the same file: only the registry row was deleted.
  closeQuietly(db);
  db = new KernelPluginsDb(dbFile);
  assert.equal(db.getRegistry('demo-plugin'), undefined);
  assert.equal(db.getRegistry('other-plugin')?.pluginId, 'other-plugin');
  assert.deepEqual(db.listBotConfigs('demo-plugin'), {
    'bot-a': { greeting: 'hi', deep: { n: 2 } },
    'bot-b': { greeting: 'yo' },
  });
  assert.deepEqual(db.getBotConfig('other-plugin', 'bot-a'), { keep: true });

  // Control: deletePluginData keeps its original behavior and DOES remove bot_config rows
  // (proves the fixture actually exercises the bot_config table).
  db.upsertRegistry({ pluginId: 'demo-plugin', enabled: true, now: 1_700_000_000_500 });
  assert.deepEqual(db.listBotConfigs('demo-plugin'), {
    'bot-a': { greeting: 'hi', deep: { n: 2 } },
    'bot-b': { greeting: 'yo' },
  });
  db.deletePluginData('demo-plugin');
  assert.equal(db.getRegistry('demo-plugin'), undefined);
  assert.deepEqual(db.listBotConfigs('demo-plugin'), {}, 'deletePluginData still deletes bot_config rows');
  assert.deepEqual(db.getBotConfig('other-plugin', 'bot-a'), { keep: true });
});

test('restoreRegistry restores an exact snapshot after a preset override (enabled/scope/config/timestamps)', (t) => {
  const dir = makeTempDbDir(t);
  const dbFile = path.join(dir, 'kernel-plugins.db');
  let db = new KernelPluginsDb(dbFile);
  t.after(() => closeQuietly(db));

  const installedAt = 1_700_000_000_000;
  const updatedAt = 1_700_000_005_000;
  db.upsertRegistry({
    pluginId: 'demo-plugin',
    enabled: true,
    scope: { scope: 'selected', bots: ['bot-a'], deny: ['bot-z'] },
    config: { nested: { a: 1, list: [1, 2, { deep: 'yes' }] }, tag: 'v1' },
    now: installedAt,
  });
  db.upsertRegistry({ pluginId: 'demo-plugin', now: updatedAt });
  db.upsertRegistry({ pluginId: 'other-plugin', enabled: true, now: installedAt + 1 });
  db.setBotConfig('demo-plugin', 'bot-a', { keep: 'me' }, updatedAt + 1);

  const snapshot = db.getRegistry('demo-plugin');
  assert.ok(snapshot);
  const prev: KernelPluginRegistryRow = structuredClone(snapshot);
  assert.equal(prev.installedAt, installedAt);
  assert.equal(prev.updatedAt, updatedAt);

  // Simulate presetPluginState overriding enabled/scope/config and bumping updated_at.
  db.upsertRegistry({
    pluginId: 'demo-plugin',
    enabled: false,
    scope: { scope: 'off' },
    config: { nested: { a: 999 }, tag: 'v2' },
    now: updatedAt + 10_000,
  });
  const dirty = db.getRegistry('demo-plugin');
  assert.ok(dirty);
  assert.equal(dirty.enabled, false);
  assert.deepEqual(dirty.scope, { scope: 'off' });
  assert.deepEqual(dirty.config, { nested: { a: 999 }, tag: 'v2' });
  assert.equal(dirty.updatedAt, updatedAt + 10_000);
  assert.notDeepEqual(dirty, prev);

  db.restoreRegistry(prev);

  assert.deepEqual(db.getRegistry('demo-plugin'), prev);
  assert.deepEqual(db.listBotConfigs('demo-plugin'), { 'bot-a': { keep: 'me' } });
  assert.equal(db.getRegistry('other-plugin')?.pluginId, 'other-plugin');

  // Fresh connection: the restored row round-trips through JSON serialization identically.
  closeQuietly(db);
  db = new KernelPluginsDb(dbFile);
  assert.deepEqual(db.getRegistry('demo-plugin'), prev);
  assert.deepEqual(db.listBotConfigs('demo-plugin'), { 'bot-a': { keep: 'me' } });
});

test('restoreRegistry re-inserts a deleted row and flips enabled false -> true', (t) => {
  const dir = makeTempDbDir(t);
  const db = new KernelPluginsDb(path.join(dir, 'kernel-plugins.db'));
  t.after(() => db.close());

  db.upsertRegistry({
    pluginId: 'off-plugin',
    enabled: false,
    scope: { scope: 'global' },
    config: { mode: 'quiet' },
    now: 1_700_000_100_000,
  });
  const snapshot = db.getRegistry('off-plugin');
  assert.ok(snapshot);
  const prev = structuredClone(snapshot);
  assert.equal(prev.enabled, false);

  // Simulate a first-install style single-row delete (restoreRegistry must upsert it back).
  db.deleteRegistry('off-plugin');
  assert.equal(db.getRegistry('off-plugin'), undefined);

  db.restoreRegistry(prev);
  assert.deepEqual(db.getRegistry('off-plugin'), prev);

  // Enabled false -> true flip after override, then restore back to false.
  db.upsertRegistry({ pluginId: 'off-plugin', enabled: true, now: 1_700_000_200_000 });
  assert.equal(db.getRegistry('off-plugin')?.enabled, true);
  db.restoreRegistry(prev);
  assert.deepEqual(db.getRegistry('off-plugin'), prev);
  assert.equal(db.getRegistry('off-plugin')?.enabled, false);
});

test('deleteRegistry is idempotent for missing ids and does not disturb other rows', (t) => {
  const dir = makeTempDbDir(t);
  const db = new KernelPluginsDb(path.join(dir, 'kernel-plugins.db'));
  t.after(() => db.close());

  db.upsertRegistry({ pluginId: 'present', enabled: true, now: 1_700_000_300_000 });
  db.setBotConfig('present', 'bot-a', { a: 1 }, 1_700_000_300_001);

  assert.doesNotThrow(() => db.deleteRegistry('never-installed'));
  assert.doesNotThrow(() => db.deleteRegistry('never-installed'));
  db.deleteRegistry('present');
  assert.doesNotThrow(() => db.deleteRegistry('present'));
  assert.doesNotThrow(() => db.deleteRegistry(''));

  assert.equal(db.getRegistry('present'), undefined);
  assert.deepEqual(db.getBotConfig('present', 'bot-a'), { a: 1 });
});

test('restoreRegistry throws on a null/undefined snapshot (caller must branch: deleteRegistry when no prev row)', (t) => {
  const dir = makeTempDbDir(t);
  const db = new KernelPluginsDb(path.join(dir, 'kernel-plugins.db'));
  t.after(() => db.close());

  assert.throws(() => db.restoreRegistry(undefined as unknown as KernelPluginRegistryRow), /snapshot/);
  assert.throws(() => db.restoreRegistry(null as unknown as KernelPluginRegistryRow), /snapshot/);
  assert.throws(() => db.restoreRegistry({} as unknown as KernelPluginRegistryRow), /snapshot/);
});

test('restoreRegistry rejects non-finite installedAt/updatedAt timestamps', (t) => {
  const dir = makeTempDbDir(t);
  const db = new KernelPluginsDb(path.join(dir, 'kernel-plugins.db'));
  t.after(() => db.close());

  db.upsertRegistry({ pluginId: 'bad-ts-plugin', now: 1_700_000_400_000 });
  const snapshot = db.getRegistry('bad-ts-plugin');
  assert.ok(snapshot);
  for (const patch of [
    { installedAt: Number.NaN },
    { updatedAt: Number.NaN },
    { installedAt: Number.POSITIVE_INFINITY },
    { updatedAt: Number.NEGATIVE_INFINITY },
    { installedAt: '1700000000000' as unknown as number },
  ]) {
    assert.throws(
      () => db.restoreRegistry({ ...snapshot, ...patch }),
      /finite installedAt\/updatedAt/,
    );
  }
  db.restoreRegistry(snapshot);
  assert.deepEqual(db.getRegistry('bad-ts-plugin'), snapshot);
});
