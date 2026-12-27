import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import {
  DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS,
  DEFAULT_KERNEL_LOAD_TIMEOUT_MS,
  KernelPluginCreatorService,
  PluginKernel,
} from '../src/kernel/index.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { createExtensionsMgmtPlugin } from '../src/plugins/extensions-mgmt.js';
import { EventBus } from '../src/runtime/events.js';

const tempDirs: string[] = [];
const globalKeys: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGateKey(label: string): string {
  const key = `__piBotKernelTimeoutTest_${label}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  globalKeys.push(key);
  return key;
}

function writePlugin(
  pluginsDir: string,
  manifest: Record<string, unknown>,
  entryCode: string,
): string {
  const id = String(manifest.id);
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, String(manifest.entry ?? 'index.ts')), entryCode, 'utf8');
  return dir;
}

function makeKernelEnv(options: { loadTimeoutMs?: number; disposeTimeoutMs?: number } = {}) {
  const root = makeTempDir('pi-bot-kernel-timeout-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const builtinPluginsDir = path.join(root, 'builtin-kernel-plugins');
  const draftsDir = path.join(root, 'kernel-plugin-drafts');
  const backupsDir = path.join(root, 'kernel-plugin-backups');
  const trashDir = path.join(root, 'kernel-plugins-trash');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinPluginsDir, { recursive: true });

  const events = new EventBus();
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir,
    dataDir,
    dbFile,
    safeMode: false,
    ...(options.loadTimeoutMs !== undefined ? { loadTimeoutMs: options.loadTimeoutMs } : {}),
    ...(options.disposeTimeoutMs !== undefined ? { disposeTimeoutMs: options.disposeTimeoutMs } : {}),
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
  });
  return { root, pluginsDir, builtinPluginsDir, draftsDir, dataDir, dbFile, events, kernel, creator };
}

async function expectFinishesWithin<T>(promise: Promise<T>, maxMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not return within ${maxMs}ms`)), maxMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  for (const key of globalKeys.splice(0)) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginKernel timeouts, late-effect fencing, and default-disabled discovery', () => {
  it('times out a never-resolving apply() without blocking healthy plugins or lock release', async () => {
    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 250, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      { id: 'hang-apply', name: 'Hang Apply', version: '1.0.0', description: 'Never resolves apply', entry: 'index.ts' },
      `export default { name: 'hang-apply', apply() { return new Promise(() => {}); } };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'healthy-one', name: 'Healthy One', version: '1.0.0', description: 'Normal plugin', entry: 'index.ts' },
      `export default { name: 'healthy-one', apply() {} };`,
    );
    await kernel.presetPluginState('hang-apply', { enabled: true });
    await kernel.presetPluginState('healthy-one', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');

    const bad = kernel.getPlugin('hang-apply');
    assert.equal(bad?.status, 'error');
    assert.match(bad?.error ?? '', /超时/);
    assert.match(bad?.error ?? '', /0\.25\s*秒/);
    assert.equal(kernel.getPlugin('healthy-one')?.status, 'active');

    const disabled = await expectFinishesWithin(
      kernel.updatePluginState('hang-apply', { enabled: false }),
      5000,
      'updatePluginState(disable)',
    );
    assert.equal(disabled?.status, 'disabled');
    assert.equal(kernel.getPlugin('healthy-one')?.status, 'active');

    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('times out a never-resolving top-level await import without blocking healthy plugins or lock release', async () => {
    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 250, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      { id: 'hang-import', name: 'Hang Import', version: '1.0.0', description: 'Never resolves import', entry: 'index.ts' },
      `await new Promise(() => {}); export default { apply() {} };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'healthy-two', name: 'Healthy Two', version: '1.0.0', description: 'Normal plugin', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    await kernel.presetPluginState('hang-import', { enabled: true });
    await kernel.presetPluginState('healthy-two', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');

    const bad = kernel.getPlugin('hang-import');
    assert.equal(bad?.status, 'error');
    assert.match(bad?.error ?? '', /超时/);
    assert.match(bad?.error ?? '', /0\.25\s*秒/);
    assert.equal(kernel.getPlugin('healthy-two')?.status, 'active');

    const disabled = await expectFinishesWithin(
      kernel.updatePluginState('hang-import', { enabled: false }),
      5000,
      'updatePluginState(disable)',
    );
    assert.equal(disabled?.status, 'disabled');
    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('times out a never-resolving dispose() on disable, reload, and stop while releasing the lock', async () => {
    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 1000, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      { id: 'hang-dispose', name: 'Hang Dispose', version: '1.0.0', description: 'Never resolves dispose', entry: 'index.ts' },
      `export default { apply() { return () => new Promise(() => {}); } };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'healthy-three', name: 'Healthy Three', version: '1.0.0', description: 'Normal plugin', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    await kernel.presetPluginState('hang-dispose', { enabled: true });
    await kernel.presetPluginState('healthy-three', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    assert.equal(kernel.getPlugin('hang-dispose')?.status, 'active');
    assert.equal(kernel.getPlugin('healthy-three')?.status, 'active');

    // Disable times out cleanly and releases lock.
    const disabled = await expectFinishesWithin(
      kernel.updatePluginState('hang-dispose', { enabled: false }),
      5000,
      'updatePluginState(disable)',
    );
    assert.equal(disabled?.status, 'disabled');
    assert.equal(kernel.getPlugin('healthy-three')?.status, 'active');

    // Re-enable then reloadPlugin times out dispose cleanly and re-mounts.
    await expectFinishesWithin(
      kernel.updatePluginState('hang-dispose', { enabled: true }),
      5000,
      'updatePluginState(enable)',
    );
    assert.equal(kernel.getPlugin('hang-dispose')?.status, 'active');

    const reloaded = await expectFinishesWithin(
      kernel.reloadPlugin('hang-dispose'),
      5000,
      'reloadPlugin()',
    );
    assert.equal(reloaded?.status, 'active');
    assert.equal(kernel.getPlugin('healthy-three')?.status, 'active');

    // Stop also returns within bound even when dispose() hangs.
    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('shares one loadTimeoutMs budget across import and mount', async () => {
    const key = makeGateKey('budget');
    const state = { importDoneAt: 0 };
    (globalThis as Record<string, unknown>)[key] = state;

    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 600, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      { id: 'slow-both', name: 'Slow Both', version: '1.0.0', description: 'Slow import + hung mount', entry: 'index.ts' },
      `
      await new Promise((r) => setTimeout(r, 400));
      globalThis[${JSON.stringify(key)}].importDoneAt = performance.now();
      export default {
        apply() {
          return new Promise(() => {});
        },
      };
      `,
    );
    await kernel.presetPluginState('slow-both', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    const endAt = performance.now();
    assert.equal(kernel.getPlugin('slow-both')?.status, 'error');
    assert.match(kernel.getPlugin('slow-both')?.error ?? '', /超时/);
    assert.ok(state.importDoneAt > 0, 'import should have completed before mount timeout');
    const mountWaitMs = endAt - state.importDoneAt;
    // Remaining budget after 400ms import is ~200ms; separate 600ms mount budget would take >=600ms.
    assert.ok(
      mountWaitMs < 500,
      `expected mount to use remaining loadTimeoutMs budget (<500ms), actual mountWaitMs=${Math.round(mountWaitMs)}ms`,
    );
    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('does not treat PENDING missingServices as a timeout', async () => {
    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 120, disposeTimeoutMs: 120 });
    writePlugin(
      pluginsDir,
      {
        id: 'waiting-consumer',
        name: 'Waiting Consumer',
        version: '1.0.0',
        description: 'Needs missing service',
        entry: 'index.ts',
        inject: ['missingUpstream'],
      },
      `export default { apply() {} };`,
    );
    await kernel.presetPluginState('waiting-consumer', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    const waiting = kernel.getPlugin('waiting-consumer');
    assert.equal(waiting?.status, 'pending');
    assert.deepEqual(waiting?.missingServices, ['missingUpstream']);
    assert.equal(waiting?.error, undefined);

    // Wait longer than loadTimeoutMs and verify it remains pending (not error).
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(kernel.getPlugin('waiting-consumer')?.status, 'pending');

    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('discards late registrations and late cleanup from timed-out apply() so reloaded instance is untouched', async () => {
    const key = makeGateKey('late');
    const gate: {
      releaseApply?: () => void;
      lateFinished: boolean;
      lateCleanupRan: boolean;
      lateStorageRejected: boolean;
    } = {
      lateFinished: false,
      lateCleanupRan: false,
      lateStorageRejected: false,
    };
    (globalThis as Record<string, unknown>)[key] = gate;

    const { pluginsDir, events, kernel } = makeKernelEnv({ loadTimeoutMs: 250, disposeTimeoutMs: 250 });
    const registry = createRegistry();
    kernel.bindCoreServices({ events } as never);
    kernel.bindHarnessRuntime({ registry });

    const dir = writePlugin(
      pluginsDir,
      {
        id: 'flaky-late',
        name: 'Flaky Late',
        version: '1.0.0',
        description: 'Hangs, then registers after timeout',
        entry: 'index.ts',
        inject: ['http', 'harness', 'acp', 'channels', 'storage', 'events'],
      },
      `
      import { Hono, defineExtension, defineTool, obj } from 'pi-bot/kernel';
      const gate = globalThis[${JSON.stringify(key)}];
      export default {
        async apply(ctx) {
          // Keep destructured refs to verify they stay fenced after timeout.
          const { http, harness, acp, channels, storage, events } = ctx;
          // Pre-timeout registrations MUST be cleaned up when timeout fires.
          const preApi = new Hono();
          preApi.get('/pre', (c) => c.json({ from: 'old-pre' }));
          http.mountApi('flaky-late', preApi);
          const preOffProvide = ctx.provide('flakySvc', { from: 'old-pre' });

          await new Promise((resolve) => {
            gate.releaseApply = resolve;
          });

          // Late registrations after timeout MUST all be ignored/rejected.
          const lateApi = new Hono();
          lateApi.get('/v', (c) => c.json({ from: 'old-late' }));
          http.mountApi('flaky-late', lateApi);
          const lateHook = new Hono();
          lateHook.post('/h', (c) => c.json({ from: 'old-late' }));
          http.mountWebhook('flaky-late', lateHook);
          harness.registerExtension({
            pluginId: 'flaky-late',
            extension: defineExtension({
              name: 'kernel:flaky-late',
              tools: [defineTool({ name: 'flaky_old_tool', description: 'old', parameters: obj({}), execute: async () => ({ output: [{ type: 'text', text: 'old' }] }) })],
            }),
            toolRisks: { flaky_old_tool: 'read' },
          });
          acp.registerTool({
            pluginId: 'flaky-late',
            name: 'flaky_old_acp',
            description: 'old acp',
            inputSchema: { type: 'object', properties: {} },
            risk: 'read',
            execute: async () => ({ text: 'old' }),
          });
          channels.registerAdapter('flaky-late', { channelId: 'old-ch', onDeliver: async () => {} });
          events.subscribe(() => {});
          ctx.provide('flakyLateSvc', { from: 'old-late' });
          try {
            storage.openDb('flaky-late', 'old-late.db');
          } catch {
            gate.lateStorageRejected = true;
          }
          // Calling an old pre-timeout disposer must not affect the new instance.
          if (typeof preOffProvide === 'function') await preOffProvide();
          gate.lateFinished = true;
          return () => {
            gate.lateCleanupRan = true;
          };
        },
      };
      `,
    );
    await kernel.presetPluginState('flaky-late', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    assert.equal(kernel.getPlugin('flaky-late')?.status, 'error');
    assert.ok(gate.releaseApply, 'old apply should have started');

    // Pre-timeout route and service must already be cleaned up on timeout.
    const app = new Hono();
    registerKernelPlugins(app, { kernel });
    assert.equal((await app.request('/api/p/flaky-late/pre')).status, 404);
    assert.equal(kernel.listServices().some((s) => s.name === 'flakySvc'), false);

    // Fix the file on disk and reload -> new instance must become active.
    fs.writeFileSync(
      path.join(dir, 'index.ts'),
      `
      import { Hono, defineExtension, defineTool, obj } from 'pi-bot/kernel';
      export default {
        apply(ctx) {
          const db = ctx.storage.openDb('flaky-late', 'v2.db');
          db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
          db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run('ver', 'v2');

          const api = new Hono();
          api.get('/v', (c) => {
            const row = db.prepare('SELECT v FROM kv WHERE k = ?').get('ver');
            return c.json({ from: 'new-v2', db: row?.v });
          });
          ctx.effect(() => ctx.http.mountApi('flaky-late', api));
          ctx.provide('flakySvc', { from: 'new-v2' });
          ctx.effect(() => ctx.harness.registerExtension({
            pluginId: 'flaky-late',
            extension: defineExtension({
              name: 'kernel:flaky-late',
              tools: [defineTool({ name: 'flaky_v2_tool', description: 'v2', parameters: obj({}), execute: async () => ({ output: [{ type: 'text', text: 'v2' }] }) })],
            }),
            toolRisks: { flaky_v2_tool: 'read' },
          }));
          ctx.effect(() => ctx.acp.registerTool({
            pluginId: 'flaky-late',
            name: 'flaky_v2_acp',
            description: 'v2 acp',
            inputSchema: { type: 'object', properties: {} },
            risk: 'read',
            execute: async () => ({ text: 'v2' }),
          }));
          ctx.effect(() => ctx.channels.registerAdapter('flaky-late', { channelId: 'v2-ch', onDeliver: async () => {} }));
        },
      };
      `,
      'utf8',
    );

    const reloaded = await expectFinishesWithin(kernel.reloadPlugin('flaky-late'), 5000, 'reloadPlugin()');
    assert.equal(reloaded?.status, 'active');

    // Now let the OLD timed-out apply() wake up and execute all late registrations + return its disposer.
    gate.releaseApply!();
    await flushMicrotasks(12);
    assert.equal(gate.lateFinished, true, 'old apply should have completed');
    assert.equal(gate.lateStorageRejected, true, 'late openDb() must be rejected');

    // New instance must remain completely intact; old registrations must NOT exist.
    assert.equal(kernel.getPlugin('flaky-late')?.status, 'active');
    const vRes = await app.request('/api/p/flaky-late/v');
    assert.equal(vRes.status, 200);
    assert.deepEqual(await vRes.json(), { from: 'new-v2', db: 'v2' });
    assert.equal((await app.request('/api/webhooks/p/flaky-late/h', { method: 'POST' })).status, 404);
    assert.equal(kernel.harness.hasTool('flaky_old_tool'), false);
    assert.equal(kernel.harness.hasTool('flaky_v2_tool'), true);
    assert.equal(kernel.acp.hasTool('flaky_old_acp'), false);
    assert.equal(kernel.acp.hasTool('flaky_v2_acp'), true);
    assert.deepEqual(kernel.channels.listAdapters().map((a) => a.channelId), ['v2-ch']);
    assert.equal(kernel.listServices().some((s) => s.name === 'flakySvc'), true);
    assert.equal(kernel.listServices().some((s) => s.name === 'flakyLateSvc'), false);
    assert.equal(
      fs.existsSync(path.join(kernel.storage.dataDir('flaky-late'), 'old-late.db')),
      false,
      'late openDb() must not create DB file on disk',
    );

    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('defaults late-only timed-out plugin to error (never flips back to active)', async () => {
    const key = makeGateKey('stay-error');
    const gate: { releaseApply?: () => void; finished: boolean } = { finished: false };
    (globalThis as Record<string, unknown>)[key] = gate;

    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 250, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      { id: 'late-only', name: 'Late Only', version: '1.0.0', description: 'Resolves after timeout', entry: 'index.ts', inject: ['http'] },
      `
      import { Hono } from 'pi-bot/kernel';
      const gate = globalThis[${JSON.stringify(key)}];
      export default {
        async apply(ctx) {
          await new Promise((r) => { gate.releaseApply = r; });
          const api = new Hono();
          api.get('/ghost', (c) => c.json({ ghost: true }));
          ctx.http.mountApi('late-only', api);
          gate.finished = true;
        },
      };
      `,
    );
    await kernel.presetPluginState('late-only', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    assert.equal(kernel.getPlugin('late-only')?.status, 'error');

    gate.releaseApply!();
    await flushMicrotasks(12);
    assert.equal(gate.finished, true);
    assert.equal(kernel.getPlugin('late-only')?.status, 'error');
    const app = new Hono();
    registerKernelPlugins(app, { kernel });
    assert.equal((await app.request('/api/p/late-only/ghost')).status, 404);

    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });

  it('discovers new non-builtin plugins as disabled without executing any code, keeps builtins enabled, and preserves existing state', async () => {
    const { root, pluginsDir, builtinPluginsDir, kernel } = makeKernelEnv();
    const markerStart = path.join(root, 'ran-start.txt');
    const markerReload = path.join(root, 'ran-reload.txt');
    const markerReloadOne = path.join(root, 'ran-reload-one.txt');
    const markerBuiltin = path.join(root, 'ran-builtin.txt');
    const markerExistingEnabled = path.join(root, 'ran-existing-enabled.txt');
    const markerExistingDisabled = path.join(root, 'ran-existing-disabled.txt');

    writePlugin(
      pluginsDir,
      { id: 'drop-start', name: 'Drop Start', version: '1.0.0', description: 'Unregistered', entry: 'index.ts' },
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerStart)}, 'top'); export default { apply() { fs.writeFileSync(${JSON.stringify(markerStart)}, 'apply'); } };`,
    );
    writePlugin(
      builtinPluginsDir,
      { id: 'builtin-ok', name: 'Builtin OK', version: '1.0.0', description: 'Built-in', entry: 'index.ts' },
      `import fs from 'node:fs'; export default { apply() { fs.writeFileSync(${JSON.stringify(markerBuiltin)}, 'yes'); } };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'keep-on', name: 'Keep On', version: '1.0.0', description: 'Pre-enabled', entry: 'index.ts' },
      `import fs from 'node:fs'; export default { apply() { fs.writeFileSync(${JSON.stringify(markerExistingEnabled)}, 'yes'); } };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'keep-off', name: 'Keep Off', version: '1.0.0', description: 'Pre-disabled', entry: 'index.ts' },
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerExistingDisabled)}, 'top'); export default { apply() { fs.writeFileSync(${JSON.stringify(markerExistingDisabled)}, 'apply'); } };`,
    );
    await kernel.presetPluginState('keep-on', { enabled: true });
    await kernel.presetPluginState('keep-off', { enabled: false });

    await kernel.start();

    assert.equal(kernel.getPlugin('drop-start')?.enabled, false);
    assert.equal(kernel.getPlugin('drop-start')?.status, 'disabled');
    assert.equal(fs.existsSync(markerStart), false, 'unregistered non-builtin must not execute on start()');

    assert.equal(kernel.getPlugin('builtin-ok')?.enabled, true);
    assert.equal(kernel.getPlugin('builtin-ok')?.status, 'active');
    assert.equal(fs.existsSync(markerBuiltin), true);

    assert.equal(kernel.getPlugin('keep-on')?.enabled, true);
    assert.equal(kernel.getPlugin('keep-on')?.status, 'active');
    assert.equal(fs.existsSync(markerExistingEnabled), true);

    assert.equal(kernel.getPlugin('keep-off')?.enabled, false);
    assert.equal(kernel.getPlugin('keep-off')?.status, 'disabled');
    assert.equal(fs.existsSync(markerExistingDisabled), false);

    // Discover via full reload()
    writePlugin(
      pluginsDir,
      { id: 'drop-reload', name: 'Drop Reload', version: '1.0.0', description: 'Unregistered', entry: 'index.ts' },
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerReload)}, 'top'); export default { apply() { fs.writeFileSync(${JSON.stringify(markerReload)}, 'apply'); } };`,
    );
    await kernel.reload();
    assert.equal(kernel.getPlugin('drop-reload')?.enabled, false);
    assert.equal(kernel.getPlugin('drop-reload')?.status, 'disabled');
    assert.equal(fs.existsSync(markerReload), false, 'unregistered non-builtin must not execute on reload()');
    assert.equal(kernel.getPlugin('keep-on')?.status, 'active');
    assert.equal(kernel.getPlugin('keep-off')?.status, 'disabled');

    // Discover via single reloadPlugin(id)
    writePlugin(
      pluginsDir,
      { id: 'drop-one', name: 'Drop One', version: '1.0.0', description: 'Unregistered', entry: 'index.ts' },
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerReloadOne)}, 'top'); export default { apply() { fs.writeFileSync(${JSON.stringify(markerReloadOne)}, 'apply'); } };`,
    );
    const one = await kernel.reloadPlugin('drop-one');
    assert.equal(one?.enabled, false);
    assert.equal(one?.status, 'disabled');
    assert.equal(fs.existsSync(markerReloadOne), false, 'unregistered non-builtin must not execute on reloadPlugin()');

    // Manual enable in settings runs it and activates it.
    const enabledNow = await kernel.updatePluginState('drop-start', { enabled: true });
    assert.equal(enabledNow?.enabled, true);
    assert.equal(enabledNow?.status, 'active');
    assert.equal(fs.readFileSync(markerStart, 'utf8'), 'apply');

    await kernel.stop();
  });

  it('preserves creator.applyDraft first-install defaults and overwrite behavior across parameter combinations', async () => {
    const { root, creator, kernel } = makeKernelEnv();
    await kernel.start();
    try {
      const saveSimple = async (id: string, sentinel?: string) => {
        const body = sentinel
          ? `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinel)}, 'top'); export default { apply(ctx, cfg) { fs.writeFileSync(${JSON.stringify(sentinel)}, String(cfg?.tag ?? 'apply')); } };`
          : `export default { apply() {} };`;
        await creator.saveDraft({
          id,
          files: {
            'plugin.json': JSON.stringify({
              id,
              name: id,
              version: '1.0.0',
              description: 'creator test',
              entry: 'index.ts',
              configSchema: [{ key: 'tag', label: 'Tag', type: 'string', default: 'default' }],
            }),
            'index.ts': body,
          },
        });
      };

      // 1. First install with no enable/scope/config -> enabled & active
      await saveSimple('first-plain');
      const rPlain = await creator.applyDraft({ id: 'first-plain' });
      assert.equal(rPlain.ok, true);
      assert.equal(rPlain.plugin?.enabled, true);
      assert.equal(rPlain.plugin?.status, 'active');

      // 2. First install with enable: false -> disabled & never executes
      const disSentinel = path.join(root, 'creator-dis.txt');
      await saveSimple('first-dis', disSentinel);
      const rDis = await creator.applyDraft({ id: 'first-dis', enable: false });
      assert.equal(rDis.ok, true);
      assert.equal(rDis.plugin?.enabled, false);
      assert.equal(rDis.plugin?.status, 'disabled');
      assert.equal(fs.existsSync(disSentinel), false);

      // 3. First install with only scope -> enabled & active with scope
      await saveSimple('first-scope');
      const rScope = await creator.applyDraft({ id: 'first-scope', scope: { scope: 'selected', bots: ['b1'] } });
      assert.equal(rScope.ok, true);
      assert.equal(rScope.plugin?.enabled, true);
      assert.equal(rScope.plugin?.status, 'active');
      assert.equal(kernel.isEnabledForBot('first-scope', 'b1'), true);
      assert.equal(kernel.isEnabledForBot('first-scope', 'b2'), false);

      // 4. First install with only config -> enabled & active with config
      const cfgSentinel = path.join(root, 'creator-cfg.txt');
      await saveSimple('first-cfg', cfgSentinel);
      const rCfg = await creator.applyDraft({ id: 'first-cfg', config: { tag: 'custom-tag' } });
      assert.equal(rCfg.ok, true);
      assert.equal(rCfg.plugin?.enabled, true);
      assert.equal(rCfg.plugin?.status, 'active');
      assert.equal(fs.readFileSync(cfgSentinel, 'utf8'), 'custom-tag');

      // 5. Overwrite install on disabled plugin without enable -> remains disabled
      await saveSimple('first-dis', disSentinel);
      const rOverwriteDis = await creator.applyDraft({ id: 'first-dis' });
      assert.equal(rOverwriteDis.ok, true);
      assert.equal(rOverwriteDis.plugin?.enabled, false);
      assert.equal(rOverwriteDis.plugin?.status, 'disabled');
      assert.equal(fs.existsSync(disSentinel), false);

      // 6. Overwrite install on enabled plugin without enable -> remains enabled
      await saveSimple('first-plain');
      const rOverwriteEn = await creator.applyDraft({ id: 'first-plain' });
      assert.equal(rOverwriteEn.ok, true);
      assert.equal(rOverwriteEn.plugin?.enabled, true);
      assert.equal(rOverwriteEn.plugin?.status, 'active');

      // 7. First install with explicit enable: true and with both scope + config
      await saveSimple('first-en-true');
      const rEnTrue = await creator.applyDraft({ id: 'first-en-true', enable: true });
      assert.equal(rEnTrue.ok, true);
      assert.equal(rEnTrue.plugin?.enabled, true);
      assert.equal(rEnTrue.plugin?.status, 'active');

      const bothSentinel = path.join(root, 'creator-both.txt');
      await saveSimple('first-both', bothSentinel);
      const rBoth = await creator.applyDraft({
        id: 'first-both',
        scope: { scope: 'selected', bots: ['b9'] },
        config: { tag: 'both-tag' },
      });
      assert.equal(rBoth.ok, true);
      assert.equal(rBoth.plugin?.enabled, true);
      assert.equal(rBoth.plugin?.status, 'active');
      assert.equal(fs.readFileSync(bothSentinel, 'utf8'), 'both-tag');
      assert.equal(kernel.isEnabledForBot('first-both', 'b9'), true);
      assert.equal(kernel.isEnabledForBot('first-both', 'b10'), false);
    } finally {
      await kernel.stop();
    }
  });

  it('exports default timeout constants and preserves healthy consumer re-activation and Service cleanup', async () => {
    assert.equal(DEFAULT_KERNEL_LOAD_TIMEOUT_MS, 10_000);
    assert.equal(DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS, 5_000);

    const { pluginsDir, kernel } = makeKernelEnv({ loadTimeoutMs: 250, disposeTimeoutMs: 250 });
    writePlugin(
      pluginsDir,
      {
        id: 'alpha-sub',
        name: 'Alpha Sub',
        version: '1.0.0',
        description: 'Re-activates when provider returns',
        entry: 'index.ts',
        inject: ['sharedGreeter', 'http'],
      },
      `
      import { Hono } from 'pi-bot/kernel';
      export default {
        apply(ctx) {
          const api = new Hono();
          api.get('/hi', (c) => c.json({ msg: ctx.sharedGreeter.say() }));
          ctx.effect(() => ctx.http.mountApi('alpha-sub', api));
        },
      };
      `,
    );
    writePlugin(
      pluginsDir,
      {
        id: 'zebra-prov',
        name: 'Zebra Prov',
        version: '1.0.0',
        description: 'Provides sharedGreeter',
        entry: 'index.ts',
        provides: ['sharedGreeter'],
      },
      `
      export default {
        apply(ctx) {
          ctx.provide('sharedGreeter', { say: () => 'hello' });
        },
      };
      `,
    );
    writePlugin(
      pluginsDir,
      {
        id: 'hang-service',
        name: 'Hang Service',
        version: '1.0.0',
        description: 'Service subclass hangs in init',
        entry: 'index.ts',
      },
      `
      import { Service } from 'pi-bot/kernel';
      export default class HangSvc extends Service {
        constructor(ctx) {
          super(ctx, 'hangService');
        }
        async [Service.init]() {
          await new Promise(() => {});
        }
      }
      `,
    );
    await kernel.presetPluginState('alpha-sub', { enabled: true });
    await kernel.presetPluginState('zebra-prov', { enabled: true });
    await kernel.presetPluginState('hang-service', { enabled: true });

    await expectFinishesWithin(kernel.start(), 5000, 'kernel.start()');
    assert.equal(kernel.getPlugin('hang-service')?.status, 'error');
    assert.equal(kernel.listServices().some((s) => s.name === 'hangService'), false);
    assert.equal(kernel.getPlugin('alpha-sub')?.status, 'active');

    const app = new Hono();
    registerKernelPlugins(app, { kernel });
    assert.equal((await app.request('/api/p/alpha-sub/hi')).status, 200);

    // Disable provider -> consumer drops to pending; re-enable provider -> consumer re-mounts on same fiber!
    await kernel.updatePluginState('zebra-prov', { enabled: false });
    assert.equal(kernel.getPlugin('alpha-sub')?.status, 'pending');
    assert.equal((await app.request('/api/p/alpha-sub/hi')).status, 404);

    await kernel.updatePluginState('zebra-prov', { enabled: true });
    assert.equal(kernel.getPlugin('alpha-sub')?.status, 'active');
    assert.deepEqual(await (await app.request('/api/p/alpha-sub/hi')).json(), { msg: 'hello' });

    await expectFinishesWithin(kernel.stop(), 5000, 'kernel.stop()');
  });
});

async function saveSizedDraft(
  creator: KernelPluginCreatorService,
  id: string,
  version: string,
  files: Record<string, string> = {},
): Promise<void> {
  const res = await creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version, description: version, entry: 'index.ts' }),
      'index.ts': 'export default { apply() {} };',
      ...files,
    },
  });
  assert.equal(res.ok, true, res.errors.join('; '));
}

it('#1039: config size overflow keeps previous code, registry state, and reloaded version on disk', async () => {
  const { pluginsDir, draftsDir, creator, kernel } = makeKernelEnv();
  const id = 'cfg-overflow-keep-v1';
  await kernel.start();
  try {
    await saveSizedDraft(creator, id, '1.0.0', { 'marker.txt': 'v1-code' });
    const first = await creator.applyDraft({ id, config: { a: 'x'.repeat(70 * 1024) } });
    assert.equal(first.ok, true);
    assert.equal(first.plugin?.version, '1.0.0');
    const registryBefore = kernel.db.getRegistry(id);
    assert.equal(kernel.getPlugin(id)?.version, '1.0.0');

    await saveSizedDraft(creator, id, '2.0.0', { 'marker.txt': 'v2-code' });
    await assert.rejects(
      () => creator.applyDraft({ id, config: { b: 'y'.repeat(70 * 1024) } }),
      /max JSON size/,
    );

    const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, id, 'plugin.json'), 'utf8'));
    assert.equal(manifestOnDisk.version, '1.0.0', 'disk plugin.json must stay V1 when merged config is too large');
    assert.equal(fs.readFileSync(path.join(pluginsDir, id, 'marker.txt'), 'utf8'), 'v1-code');
    assert.deepEqual(kernel.db.getRegistry(id), registryBefore, 'registry state must stay unchanged');
    assert.equal(fs.existsSync(path.join(draftsDir, id, 'plugin.json')), true, 'draft must be kept on failed apply');

    await kernel.reloadPlugin(id);
    assert.equal(kernel.getPlugin(id)?.version, '1.0.0', 'reloaded plugin must still be V1');
    await kernel.reload();
    assert.equal(kernel.getPlugin(id)?.version, '1.0.0', 'full reload must also read V1');

    const entries = fs.readdirSync(pluginsDir);
    assert.ok(!entries.some((name) => name.startsWith('.')));
  } finally {
    await kernel.stop();
  }
});

it('#1039: failed applyDraft on a first-time install leaves no partial live directory or registry row', async () => {
  const { pluginsDir, creator, kernel } = makeKernelEnv();
  const id = 'cfg-overflow-first-install';
  await kernel.start();
  try {
    await saveSizedDraft(creator, id, '1.0.0');
    await assert.rejects(
      () => creator.applyDraft({ id, config: { a: 'z'.repeat(130 * 1024) } }),
      /max JSON size/,
    );
    assert.equal(fs.existsSync(path.join(pluginsDir, id)), false, 'no live plugin directory on failed first install');
    assert.equal(kernel.db.getRegistry(id), undefined, 'no registry row on failed first install');
    assert.equal(kernel.getPlugin(id), undefined);
    assert.ok(!fs.readdirSync(pluginsDir).some((name) => name.startsWith('.')));
  } finally {
    await kernel.stop();
  }
});

it('#1039: presetPluginState failure after code staging rolls back live code and registry', async () => {
  const { pluginsDir, creator, kernel } = makeKernelEnv();
  const id = 'preset-write-failure-rollback';
  await kernel.start();
  const origUpsert = kernel.db.upsertRegistry.bind(kernel.db);
  try {
    await saveSizedDraft(creator, id, '1.0.0', { 'marker.txt': 'v1-code' });
    const first = await creator.applyDraft({ id, config: { tag: 'v1' } });
    assert.equal(first.ok, true);
    const registryBefore = kernel.db.getRegistry(id);

    await saveSizedDraft(creator, id, '2.0.0', { 'marker.txt': 'v2-code' });

    // Simulate a DB write failure at presetPluginState after pre-flight checks pass.
    kernel.db.upsertRegistry = () => {
      throw new Error('simulated presetPluginState write failure');
    };

    await assert.rejects(
      () => creator.applyDraft({ id, config: { tag: 'v2' } }),
      /simulated presetPluginState write failure/,
    );
    kernel.db.upsertRegistry = origUpsert;

    const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, id, 'plugin.json'), 'utf8'));
    assert.equal(manifestOnDisk.version, '1.0.0', 'disk must roll back to V1 when presetPluginState fails');
    assert.equal(fs.readFileSync(path.join(pluginsDir, id, 'marker.txt'), 'utf8'), 'v1-code');
    assert.deepEqual(kernel.db.getRegistry(id), registryBefore);
    assert.equal(kernel.getPlugin(id)?.version, '1.0.0');
    assert.equal(kernel.db.getRegistry(id)?.config.tag, 'v1');
  } finally {
    kernel.db.upsertRegistry = origUpsert;
    await kernel.stop();
  }
});

it('#1039: applyDraft preset failure does not overwrite concurrent registry config saved during swap', async () => {
  const { pluginsDir, draftsDir, creator, kernel } = makeKernelEnv();
  const id = 'cfg-race-keep-concurrent';
  await kernel.start();
  try {
    await saveSizedDraft(creator, id, '1.0.0', { 'marker.txt': 'v1-code' });
    const first = await creator.applyDraft({ id, config: { base: 'keep' } });
    assert.equal(first.ok, true);

    await saveSizedDraft(creator, id, '2.0.0', { 'marker.txt': 'v2-code' });

    const origPreset = kernel.presetPluginStateUnlocked.bind(kernel);
    let concurrentWritten = false;
    kernel.presetPluginStateUnlocked = async (pluginId, patch) => {
      if (!concurrentWritten) {
        concurrentWritten = true;
        const updated = await kernel.updatePluginStateUnlocked(pluginId, { config: { concurrent: 'c'.repeat(70 * 1024) } });
        assert.ok(updated, 'concurrent updatePluginState should succeed');
      }
      return await origPreset(pluginId, patch);
    };

    try {
      await assert.rejects(
        () => creator.applyDraft({ id, config: { applyPatch: 'p'.repeat(70 * 1024) } }),
        /max JSON size/,
      );
    } finally {
      kernel.presetPluginStateUnlocked = origPreset;
    }

    assert.equal(concurrentWritten, true);
    const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, id, 'plugin.json'), 'utf8'));
    assert.equal(manifestOnDisk.version, '1.0.0', 'disk code must roll back to V1');
    assert.equal(fs.readFileSync(path.join(pluginsDir, id, 'marker.txt'), 'utf8'), 'v1-code');
    assert.equal(fs.existsSync(path.join(draftsDir, id, 'plugin.json')), true, 'draft must be kept');
    const afterReg = kernel.db.getRegistry(id);
    assert.equal(afterReg?.config.base, 'keep');
    assert.equal(typeof afterReg?.config.concurrent, 'string');
    assert.equal((afterReg!.config.concurrent as string).length, 70 * 1024, 'concurrent config write must not be overwritten by rollback');
    assert.equal(afterReg?.config.applyPatch, undefined, 'failed preset patch must not be written');
  } finally {
    await kernel.stop();
  }
});

it('#1042: ext_apply enable parameter description matches first-install and overwrite behavior', () => {
  const ext = createExtensionsMgmtPlugin({} as never);
  const tool = (ext.tools ?? []).find((t) => t.name === 'ext_apply') as
    | { parameters?: { properties?: Record<string, { description?: string }> } }
    | undefined;
  assert.ok(tool, 'ext_apply tool must exist');
  const desc = tool.parameters?.properties?.enable?.description ?? '';
  assert.ok(desc.length > 0, 'enable parameter must have a description');
  assert.doesNotMatch(desc, /新安装默认停用/, 'must not claim new installs default to disabled');
  assert.match(desc, /首次|新安装|第一次/, 'should describe first-install default');
  assert.match(desc, /默认启用/, 'first install defaults to enabled');
  assert.match(desc, /沿用.*状态|覆盖.*沿用/, 'overwrite without enable keeps existing state');
  assert.match(desc, /false/, 'explicit false disables');
  assert.match(desc, /目录|发现/, 'distinguishes manually dropped plugins discovered from directory');
});
