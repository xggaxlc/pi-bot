import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { PluginKernel } from '../src/kernel/index.js';
import { pendingPluginLockCount } from '../src/kernel/host/plugin-locks.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { readZip } from '../src/util/zip.js';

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

async function sleepTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

async function waitFor(predicate: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${label} did not happen within ${ms}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

interface GateState {
  hold?: Promise<void>;
  entered: number;
  active: number;
  maxActive: number;
}

function makeGate(label: string): { state: GateState; key: string } {
  const key = `__piBotRoutesLock_${label}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const state: GateState = { entered: 0, active: 0, maxActive: 0 };
  (globalThis as Record<string, unknown>)[key] = state;
  globalKeys.push(key);
  return { state, key };
}

function makeEnv() {
  const root = makeTempDir('pi-bot-kph-routes-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const builtinPluginsDir = path.join(root, 'builtin-kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinPluginsDir, { recursive: true });
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir,
    dataDir,
    dbFile,
    safeMode: false,
    loadTimeoutMs: 5000,
    disposeTimeoutMs: 3000,
  });
  const app = new Hono();
  registerKernelPlugins(app, { kernel });
  return { root, pluginsDir, builtinPluginsDir, kernel, app };
}

function writeGatedPlugin(pluginsDir: string, id: string, gateKey: string, extraFile = 'payload-v1'): string {
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id, name: 'Routes Gated', version: '1.2.3', description: 'Route lock probe', entry: 'index.ts' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'data.txt'), extraFile, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'index.ts'),
    `export default {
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
`,
    'utf8',
  );
  return dir;
}

afterEach(() => {
  for (const key of globalKeys.splice(0)) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('kernel-plugins routes participate in the shared per-plugin lock', () => {
  it('concurrent state / reload / full-reload / export while a reload holds the lock all finish without deadlock and keep response shapes', async () => {
    const env = makeEnv();
    const { kernel, app, pluginsDir } = env;
    const id = 'route-lock';
    const gate = makeGate('routes');
    writeGatedPlugin(pluginsDir, id, gate.key, 'payload-v1');
    try {
      await kernel.presetPluginState(id, { enabled: true });
      await withTimeout(kernel.start(), 8000, 'kernel.start()');
      assert.equal(kernel.getPlugin(id)?.status, 'active');
      assert.equal(gate.state.entered, 1);

      // Hold the next mount so the first HTTP reload stays inside its per-plugin lock section.
      const hold = deferred<void>();
      gate.state.hold = hold.promise;
      const reloadResP = app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/reload`, { method: 'POST' });
      await waitFor(() => gate.state.entered >= 2, 3000, 'HTTP reload mount entered');

      const settled = { state: false, reload2: false, full: false, export: false };
      const stateP = app
        .request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/state`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: { mode: 'fast' } }),
        })
        .then((res) => {
          settled.state = true;
          return res;
        });
      const reload2P = app
        .request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/reload`, { method: 'POST' })
        .then((res) => {
          settled.reload2 = true;
          return res;
        });
      const fullReloadP = app
        .request('http://127.0.0.1:3210/api/kernel-plugins/reload', { method: 'POST' })
        .then((res) => {
          settled.full = true;
          return res;
        });
      const exportP = app
        .request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/export`)
        .then((res) => {
          settled.export = true;
          return res;
        });

      // Every same-id entrypoint must be waiting behind the in-flight reload, not interleaving.
      await sleepTicks(10);
      assert.equal(settled.state, false, 'PUT /state must wait for the per-plugin lock');
      assert.equal(settled.reload2, false, 'second POST /:id/reload must wait for the per-plugin lock');
      assert.equal(settled.full, false, 'POST /reload must wait for the per-plugin lock');
      assert.equal(settled.export, false, 'GET /:id/export must wait for the per-plugin lock');

      hold.resolve();
      const [reloadRes, stateRes, reload2Res, fullRes, exportRes] = await withTimeout(
        Promise.all([reloadResP, stateP, reload2P, fullReloadP, exportP]),
        15_000,
        'concurrent route requests',
      );

      // POST /:id/reload — unchanged shape.
      assert.equal(reloadRes.status, 200);
      const reloadBody = (await reloadRes.json()) as {
        ok: boolean;
        plugin?: { id: string; status: string };
        services: unknown[];
        plugins: Array<{ id: string; status: string }>;
      };
      assert.equal(reloadBody.ok, true);
      assert.equal(reloadBody.plugin?.id, id);
      assert.equal(reloadBody.plugin?.status, 'active');
      assert.ok(Array.isArray(reloadBody.services));
      assert.ok(reloadBody.plugins.some((p) => p.id === id && p.status === 'active'));

      // PUT /:id/state — unchanged shape and applied config.
      assert.equal(stateRes.status, 200);
      const stateBody = (await stateRes.json()) as {
        ok: boolean;
        plugin?: { id: string; status: string; config: Record<string, unknown> };
        services: unknown[];
        plugins: unknown[];
      };
      assert.equal(stateBody.ok, true);
      assert.equal(stateBody.plugin?.id, id);
      assert.equal(stateBody.plugin?.config.mode, 'fast');
      assert.ok(Array.isArray(stateBody.services));
      assert.ok(Array.isArray(stateBody.plugins));

      // Second POST /:id/reload.
      assert.equal(reload2Res.status, 200);
      const reload2Body = (await reload2Res.json()) as { ok: boolean; plugin?: { status: string } };
      assert.equal(reload2Body.ok, true);
      assert.equal(reload2Body.plugin?.status, 'active');

      // POST /api/kernel-plugins/reload (full reload) — unchanged shape.
      assert.equal(fullRes.status, 200);
      const fullBody = (await fullRes.json()) as {
        ok: boolean;
        safeMode: boolean;
        services: unknown[];
        plugins: Array<{ id: string; status: string }>;
      };
      assert.equal(fullBody.ok, true);
      assert.equal(fullBody.safeMode, false);
      assert.ok(Array.isArray(fullBody.services));
      assert.ok(fullBody.plugins.some((p) => p.id === id && p.status === 'active'));

      // GET /:id/export — complete zip with original headers/entries (never a half-swapped tree).
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.headers.get('content-type'), 'application/zip');
      assert.equal(exportRes.headers.get('content-disposition'), `attachment; filename="${id}-1.2.3.zip"`);
      assert.equal(exportRes.headers.get('cache-control'), 'no-store');
      const zipBuf = Buffer.from(await exportRes.arrayBuffer());
      assert.equal(exportRes.headers.get('content-length'), String(zipBuf.length));
      const entries = readZip(zipBuf);
      assert.deepEqual(entries.map((e) => e.path).sort(), ['data.txt', 'index.ts', 'plugin.json']);
      assert.equal(entries.find((e) => e.path === 'data.txt')!.data.toString('utf8'), 'payload-v1');

      // Serialization held across the whole batch and the lock bookkeeping is clean.
      assert.equal(gate.state.maxActive, 1, 'same-id mounts must never overlap');
      assert.equal(pendingPluginLockCount(), 0);
      const finalView = kernel.getPlugin(id);
      assert.equal(finalView?.status, 'active');
      assert.equal(finalView?.config.mode, 'fast');
      assert.deepEqual(finalView, kernel.listPlugins().find((p) => p.id === id));
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });

  it('keeps original HTTP status codes and error JSON for invalid / unknown / builtin ids', async () => {
    const env = makeEnv();
    const { kernel, app, pluginsDir, builtinPluginsDir } = env;
    writeGatedPlugin(pluginsDir, 'known-plugin', makeGate('known').key);
    const builtinDir = path.join(builtinPluginsDir, 'builtin-pkg');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(
      path.join(builtinDir, 'plugin.json'),
      JSON.stringify({ id: 'builtin-pkg', name: 'Builtin', version: '1.0.0', description: 'Builtin', entry: 'index.ts' }),
      'utf8',
    );
    fs.writeFileSync(path.join(builtinDir, 'index.ts'), 'export default { apply() {} };', 'utf8');
    try {
      const badExport = await app.request('http://127.0.0.1:3210/api/kernel-plugins/BAD_ID/export');
      assert.equal(badExport.status, 400);
      const badExportBody = (await badExport.json()) as { ok: boolean; code: string; error: string };
      assert.equal(badExportBody.ok, false);
      assert.equal(badExportBody.code, 'invalid_id');
      assert.match(badExportBody.error, /非法插件 ID: BAD_ID/);

      const nfExport = await app.request('http://127.0.0.1:3210/api/kernel-plugins/does-not-exist/export');
      assert.equal(nfExport.status, 404);
      const nfExportBody = (await nfExport.json()) as { ok: boolean; code: string; error: string };
      assert.equal(nfExportBody.ok, false);
      assert.equal(nfExportBody.code, 'not_found');
      assert.match(nfExportBody.error, /内核插件不存在: does-not-exist/);

      const builtinExport = await app.request('http://127.0.0.1:3210/api/kernel-plugins/builtin-pkg/export');
      assert.equal(builtinExport.status, 400);
      const builtinBody = (await builtinExport.json()) as { ok: boolean; code: string };
      assert.equal(builtinBody.ok, false);
      assert.equal(builtinBody.code, 'builtin_protected');

      const badReload = await app.request('http://127.0.0.1:3210/api/kernel-plugins/BAD_ID/reload', { method: 'POST' });
      assert.equal(badReload.status, 400);
      const badReloadBody = (await badReload.json()) as { code: string; error: string };
      assert.equal(badReloadBody.code, 'invalid_id');
      assert.match(badReloadBody.error, /非法插件 ID: BAD_ID/);

      const nfReload = await app.request('http://127.0.0.1:3210/api/kernel-plugins/nope/reload', { method: 'POST' });
      assert.equal(nfReload.status, 404);
      const nfReloadBody = (await nfReload.json()) as { code: string; error: string };
      assert.equal(nfReloadBody.code, 'not_found');
      assert.match(nfReloadBody.error, /内核插件不存在: nope/);

      const nfState = await app.request('http://127.0.0.1:3210/api/kernel-plugins/nope/state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(nfState.status, 404);
      const nfStateBody = (await nfState.json()) as { code: string; error: string };
      assert.equal(nfStateBody.code, 'not_found');
      assert.match(nfStateBody.error, /内核插件不存在或清单无效: nope/);

      assert.equal(pendingPluginLockCount(), 0);
    } finally {
      await withTimeout(kernel.stop(), 8000, 'kernel.stop()');
    }
  });
});
