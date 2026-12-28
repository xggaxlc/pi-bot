import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KernelPluginsDb } from '../src/db/kernel-plugins.js';
import { normalizePlatformWidePluginState } from '../src/domain/plugin-scope.js';
import { PluginKernel, validateKernelPluginManifest } from '../src/kernel/index.js';
import { REPO_BUILTIN_KERNEL_PLUGINS_DIR } from '../src/kernel/manifest.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePlugin(
  root: string,
  id: string,
  manifestExtra: Record<string, unknown>,
  code: string,
): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id,
        name: id,
        version: '1.0.0',
        description: `test plugin ${id}`,
        entry: 'index.mjs',
        ...manifestExtra,
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'index.mjs'), code, 'utf8');
  return dir;
}

test('validateKernelPluginManifest validates optional platformWide boolean', () => {
  const base = {
    id: 'demo-plugin',
    name: 'Demo',
    version: '1.0.0',
    description: 'Demo plugin',
    entry: 'index.ts',
  };

  const omitted = validateKernelPluginManifest(base);
  assert.equal(omitted.ok, true);
  if (omitted.ok) assert.equal('platformWide' in omitted.manifest, false);

  const isTrue = validateKernelPluginManifest({ ...base, platformWide: true });
  assert.equal(isTrue.ok, true);
  if (isTrue.ok) assert.equal(isTrue.manifest.platformWide, true);

  const isFalse = validateKernelPluginManifest({ ...base, platformWide: false });
  assert.equal(isFalse.ok, true);
  if (isFalse.ok) assert.equal(isFalse.manifest.platformWide, false);

  for (const invalid of ['true', 1, null, {}, []]) {
    const res = validateKernelPluginManifest({ ...base, platformWide: invalid });
    assert.equal(res.ok, false, `expected ${JSON.stringify(invalid)} to fail`);
    if (!res.ok) assert.ok(res.errors.some((e) => e.includes('platformWide')));
  }
});

test('normalizePlatformWidePluginState normalizes selected, deny, off, global and explicit enabled', () => {
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'global' }),
    { enabled: true, scope: { scope: 'global' }, changed: false },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(false, { scope: 'global' }),
    { enabled: false, scope: { scope: 'global' }, changed: false },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'selected', bots: ['bot-a'] }),
    { enabled: true, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(false, { scope: 'selected', bots: ['bot-a'] }),
    { enabled: false, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'global', deny: ['bot-a'] }),
    { enabled: true, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'selected', bots: ['bot-a'], deny: ['bot-b'] }),
    { enabled: true, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'off' }),
    { enabled: false, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(false, { scope: 'off' }),
    { enabled: false, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(false, { scope: 'off' }, true),
    { enabled: true, scope: { scope: 'global' }, changed: true },
  );
  assert.deepEqual(
    normalizePlatformWidePluginState(true, { scope: 'off' }, false),
    { enabled: false, scope: { scope: 'global' }, changed: true },
  );
});

test('built-in manifests mark exactly the four platformWide plugins', () => {
  const expectedTrue = ['app-skins', 'cc-remote', 'external-mcp-tools', 'desktop'];
  const expectedUnset = ['feishu', 'perf-metrics'];

  for (const id of expectedTrue) {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, id, 'plugin.json'), 'utf8'));
    const validated = validateKernelPluginManifest(raw);
    assert.equal(validated.ok, true, `${id} manifest must be valid`);
    assert.equal(raw.platformWide, true, `${id} must set platformWide: true`);
  }
  for (const id of expectedUnset) {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, id, 'plugin.json'), 'utf8'));
    const validated = validateKernelPluginManifest(raw);
    assert.equal(validated.ok, true, `${id} manifest must be valid`);
    assert.equal(raw.platformWide, undefined, `${id} must not set platformWide`);
  }
});

test('PluginKernel normalizes platformWide state on load and update while leaving regular plugins untouched', async (t) => {
  const tmp = makeTmpDir('pi-bot-platform-wide-');
  const builtinDir = path.join(tmp, 'builtin');
  const pluginsDir = path.join(tmp, 'plugins');
  const dataDir = path.join(tmp, 'data');
  const dbFile = path.join(tmp, 'kernel.db');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  const markerFile = (id: string) => path.join(tmp, `${id}.log`);
  const pluginCode = (id: string) => `
    import fs from 'node:fs';
    export default {
      apply(ctx) {
        fs.appendFileSync(${JSON.stringify(markerFile(id))}, 'start\\n');
        ctx.effect(() => () => {
          fs.appendFileSync(${JSON.stringify(markerFile(id))}, 'stop\\n');
        });
      },
    };
  `;

  writePlugin(builtinDir, 'pw-selected', { platformWide: true }, pluginCode('pw-selected'));
  writePlugin(builtinDir, 'pw-deny', { platformWide: true }, pluginCode('pw-deny'));
  writePlugin(builtinDir, 'pw-off', { platformWide: true }, pluginCode('pw-off'));
  writePlugin(builtinDir, 'pw-global', { platformWide: true }, pluginCode('pw-global'));
  writePlugin(pluginsDir, 'reg-selected', {}, pluginCode('reg-selected'));
  writePlugin(pluginsDir, 'reg-off', {}, pluginCode('reg-off'));

  // Seed persisted legacy registry states + config + botConfigs before kernel starts.
  const seedDb = new KernelPluginsDb(dbFile);
  seedDb.upsertRegistry({ pluginId: 'pw-selected', enabled: true, scope: { scope: 'selected', bots: ['bot-a'] }, config: { k: 'sel' }, now: 100 });
  seedDb.setBotConfig('pw-selected', 'bot-a', { perBot: 1 }, 100);
  seedDb.upsertRegistry({ pluginId: 'pw-deny', enabled: true, scope: { scope: 'global', deny: ['bot-b'] }, config: { k: 'deny' }, now: 100 });
  seedDb.upsertRegistry({ pluginId: 'pw-off', enabled: true, scope: { scope: 'off' }, config: { k: 'off' }, now: 100 });
  seedDb.setBotConfig('pw-off', 'bot-a', { perBot: 2 }, 100);
  seedDb.upsertRegistry({ pluginId: 'pw-global', enabled: true, scope: { scope: 'global' }, config: { k: 'glb' }, now: 100 });
  seedDb.upsertRegistry({ pluginId: 'reg-selected', enabled: true, scope: { scope: 'selected', bots: ['bot-a'] }, config: { k: 'rsel' }, now: 100 });
  seedDb.upsertRegistry({ pluginId: 'reg-off', enabled: true, scope: { scope: 'off' }, config: { k: 'roff' }, now: 100 });
  seedDb.close();

  const kernel = new PluginKernel({ builtinPluginsDir: builtinDir, pluginsDir, dataDir, dbFile, safeMode: false });
  await kernel.start();
  t.after(async () => {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // platformWide views carry platformWide: true; regular plugins omit it
  assert.equal(kernel.getPlugin('pw-selected')?.platformWide, true);
  assert.equal(kernel.getPlugin('reg-selected')?.platformWide, undefined);

  // selected and deny normalize to global, keep enabled and configs/botConfigs
  const pwSelected = kernel.getPlugin('pw-selected');
  assert.equal(pwSelected?.enabled, true);
  assert.deepEqual(pwSelected?.scope, { scope: 'global' });
  assert.deepEqual(pwSelected?.config, { k: 'sel' });
  assert.deepEqual(pwSelected?.botConfigs, { 'bot-a': { perBot: 1 } });
  assert.equal(pwSelected?.status, 'active');

  const pwDeny = kernel.getPlugin('pw-deny');
  assert.equal(pwDeny?.enabled, true);
  assert.deepEqual(pwDeny?.scope, { scope: 'global' });
  assert.deepEqual(pwDeny?.config, { k: 'deny' });
  assert.equal(pwDeny?.status, 'active');

  // off normalizes to enabled: false + global, plugin never started, config/botConfigs preserved
  const pwOff = kernel.getPlugin('pw-off');
  assert.equal(pwOff?.enabled, false);
  assert.deepEqual(pwOff?.scope, { scope: 'global' });
  assert.deepEqual(pwOff?.config, { k: 'off' });
  assert.deepEqual(pwOff?.botConfigs, { 'bot-a': { perBot: 2 } });
  assert.equal(pwOff?.status, 'disabled');
  assert.equal(fs.existsSync(markerFile('pw-off')), false, 'pw-off must not run on load');

  // Already-global plugin must NOT be rewritten on load (updatedAt stays 100)
  const pwGlobal = kernel.getPlugin('pw-global');
  assert.equal(pwGlobal?.updatedAt, 100);
  assert.deepEqual(pwGlobal?.scope, { scope: 'global' });

  // Regular plugins keep selected and off unchanged
  const regSelected = kernel.getPlugin('reg-selected');
  assert.equal(regSelected?.enabled, true);
  assert.deepEqual(regSelected?.scope, { scope: 'selected', bots: ['bot-a'] });
  const regOff = kernel.getPlugin('reg-off');
  assert.equal(regOff?.enabled, true);
  assert.deepEqual(regOff?.scope, { scope: 'off' });

  // Re-enabling pw-off starts it normally
  await kernel.updatePluginState('pw-off', { enabled: true });
  assert.equal(kernel.getPlugin('pw-off')?.enabled, true);
  assert.equal(kernel.getPlugin('pw-off')?.status, 'active');
  assert.equal(fs.readFileSync(markerFile('pw-off'), 'utf8'), 'start\n');

  // Updating pw-off with scope: 'off' (no enabled) disables AND disposes it, storing scope: 'global'
  await kernel.updatePluginState('pw-off', { scope: { scope: 'off' } });
  assert.equal(kernel.getPlugin('pw-off')?.enabled, false);
  assert.equal(kernel.getPlugin('pw-off')?.status, 'disabled');
  assert.deepEqual(kernel.getPlugin('pw-off')?.scope, { scope: 'global' });
  assert.equal(fs.readFileSync(markerFile('pw-off'), 'utf8'), 'start\nstop\n');

  // Updating pw-off with scope: 'off' AND explicit enabled: true enables AND starts it, storing scope: 'global'
  await kernel.updatePluginState('pw-off', { scope: { scope: 'off' }, enabled: true });
  assert.equal(kernel.getPlugin('pw-off')?.enabled, true);
  assert.equal(kernel.getPlugin('pw-off')?.status, 'active');
  assert.deepEqual(kernel.getPlugin('pw-off')?.scope, { scope: 'global' });
  assert.equal(fs.readFileSync(markerFile('pw-off'), 'utf8'), 'start\nstop\nstart\n');

  // Updating pw-off with selected / deny normalizes back to global while keeping enabled
  await kernel.updatePluginState('pw-off', { scope: { scope: 'selected', bots: ['bot-a'] } });
  assert.equal(kernel.getPlugin('pw-off')?.enabled, true);
  assert.deepEqual(kernel.getPlugin('pw-off')?.scope, { scope: 'global' });
  await kernel.updatePluginState('pw-off', { scope: { scope: 'global', deny: ['bot-b'] } });
  assert.equal(kernel.getPlugin('pw-off')?.enabled, true);
  assert.deepEqual(kernel.getPlugin('pw-off')?.scope, { scope: 'global' });

  // Non-platformWide plugin keeps scope: 'off' with enabled: true on update
  await kernel.updatePluginState('reg-selected', { scope: { scope: 'off' } });
  assert.equal(kernel.getPlugin('reg-selected')?.enabled, true);
  assert.deepEqual(kernel.getPlugin('reg-selected')?.scope, { scope: 'off' });
});
