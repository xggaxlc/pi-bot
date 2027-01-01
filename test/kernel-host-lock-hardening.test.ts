import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { pendingPluginLockCount, withPluginLock } from '../src/kernel/host/plugin-locks.js';

const tempDirs: string[] = [];
const globalKeys: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms (possible deadlock)`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function sleepTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${label} did not happen within ${ms}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function writePlugin(pluginsDir: string, manifest: Record<string, unknown>, entryCode: string): string {
  const id = String(manifest.id);
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, String(manifest.entry ?? 'index.ts')), entryCode, 'utf8');
  return dir;
}

interface GateState {
  hold?: Promise<void>;
  entered: number;
  active: number;
  maxActive: number;
}

function makeGate(label: string): { state: GateState; key: string } {
  const key = `__piBotHostLockHardening_${label}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const state: GateState = { entered: 0, active: 0, maxActive: 0 };
  (globalThis as Record<string, unknown>)[key] = state;
  globalKeys.push(key);
  return { state, key };
}

/** A plugin whose apply() tracks concurrency and can be held on a test-controlled promise. */
function gatedEntry(gateKey: string): string {
  return `
export default {
  async apply() {
    const g = globalThis[${JSON.stringify(gateKey)}];
    if (!g) return;
    g.entered += 1;
    g.active += 1;
    g.maxActive = Math.max(g.maxActive, g.active);
    const hold = g.hold;
    if (hold) g.hold = undefined;
    try {
      if (hold) await hold;
    } finally {
      g.active -= 1;
    }
  },
};
`;
}

function makeKernelEnv(options: { loadTimeoutMs?: number; disposeTimeoutMs?: number } = {}) {
  const root = makeTempDir('pi-bot-kph-host-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir,
    dbFile,
    safeMode: false,
    ...(options.loadTimeoutMs !== undefined ? { loadTimeoutMs: options.loadTimeoutMs } : {}),
    ...(options.disposeTimeoutMs !== undefined ? { disposeTimeoutMs: options.disposeTimeoutMs } : {}),
  });
  return { root, pluginsDir, dataDir, dbFile, kernel };
}

afterEach(() => {
  for (const key of globalKeys.splice(0)) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('host per-plugin lock hardening', () => {
  it('serialises concurrent public reloadPlugin / updatePluginState / presetPluginState on the same id without deadlock', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    const id = 'lock-conc';
    const gate = makeGate('same-id');
    writePlugin(
      pluginsDir,
      { id, name: 'Lock Conc', version: '1.0.0', description: 'Same-id concurrency probe', entry: 'index.ts' },
      gatedEntry(gate.key),
    );
    try {
      await kernel.presetPluginState(id, { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.equal(kernel.getPlugin(id)?.status, 'active');
      assert.equal(gate.state.entered, 1);

      // Hold the NEXT mount (the reload below) so the reload stays inside its lock critical section.
      const hold = deferred<void>();
      gate.state.hold = hold.promise;
      const reloadP = kernel.reloadPlugin(id);
      await waitFor(() => gate.state.entered >= 2, 3000, 'reload mount entered');

      let updateSettled = false;
      const updateP = kernel.updatePluginState(id, { config: { concurrent: 'yes' } }).then((value) => {
        updateSettled = true;
        return value;
      });
      let presetSettled = false;
      const presetP = kernel.presetPluginState(id, { config: { presetApplied: true } }).then(() => {
        presetSettled = true;
      });
      let secondReloadSettled = false;
      const reload2P = kernel.reloadPlugin(id).then((value) => {
        secondReloadSettled = true;
        return value;
      });

      // Queued same-id public calls must wait for the held reload, not wedge or barge in.
      await sleepTicks(8);
      assert.equal(updateSettled, false, 'updatePluginState must wait for the same-id lock');
      assert.equal(presetSettled, false, 'presetPluginState must wait for the same-id lock');
      assert.equal(secondReloadSettled, false, 'second reloadPlugin must wait for the same-id lock');
      assert.equal(pendingPluginLockCount(), 1, 'all queued calls share the single per-id lock entry');

      hold.resolve();
      const [reloaded, updated, reloaded2] = await withTimeout(
        Promise.all([reloadP, updateP, reload2P]),
        10_000,
        'same-id concurrent reloadPlugin/updatePluginState/presetPluginState',
      );
      await withTimeout(presetP, 10_000, 'queued presetPluginState');

      assert.equal(reloaded?.id, id);
      assert.equal(reloaded?.status, 'active');
      assert.equal(updated?.status, 'active', 'updatePluginState returns fresh active view');
      assert.equal(reloaded2?.status, 'active');
      assert.equal(gate.state.maxActive, 1, 'same-id mounts must never overlap');

      // Both queued config writes landed and nothing was lost by serialisation.
      const finalView = kernel.getPlugin(id);
      assert.equal(finalView?.config.concurrent, 'yes');
      assert.equal(finalView?.config.presetApplied, true);
      assert.deepEqual(finalView, kernel.listPlugins().find((p) => p.id === id));
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('does not deadlock when full reload() races single-plugin reloadPlugin / updatePluginState / reloadPlugin(again)', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    const gateA = makeGate('full-with-aa');
    const gateB = makeGate('full-with-zz');
    writePlugin(
      pluginsDir,
      { id: 'aa-one', name: 'AA One', version: '1.0.0', description: 'Full reload race A', entry: 'index.ts' },
      gatedEntry(gateA.key),
    );
    writePlugin(
      pluginsDir,
      { id: 'zz-two', name: 'ZZ Two', version: '1.0.0', description: 'Full reload race Z', entry: 'index.ts' },
      gatedEntry(gateB.key),
    );
    try {
      await kernel.presetPluginState('aa-one', { enabled: true });
      await kernel.presetPluginState('zz-two', { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.equal(kernel.getPlugin('aa-one')?.status, 'active');
      assert.equal(kernel.getPlugin('zz-two')?.status, 'active');

      await withTimeout(
        Promise.all([
          kernel.reload(),
          kernel.reloadPlugin('aa-one'),
          kernel.updatePluginState('zz-two', { config: { raced: 1 } }),
          kernel.reload(),
          kernel.reloadPlugin('zz-two'),
          kernel.reloadPlugin('aa-one'),
        ]),
        12_000,
        'full reload + single-plugin mutations',
      );

      assert.equal(kernel.getPlugin('aa-one')?.status, 'active');
      assert.equal(kernel.getPlugin('zz-two')?.status, 'active');
      assert.equal(kernel.getPlugin('zz-two')?.config.raced, 1);
      assert.equal(gateA.state.maxActive, 1);
      assert.equal(gateB.state.maxActive, 1);
      for (const view of kernel.listPlugins()) {
        assert.deepEqual(kernel.getPlugin(view.id), view);
      }
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('full reload() keeps loading remaining plugins when one plugin fails', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    writePlugin(
      pluginsDir,
      { id: 'aa-healthy', name: 'AA Healthy', version: '1.0.0', description: 'Healthy A', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'mm-broken', name: 'MM Broken', version: '1.0.0', description: 'Fails to load', entry: 'index.ts' },
      `export default { apply() { throw new Error('simulated broken plugin apply'); } };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'zz-healthy', name: 'ZZ Healthy', version: '1.0.0', description: 'Healthy Z', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    try {
      await kernel.presetPluginState('aa-healthy', { enabled: true });
      await kernel.presetPluginState('mm-broken', { enabled: true });
      await kernel.presetPluginState('zz-healthy', { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      const brokenStart = kernel.getPlugin('mm-broken');
      assert.equal(brokenStart?.status, 'error');
      assert.match(brokenStart?.error ?? '', /simulated broken plugin apply/);

      await withTimeout(kernel.reload(), 8000, 'full reload with a failing plugin');
      assert.equal(kernel.getPlugin('aa-healthy')?.status, 'active');
      assert.equal(kernel.getPlugin('zz-healthy')?.status, 'active');
      const broken = kernel.getPlugin('mm-broken');
      assert.equal(broken?.status, 'error');
      assert.match(broken?.error ?? '', /simulated broken plugin apply/);
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('getPlugin is deep-equal to listPlugins().find, O(1) (does not call listPlugins), and reflects updates immediately', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    writePlugin(
      pluginsDir,
      { id: 'view-a', name: 'View A', version: '1.2.3', description: 'View plugin A', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    writePlugin(
      pluginsDir,
      { id: 'view-b', name: 'View B', version: '2.0.0', description: 'View plugin B', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    try {
      await kernel.presetPluginState('view-a', { enabled: true });
      await kernel.presetPluginState('view-b', { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');

      for (const view of kernel.listPlugins()) {
        assert.deepEqual(kernel.getPlugin(view.id), view, `getPlugin(${view.id}) must equal listPlugins().find`);
      }
      assert.equal(kernel.getPlugin('missing-id'), undefined);
      assert.equal(kernel.listPlugins().find((p) => p.id === 'missing-id'), undefined);

      // O(1) check: getPlugin must read the record map, never delegate to the full list.
      const originalListPlugins = kernel.listPlugins;
      kernel.listPlugins = () => {
        throw new Error('getPlugin must not call listPlugins()');
      };
      try {
        assert.equal(kernel.getPlugin('view-a')?.id, 'view-a');
        assert.equal(kernel.getPlugin('view-b')?.status, 'active');
      } finally {
        kernel.listPlugins = originalListPlugins;
      }

      // updatePluginState -> getPlugin reflects the new state immediately (no stale cache).
      const disabled = await withTimeout(
        kernel.updatePluginState('view-a', { enabled: false }),
        5000,
        'updatePluginState(disable)',
      );
      assert.equal(disabled?.enabled, false);
      const afterDisable = kernel.getPlugin('view-a');
      assert.equal(afterDisable?.enabled, false);
      assert.equal(afterDisable?.status, 'disabled');
      assert.deepEqual(afterDisable, kernel.listPlugins().find((p) => p.id === 'view-a'));

      // presetPluginState (registry-only write) is visible to getPlugin right away too.
      await withTimeout(
        kernel.presetPluginState('view-a', {
          enabled: true,
          scope: { scope: 'selected', bots: ['bot-x'] },
          config: { threshold: 7 },
        }),
        5000,
        'presetPluginState(re-enable)',
      );
      const afterPreset = kernel.getPlugin('view-a');
      assert.equal(afterPreset?.enabled, true);
      assert.deepEqual(afterPreset?.scope, { scope: 'selected', bots: ['bot-x'] });
      assert.equal(afterPreset?.config.threshold, 7);
      assert.deepEqual(afterPreset, kernel.listPlugins().find((p) => p.id === 'view-a'));

      // Bot config writes and reloads are reflected without any stale snapshot.
      const withBotConfig = await withTimeout(
        kernel.updatePluginState('view-b', { botId: 'bot-1', botConfig: { level: 3 } }),
        5000,
        'updatePluginState(botConfig)',
      );
      assert.deepEqual(withBotConfig?.botConfigs['bot-1'], { level: 3 });
      assert.deepEqual(kernel.getPlugin('view-b'), kernel.listPlugins().find((p) => p.id === 'view-b'));

      await withTimeout(kernel.reloadPlugin('view-a'), 8000, 'reloadPlugin(view-a)');
      const afterReload = kernel.getPlugin('view-a');
      assert.equal(afterReload?.status, 'active');
      assert.equal(afterReload?.config.threshold, 7);
      assert.deepEqual(afterReload, kernel.listPlugins().find((p) => p.id === 'view-a'));
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('discardPluginRecordUnlocked drops memory record/resources without touching DB; removePluginUnlocked still deletes registry + bot config', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    const id = 'discard-target';
    writePlugin(
      pluginsDir,
      { id, name: 'Discard Target', version: '1.0.0', description: 'Discard probe', entry: 'index.ts' },
      `export default { apply() {} };`,
    );
    try {
      await kernel.presetPluginState(id, { enabled: true, config: { keep: 'v1' } });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      const withBot = await withTimeout(
        kernel.updatePluginState(id, { botId: 'bot-1', botConfig: { threshold: 5 } }),
        5000,
        'write bot config',
      );
      assert.deepEqual(withBot?.botConfigs['bot-1'], { threshold: 5 });
      assert.equal(kernel.getPlugin(id)?.status, 'active');

      // Caller is responsible for holding the per-plugin lock (creator lock scope).
      await withTimeout(
        withPluginLock(id, () => kernel.discardPluginRecordUnlocked(id)),
        5000,
        'discardPluginRecordUnlocked',
      );
      assert.equal(kernel.getPlugin(id), undefined, 'in-memory record must be dropped');
      assert.equal(kernel.listPlugins().some((p) => p.id === id), false);
      // DB untouched: registry row + bot config survive (unlike removePlugin).
      const reg = kernel.db.getRegistry(id);
      assert.ok(reg, 'registry row must survive discardPluginRecordUnlocked');
      assert.equal(reg?.enabled, true);
      assert.equal(reg?.config.keep, 'v1');
      assert.deepEqual(kernel.db.getBotConfig(id, 'bot-1'), { threshold: 5 });

      // Idempotent repeat and unknown id are safe no-ops.
      await withTimeout(
        withPluginLock(id, () => kernel.discardPluginRecordUnlocked(id)),
        5000,
        'discard repeated',
      );
      await withTimeout(
        withPluginLock('ghost-plugin', () => kernel.discardPluginRecordUnlocked('ghost-plugin')),
        5000,
        'discard unknown id',
      );
      assert.equal(kernel.db.getRegistry('ghost-plugin'), undefined);

      // Surviving registry row means a normal locked reload re-discovers the plugin from disk.
      const reloaded = await withTimeout(kernel.reloadPlugin(id), 8000, 'reload after discard');
      assert.equal(reloaded?.status, 'active');
      assert.equal(reloaded?.config.keep, 'v1');
      assert.deepEqual(reloaded?.botConfigs['bot-1'], { threshold: 5 });

      // removePluginUnlocked keeps original semantics: deletes registry + bot config rows.
      await withTimeout(
        withPluginLock(id, () => kernel.removePluginUnlocked(id)),
        5000,
        'removePluginUnlocked',
      );
      assert.equal(kernel.getPlugin(id), undefined);
      assert.equal(kernel.db.getRegistry(id), undefined);
      assert.equal(kernel.db.getBotConfig(id, 'bot-1'), undefined);
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('full reload() skips remaining plugins and writes nothing once stop() lands mid-pass', async () => {
    const env = makeKernelEnv();
    const { kernel, pluginsDir } = env;
    const gateA = makeGate('stop-mid-aa');
    const gateB = makeGate('stop-mid-zz');
    writePlugin(
      pluginsDir,
      { id: 'aa-gated', name: 'AA Gated', version: '1.0.0', description: 'Stop mid-pass A', entry: 'index.ts' },
      gatedEntry(gateA.key),
    );
    writePlugin(
      pluginsDir,
      { id: 'zz-later', name: 'ZZ Later', version: '1.0.0', description: 'Stop mid-pass Z', entry: 'index.ts' },
      gatedEntry(gateB.key),
    );
    let stopped = false;
    try {
      await kernel.presetPluginState('aa-gated', { enabled: true, config: { keep: 'aa' } });
      await kernel.presetPluginState('zz-later', { enabled: true, config: { keep: 'zz' } });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.equal(gateA.state.entered, 1);
      assert.equal(gateB.state.entered, 1);

      const hold = deferred<void>();
      gateA.state.hold = hold.promise;
      let reloadSettled = false;
      const reloadP = kernel.reload().then(() => {
        reloadSettled = true;
      });
      reloadP.catch(() => undefined);
      await waitFor(() => gateA.state.entered >= 2, 3000, 'full reload re-mounted aa-gated');

      const stopP = kernel.stop();
      stopped = true;
      stopP.catch(() => undefined);
      await sleepTicks(8);
      assert.equal(reloadSettled, false, 'reload must stay in flight while the plugin mount is held');

      hold.resolve();
      await withTimeout(Promise.all([reloadP, stopP]), 10_000, 'full reload + stop() mid-pass');

      assert.equal(gateB.state.entered, 1, 'plugins after the stop point must not be loaded');
      assert.deepEqual(kernel.db.getRegistry('zz-later')?.config, { keep: 'zz' }, 'registry must not be written after stop');

      // Post-stop reload entry points are inert no-ops (no closed-DB exceptions, no re-mounts).
      await withTimeout(kernel.reload(), 5000, 'reload() after stop');
      const afterStopReload = await withTimeout(kernel.reloadPlugin('aa-gated'), 5000, 'reloadPlugin() after stop');
      assert.equal(afterStopReload, undefined);
      assert.equal(gateA.state.entered, 2, 'no plugin mounts after stop()');
      assert.equal(gateB.state.entered, 1);
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      if (!stopped) await withTimeout(kernel.stop(), 8000, 'kernel.stop()').catch(() => undefined);
    }
  });

  it('#1149: uninstalling demo while alpha disposes during full reload leaves no ENOENT ghost record or location', async () => {
    const env = makeKernelEnv({ disposeTimeoutMs: 5000 });
    const { root, kernel, pluginsDir } = env;
    const creator = new KernelPluginCreatorService({
      kernel,
      pluginsDir,
      draftsDir: path.join(root, 'drafts'),
      backupsDir: path.join(root, 'backups'),
      trashDir: path.join(root, 'trash'),
    });

    const disposeKey = `__piBotHostReloadUninstall_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const disposeHold = deferred<void>();
    const disposeGate = { entered: false, hold: disposeHold.promise };
    (globalThis as Record<string, unknown>)[disposeKey] = disposeGate;
    globalKeys.push(disposeKey);

    writePlugin(
      pluginsDir,
      { id: 'alpha', name: 'Alpha', version: '1.0.0', description: 'Async dispose gate', entry: 'index.ts' },
      `
export default {
  apply() {
    return () => {
      const g = globalThis[${JSON.stringify(disposeKey)}];
      if (g && g.hold) {
        const p = g.hold;
        g.hold = undefined;
        g.entered = true;
        return p;
      }
    };
  },
};
`,
    );
    writePlugin(
      pluginsDir,
      { id: 'demo', name: 'Demo', version: '1.0.0', description: 'Uninstalled mid-reload', entry: 'index.ts' },
      `export default { apply() {} };`,
    );

    try {
      await kernel.presetPluginState('alpha', { enabled: true });
      await kernel.presetPluginState('demo', { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.deepEqual(kernel.listPlugins().map((p) => p.id), ['alpha', 'demo']);

      // Trigger full reload; wait until alpha enters async dispose (so discovery already scanned demo).
      const reloadP = kernel.reload();
      await waitFor(() => disposeGate.entered, 5000, 'alpha entered async dispose during full reload');

      // Start uninstall while alpha holds the host opChain: creator.manage acquires demo's per-plugin
      // lock immediately and waits behind alpha, so it is guaranteed to finish uninstalling demo
      // (removing record + moving dir to trash) before full reload enters demo's lock.
      const uninstallP = creator.manage({ id: 'demo', uninstall: true });
      await sleepTicks(6);
      disposeHold.resolve();
      const [uninstalled] = await withTimeout(
        Promise.all([uninstallP, reloadP]),
        8000,
        'uninstall demo during full reload',
      );
      assert.equal(uninstalled.ok, true, uninstalled.error);
      assert.equal(uninstalled.uninstalled, true);
      assert.equal(fs.existsSync(path.join(pluginsDir, 'demo')), false);

      assert.equal(kernel.getPlugin('demo'), undefined, 'uninstalled demo must not reappear as an error record');
      assert.equal(kernel.getPluginLocation('demo'), undefined, 'uninstalled demo location must be cleared');
      assert.deepEqual(kernel.listPlugins().map((p) => p.id), ['alpha']);
      assert.equal(kernel.getPlugin('alpha')?.status, 'active');
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      disposeHold.resolve();
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('#1149: removing a scanned plugin directory directly during full reload drops its record without ENOENT', async () => {
    const env = makeKernelEnv({ disposeTimeoutMs: 5000 });
    const { kernel, pluginsDir } = env;

    const disposeKey = `__piBotHostReloadRmDir_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const disposeHold = deferred<void>();
    const disposeGate = { entered: false, hold: disposeHold.promise };
    (globalThis as Record<string, unknown>)[disposeKey] = disposeGate;
    globalKeys.push(disposeKey);

    writePlugin(
      pluginsDir,
      { id: 'alpha', name: 'Alpha', version: '1.0.0', description: 'Async dispose gate', entry: 'index.ts' },
      `
export default {
  apply() {
    return () => {
      const g = globalThis[${JSON.stringify(disposeKey)}];
      if (g && g.hold) {
        const p = g.hold;
        g.hold = undefined;
        g.entered = true;
        return p;
      }
    };
  },
};
`,
    );
    writePlugin(
      pluginsDir,
      { id: 'demo', name: 'Demo', version: '1.0.0', description: 'Deleted on disk mid-reload', entry: 'index.ts' },
      `export default { apply() {} };`,
    );

    try {
      await kernel.presetPluginState('alpha', { enabled: true });
      await kernel.presetPluginState('demo', { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.deepEqual(kernel.listPlugins().map((p) => p.id), ['alpha', 'demo']);

      const reloadP = kernel.reload();
      await waitFor(() => disposeGate.entered, 5000, 'alpha entered async dispose during full reload');
      fs.rmSync(path.join(pluginsDir, 'demo'), { recursive: true, force: true });

      disposeHold.resolve();
      await withTimeout(reloadP, 8000, 'full reload after demo dir removal');

      assert.equal(kernel.getPlugin('demo'), undefined);
      assert.equal(kernel.getPluginLocation('demo'), undefined);
      assert.deepEqual(kernel.listPlugins().map((p) => p.id), ['alpha']);
      assert.equal(kernel.getPlugin('alpha')?.status, 'active');
      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      disposeHold.resolve();
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });
});
