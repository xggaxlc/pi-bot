import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KernelPluginsDb } from '../src/db/kernel-plugins.js';
import { normalizePlatformWidePluginState } from '../src/domain/plugin-scope.js';
import { computePresetPluginState } from '../src/kernel/creator/creator-state.js';
import { KernelPluginCreatorService, PluginKernel, validateKernelPluginManifest } from '../src/kernel/index.js';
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
  const expectedUnset = ['feishu', 'perf-metrics', 'webhooks'];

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

test('computePresetPluginState respects platformWide normalization and preserves regular plugin semantics', () => {
  const legacyOff = { enabled: true, scope: { scope: 'off' as const }, config: { keep: 1 } };
  const legacyDisabledOff = { enabled: false, scope: { scope: 'off' as const }, config: { keep: 1 } };
  const legacyGlobal = { enabled: true, scope: { scope: 'global' as const }, config: { keep: 1 } };
  const legacySelected = { enabled: true, scope: { scope: 'selected' as const, bots: ['bot-a'], deny: ['bot-b'] }, config: { keep: 1 } };

  // platformWide: true
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyOff, { enabled: true }, { platformWide: true }),
    { enabled: true, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyOff, {}, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyDisabledOff, {}, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyDisabledOff, { enabled: true }, { platformWide: true }),
    { enabled: true, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyOff, { config: { next: 2 } }, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: { keep: 1, next: 2 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyOff, { enabled: true, scope: { scope: 'off' } }, { platformWide: true }),
    { enabled: true, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyGlobal, { enabled: false }, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', legacyGlobal, { scope: { scope: 'off' } }, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: { keep: 1 } },
  );
  assert.equal(
    computePresetPluginState('pw-demo', legacyGlobal, {}, { platformWide: true }),
    undefined,
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', undefined, {}, { platformWide: true }),
    { enabled: true, scope: { scope: 'global' }, config: {} },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', undefined, { scope: { scope: 'off' } }, { platformWide: true }),
    { enabled: false, scope: { scope: 'global' }, config: {} },
  );
  assert.deepEqual(
    computePresetPluginState('pw-demo', undefined, { enabled: true, scope: { scope: 'off' } }, { platformWide: true }),
    { enabled: true, scope: { scope: 'global' }, config: {} },
  );

  // Regular plugin (platformWide false/omitted) keeps existing semantics
  assert.deepEqual(
    computePresetPluginState('reg-demo', legacyOff, { enabled: true }),
    { enabled: true, scope: { scope: 'off' }, config: { keep: 1 } },
  );
  assert.equal(
    computePresetPluginState('reg-demo', legacyOff, {}),
    undefined,
  );
  assert.deepEqual(
    computePresetPluginState('reg-demo', legacySelected, { enabled: false }, { platformWide: false }),
    { enabled: false, scope: { scope: 'selected', bots: ['bot-a'], deny: ['bot-b'] }, config: { keep: 1 } },
  );
});

test('applyDraft overwrite normalizes platformWide state consistently with updatePluginState (issue #1179)', async (t) => {
  const tmp = makeTmpDir('pi-bot-pw-overwrite-');
  const builtinDir = path.join(tmp, 'builtin');
  const pluginsDir = path.join(tmp, 'plugins');
  const draftsDir = path.join(tmp, 'drafts');
  const backupsDir = path.join(tmp, 'backups');
  const trashDir = path.join(tmp, 'trash');
  const dataDir = path.join(tmp, 'data');
  const dbFile = path.join(tmp, 'kernel.db');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  const kernel = new PluginKernel({ builtinPluginsDir: builtinDir, pluginsDir, dataDir, dbFile, safeMode: false });
  const creator = new KernelPluginCreatorService({ kernel, pluginsDir, draftsDir, backupsDir, trashDir });
  await kernel.start();
  t.after(async () => {
    await kernel.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const markerFile = (id: string) => path.join(tmp, `${id}.log`);
  const draftFiles = (
    id: string,
    version: string,
    extraManifest: Record<string, unknown> = {},
  ) => ({
    'plugin.json': JSON.stringify({
      id,
      name: id,
      version,
      description: `test plugin ${id}`,
      entry: 'index.mjs',
      ...extraManifest,
    }),
    'index.mjs': `
      import fs from 'node:fs';
      export default {
        apply(ctx) {
          fs.appendFileSync(${JSON.stringify(markerFile(id))}, 'start:${version}\\n');
          ctx.effect(() => () => {
            fs.appendFileSync(${JSON.stringify(markerFile(id))}, 'stop:${version}\\n');
          });
        },
      };
    `,
  });

  const readMarker = (id: string) =>
    fs.existsSync(markerFile(id)) ? fs.readFileSync(markerFile(id), 'utf8') : '';

  // Scenario A: regular v1 (enabled:true, scope:off) -> platformWide v2 with explicit enable:true (no scope)
  {
    const id = 'pw-scn-a';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    const v1 = await creator.applyDraft({ id, enable: true, scope: { scope: 'off' }, config: { keep: 'v1' } });
    assert.equal(v1.ok, true);
    kernel.db.setBotConfig(id, 'bot-a', { perBot: 1 });
    assert.equal(kernel.getPlugin(id)?.enabled, true);
    assert.deepEqual(kernel.getPlugin(id)?.scope, { scope: 'off' });

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0', { platformWide: true }) });
    const v2 = await creator.applyDraft({ id, enable: true });
    assert.equal(v2.ok, true);
    assert.equal(v2.reloaded, true);
    assert.equal(v2.plugin?.platformWide, true);
    assert.equal(v2.plugin?.enabled, true);
    assert.deepEqual(v2.plugin?.scope, { scope: 'global' });
    assert.equal(v2.plugin?.status, 'active');
    assert.deepEqual(v2.plugin?.config, { keep: 'v1' });
    assert.deepEqual(v2.plugin?.botConfigs, { 'bot-a': { perBot: 1 } });
    assert.deepEqual(kernel.getPlugin(id), v2.plugin);
    assert.ok(readMarker(id).includes('start:2.0.0\n'), 'v2 must actually start');
  }

  // Scenario B1: legacy (enabled:true, scope:off) -> platformWide v2 with neither enable nor scope stays disabled
  {
    const id = 'pw-scn-b1';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    const v1 = await creator.applyDraft({ id, enable: true, scope: { scope: 'off' }, config: { keep: 'b1' } });
    assert.equal(v1.ok, true);
    kernel.db.setBotConfig(id, 'bot-a', { perBot: 2 });

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0', { platformWide: true }) });
    const v2 = await creator.applyDraft({ id });
    assert.equal(v2.ok, true);
    assert.equal(v2.plugin?.platformWide, true);
    assert.equal(v2.plugin?.enabled, false);
    assert.deepEqual(v2.plugin?.scope, { scope: 'global' });
    assert.equal(v2.plugin?.status, 'disabled');
    assert.deepEqual(v2.plugin?.config, { keep: 'b1' });
    assert.deepEqual(v2.plugin?.botConfigs, { 'bot-a': { perBot: 2 } });
    assert.equal(readMarker(id).includes('start:2.0.0'), false, 'v2 must remain disabled');
  }

  // Scenario B2: legacy (enabled:false, scope:off) -> platformWide v2 with neither enable nor scope stays disabled
  {
    const id = 'pw-scn-b2';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    const v1 = await creator.applyDraft({ id, enable: false, scope: { scope: 'off' } });
    assert.equal(v1.ok, true);

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0', { platformWide: true }) });
    const v2 = await creator.applyDraft({ id });
    assert.equal(v2.ok, true);
    assert.equal(v2.plugin?.enabled, false);
    assert.deepEqual(v2.plugin?.scope, { scope: 'global' });
    assert.equal(v2.plugin?.status, 'disabled');
    assert.equal(readMarker(id), '', 'disabled v1/v2 must never start');
  }

  // Scenario B3: legacy (enabled:true, scope:off) -> platformWide v2 with config-only patch stays disabled
  {
    const id = 'pw-scn-b3';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    await creator.applyDraft({ id, enable: true, scope: { scope: 'off' }, config: { keep: 'b3' } });

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0', { platformWide: true }) });
    const v2 = await creator.applyDraft({ id, config: { next: 2 } });
    assert.equal(v2.ok, true);
    assert.equal(v2.plugin?.enabled, false);
    assert.deepEqual(v2.plugin?.scope, { scope: 'global' });
    assert.equal(v2.plugin?.status, 'disabled');
    assert.deepEqual(v2.plugin?.config, { keep: 'b3', next: 2 });
    assert.equal(readMarker(id).includes('start:2.0.0'), false, 'v2 with config-only patch must stay disabled');
  }

  // Scenario B4: direct presetPluginState without options reads the on-disk manifest, not stale record.manifest
  {
    const id = 'pw-scn-b4';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    await creator.applyDraft({ id, enable: true, scope: { scope: 'off' } });
    const liveManifestPath = path.join(pluginsDir, id, 'plugin.json');
    const liveManifest = JSON.parse(fs.readFileSync(liveManifestPath, 'utf8'));
    fs.writeFileSync(liveManifestPath, JSON.stringify({ ...liveManifest, version: '2.0.0', platformWide: true }), 'utf8');

    await kernel.presetPluginState(id, { enabled: true });
    assert.equal(kernel.db.getRegistry(id)?.enabled, true);
    assert.deepEqual(kernel.db.getRegistry(id)?.scope, { scope: 'global' });
    const reloaded = await kernel.reloadPlugin(id);
    assert.equal(reloaded?.enabled, true);
    assert.equal(reloaded?.status, 'active');
    assert.deepEqual(reloaded?.scope, { scope: 'global' });
  }

  // Scenario C: explicit conflicting parameters match updatePluginState semantics
  {
    const id = 'pw-scn-c';
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    await creator.applyDraft({ id, enable: true, scope: { scope: 'off' } });

    // C1: enable:true + scope:off on overwrite enables with scope:global
    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0', { platformWide: true }) });
    const v2 = await creator.applyDraft({ id, enable: true, scope: { scope: 'off' } });
    assert.equal(v2.ok, true);
    assert.equal(v2.plugin?.enabled, true);
    assert.deepEqual(v2.plugin?.scope, { scope: 'global' });
    assert.equal(v2.plugin?.status, 'active');
    assert.ok(readMarker(id).includes('start:2.0.0\n'));

    // Match management API for enabled:true + scope:off
    const viaMgmt = await kernel.updatePluginState(id, { enabled: true, scope: { scope: 'off' } });
    assert.equal(viaMgmt?.enabled, v2.plugin?.enabled);
    assert.deepEqual(viaMgmt?.scope, v2.plugin?.scope);

    // C2: enable:false disables with scope:global even when previous scope was global
    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '3.0.0', { platformWide: true }) });
    const v3 = await creator.applyDraft({ id, enable: false });
    assert.equal(v3.ok, true);
    assert.equal(v3.plugin?.enabled, false);
    assert.deepEqual(v3.plugin?.scope, { scope: 'global' });
    assert.equal(v3.plugin?.status, 'disabled');
    assert.equal(readMarker(id).includes('start:3.0.0'), false);

    // C3: scope:off without enable disables with scope:global
    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '4.0.0', { platformWide: true }) });
    const v4 = await creator.applyDraft({ id, scope: { scope: 'off' } });
    assert.equal(v4.ok, true);
    assert.equal(v4.plugin?.enabled, false);
    assert.deepEqual(v4.plugin?.scope, { scope: 'global' });
    assert.equal(v4.plugin?.status, 'disabled');
    assert.equal(readMarker(id).includes('start:4.0.0'), false);

    // C4: first-time install of platformWide with enable:true + scope:off enables with scope:global
    const freshId = 'pw-scn-c-fresh';
    await creator.saveDraft({ id: freshId, files: draftFiles(freshId, '1.0.0', { platformWide: true }) });
    const fresh = await creator.applyDraft({ id: freshId, enable: true, scope: { scope: 'off' } });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.plugin?.enabled, true);
    assert.deepEqual(fresh.plugin?.scope, { scope: 'global' });
    assert.equal(fresh.plugin?.status, 'active');
  }

  // Scenario D1: regular plugin overwrite keeps existing scope rules untouched
  {
    const id = 'reg-scn-d';
    const selScope = { scope: 'selected' as const, bots: ['bot-a'], deny: ['bot-b'] };
    await creator.saveDraft({ id, files: draftFiles(id, '1.0.0') });
    const v1 = await creator.applyDraft({ id, enable: true, scope: selScope, config: { keep: 'reg' } });
    assert.equal(v1.ok, true);
    assert.deepEqual(v1.plugin?.scope, selScope);

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '2.0.0') });
    const v2 = await creator.applyDraft({ id, enable: true });
    assert.equal(v2.ok, true);
    assert.equal(v2.plugin?.enabled, true);
    assert.deepEqual(v2.plugin?.scope, selScope);

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '3.0.0') });
    const v3 = await creator.applyDraft({ id, enable: true, scope: { scope: 'off' } });
    assert.equal(v3.ok, true);
    assert.equal(v3.plugin?.enabled, true);
    assert.deepEqual(v3.plugin?.scope, { scope: 'off' });
    assert.equal(v3.plugin?.status, 'active');

    await creator.saveDraft({ id, replaceAll: true, files: draftFiles(id, '4.0.0') });
    const v4 = await creator.applyDraft({ id, enable: false });
    assert.equal(v4.ok, true);
    assert.equal(v4.plugin?.enabled, false);
    assert.deepEqual(v4.plugin?.scope, { scope: 'off' });
    assert.equal(v4.plugin?.status, 'disabled');
  }

  // Scenario D2: downgrade from platformWide v1 -> regular v2 drops platformWide without losing config or misusing stale manifest
  {
    const idKeep = 'pw-down-keep';
    await creator.saveDraft({ id: idKeep, files: draftFiles(idKeep, '1.0.0', { platformWide: true }) });
    await creator.applyDraft({ id: idKeep, enable: true, config: { keep: 'pw' } });
    kernel.db.setBotConfig(idKeep, 'bot-a', { perBot: 9 });

    await creator.saveDraft({ id: idKeep, replaceAll: true, files: draftFiles(idKeep, '2.0.0') });
    const v2Keep = await creator.applyDraft({ id: idKeep });
    assert.equal(v2Keep.ok, true);
    assert.equal(v2Keep.plugin?.platformWide, undefined);
    assert.equal(v2Keep.plugin?.enabled, true);
    assert.deepEqual(v2Keep.plugin?.scope, { scope: 'global' });
    assert.equal(v2Keep.plugin?.status, 'active');
    assert.deepEqual(v2Keep.plugin?.config, { keep: 'pw' });
    assert.deepEqual(v2Keep.plugin?.botConfigs, { 'bot-a': { perBot: 9 } });

    const idScope = 'pw-down-scope';
    await creator.saveDraft({ id: idScope, files: draftFiles(idScope, '1.0.0', { platformWide: true }) });
    await creator.applyDraft({ id: idScope, enable: true, config: { keep: 'pw2' } });
    kernel.db.setBotConfig(idScope, 'bot-a', { perBot: 10 });

    await creator.saveDraft({ id: idScope, replaceAll: true, files: draftFiles(idScope, '2.0.0') });
    const v2Scope = await creator.applyDraft({ id: idScope, enable: true, scope: { scope: 'off' } });
    assert.equal(v2Scope.ok, true);
    assert.equal(v2Scope.plugin?.platformWide, undefined);
    assert.equal(v2Scope.plugin?.enabled, true);
    assert.deepEqual(v2Scope.plugin?.scope, { scope: 'off' });
    assert.equal(v2Scope.plugin?.status, 'active');
    assert.deepEqual(v2Scope.plugin?.config, { keep: 'pw2' });
    assert.deepEqual(v2Scope.plugin?.botConfigs, { 'bot-a': { perBot: 10 } });
  }
});
