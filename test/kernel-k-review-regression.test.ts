import { fsStamp } from '../src/util/files.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { KernelHttpService } from '../src/kernel/services/http-registry.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function writeFiles(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}
function listStagingLeftovers(pluginsDir: string): string[] {
  return fs.readdirSync(pluginsDir).filter((n) => n.startsWith('.'));
}

async function sendRstUpgrade(port: number, reqPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const payload =
        `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nContent-Length: 200000\r\n\r\n` +
        'x'.repeat(4096);
      sock.write(payload, () => {
        sock.resetAndDestroy();
        resolve();
      });
    });
    sock.once('error', reject);
  });
  // Give server a tick to attempt writing 401/404 onto the reset socket.
  await new Promise((r) => setTimeout(r, 100));
}

test('K1: TCP RST during upgrade rejection (401/404) never raises uncaughtException', async (t) => {
  const httpSvc = new KernelHttpService();
  httpSvc.mountWs('auth-ws', (ws) => ws.send('ok'), { path: '/ws', auth: 'session' });
  const server = http.createServer();
  const closeWs = httpSvc.attachUpgradeServer(server, {
    verifyUpgrade: () => ({ ok: false, status: 401, statusText: 'Unauthorized', body: { error: 'unauthorized' } }),
    verifyHostOnly: () => ({ ok: true }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  t.after(async () => {
    await closeWs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const uncaught: Error[] = [];
  const onUncaught = (err: Error) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    for (let i = 0; i < 5; i += 1) {
      await sendRstUpgrade(port, '/api/p/nope/ws'); // 404 mount not found
      await sendRstUpgrade(port, '/api/p/auth-ws/ws'); // 401 guard rejected
    }
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught.map((e) => e.message), [], 'rejected upgrade socket must not emit uncaughtException on EPIPE/ECONNRESET');
});

function makeCreatorEnv() {
  const root = makeTempDir('pi-bot-k4-');
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir: path.join(root, 'drafts'),
    backupsDir: path.join(root, 'backups'),
    trashDir: path.join(root, 'trash'),
  });
  return { root, pluginsDir, kernel, creator };
}

async function publishWithDeps(
  env: ReturnType<typeof makeCreatorEnv>,
  id: string,
  version: string,
  depVersion: string,
  codeMarker: string,
) {
  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version, description: version, entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': depVersion } }),
      'index.ts': `export const marker = '${codeMarker}'; export default { apply() {} };`,
    },
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));
  const applied = await env.creator.applyDraft({ id, enable: true });
  assert.equal(applied.ok, true, applied.errors?.join('; '));
  writeFiles(path.join(env.pluginsDir, id, 'node_modules/pkg-a'), {
    'package.json': JSON.stringify({ name: 'pkg-a', version: depVersion }),
    'index.js': `module.exports = { v: '${depVersion}' };`,
  });
}

test('K4 case 1: backupLiveDirectory failure keeps original node_modules and leaves no temp staging dirs', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-backup-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });
  assert.equal(saved.ok, true);

  const origBackup = (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory;
  (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory = () => {
    throw new Error('simulated backup failure');
  };
  try {
    await assert.rejects(() => env.creator.applyDraft({ id }), /simulated backup failure/);
  } finally {
    (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory = origBackup;
  }

  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'package.json'), 'utf8')).dependencies['pkg-a'], '1.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/package.json'), 'utf8')).version, '1.0.0');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), [], 'no leftover staging dirs after backup failure');
});

test('K4 case 2: presetPluginState failure with unchanged deps restores code AND node_modules and cleans temp dirs', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-same-deps-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  const saved2 = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });
  assert.equal(saved2.ok, true, saved2.errors.join('; '));
  const origUpsert = env.kernel.db.upsertRegistry.bind(env.kernel.db);
  env.kernel.db.upsertRegistry = (row: Parameters<typeof origUpsert>[0]) => {
    if (row.pluginId === id) throw new Error('simulated preset write failure');
    return origUpsert(row);
  };
  try {
    await assert.rejects(() => env.creator.applyDraft({ id, config: { v: '2' } }), /simulated preset write failure/);
  } finally {
    env.kernel.db.upsertRegistry = origUpsert;
  }

  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/package.json'), 'utf8')).version, '1.0.0');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), []);
});

test('K4 case 3: presetPluginState failure with CHANGED deps restores old package.json and matching old node_modules', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-diff-deps-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  const saved2 = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '2.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });
  assert.equal(saved2.ok, true, saved2.errors.join('; '));
  const origUpsert = env.kernel.db.upsertRegistry.bind(env.kernel.db);
  env.kernel.db.upsertRegistry = (row: Parameters<typeof origUpsert>[0]) => {
    if (row.pluginId === id) throw new Error('simulated preset write failure');
    return origUpsert(row);
  };
  try {
    await assert.rejects(() => env.creator.applyDraft({ id, config: { v: '2' } }), /simulated preset write failure/);
  } finally {
    env.kernel.db.upsertRegistry = origUpsert;
  }

  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'package.json'), 'utf8')).dependencies['pkg-a'], '1.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/package.json'), 'utf8')).version,
    '1.0.0',
    'old node_modules must survive even when V2 declared different dependencies',
  );
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), []);
});

test('K4 rollback: failure before swap keeps original live node_modules and no leftover temp dirs', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-rollback-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');
  await publishWithDeps(env, id, '2.0.0', '1.0.0', 'v2');

  const origBackup = (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory;
  (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory = () => {
    throw new Error('simulated backup failure during rollback');
  };
  const res = await (async () => {
    try {
      return await env.creator.rollback(id);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      (env.creator as unknown as { backupLiveDirectory: unknown }).backupLiveDirectory = origBackup;
    }
  })();
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/package.json'), 'utf8')).version, '1.0.0');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), []);
});

test('K3: timed-out plugin late mountWs is ignored and cannot displace a reloaded mount', async (t) => {
  const root = makeTempDir('pi-bot-k3-timeout-');
  const pluginsDir = path.join(root, 'plugins');
  writeFiles(path.join(pluginsDir, 'late-ws'), {
    'plugin.json': JSON.stringify({
      id: 'late-ws', name: 'Late WS', version: '1.0.0', description: 'late ws', entry: 'index.ts', inject: ['http'],
    }),
    'index.ts': `
      import { defineKernelPlugin } from 'pi-bot/kernel';
      const gate = globalThis.__LATE_WS_GATE__;
      export default defineKernelPlugin({
        inject: ['http'],
        async apply(ctx) {
          await new Promise((resolve) => { gate.release = resolve; });
          ctx.http.mountWs('late-ws', () => {}, { path: '/late' });
          ctx.http.mountWs('late-ws', () => {}, { path: '/ws' });
        },
      });
    `,
  });
  ((globalThis as Record<string, unknown>).__LATE_WS_GATE__) = { release: undefined };
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
    loadTimeoutMs: 150,
  });
  await kernel.presetPluginState('late-ws', { enabled: true });
  await kernel.start();
  t.after(async () => {
    delete (globalThis as Record<string, unknown>).__LATE_WS_GATE__;
    await kernel.stop();
  });

  // Re-mount plugin cleanly (or register a fresh mount at /ws), then let stale attempt run late code.
  kernel.http.mountWs('late-ws', () => {}, { path: '/ws' });
  const gate = (globalThis as Record<string, unknown>).__LATE_WS_GATE__ as { release?: () => void };
  gate.release?.();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(
    kernel.http.routesOf('late-ws').some((r) => r.prefix.endsWith('/late')),
    false,
    'stale timed-out attempt must not mount ws routes',
  );
});

test('K4 recovery-failure safety: if restoring backup code fails, original node_modules is NOT deleted and error names its path', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-restore-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '2.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });

  // Make restoreLiveDirectoryFromBackup fail by blocking renameSync into liveTarget.
  const origRenameSync = fs.renameSync.bind(fs);
  const liveTarget = path.join(env.pluginsDir, id);
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    if (path.resolve(String(dest)) === liveTarget && String(src).includes('.restore-')) {
      throw new Error('simulated rename failure blocking restore');
    }
    return origRenameSync(src, dest);
  }) as typeof fs.renameSync);
  const origUpsert = env.kernel.db.upsertRegistry.bind(env.kernel.db);
  env.kernel.db.upsertRegistry = (row: Parameters<typeof origUpsert>[0]) => {
    if (row.pluginId === id) throw new Error('simulated preset failure');
    return origUpsert(row);
  };

  let caught: Error | undefined;
  try {
    await env.creator.applyDraft({ id, config: { v: '2' } });
  } catch (err) {
    caught = err as Error;
  } finally {
    t.mock.restoreAll();
    env.kernel.db.upsertRegistry = origUpsert;
  }
  assert.ok(caught, 'applyDraft must reject');
  assert.match(caught!.message, /node_modules preserved at/);
  const m = caught!.message.match(/node_modules preserved at (.+?)(?:\)|$)/);
  assert.ok(m, caught!.message);
  const preservedPkgJson = path.join(m![1]!, 'pkg-a', 'package.json');
  assert.equal(fs.existsSync(preservedPkgJson), true, `original node_modules must still exist at ${preservedPkgJson}`);
  assert.equal(JSON.parse(fs.readFileSync(preservedPkgJson, 'utf8')).version, '1.0.0');
});

test('K4 swap failure: when swapDirectoryAtomic itself fails, old node_modules is moved back and no temp dirs remain', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'k4-swap-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '2.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });

  // Block renameSync from .staging-* into liveDir (swapDirectoryAtomic uses random .swap-* sibling first for live->backupTmp).
  const origRenameSync = fs.renameSync.bind(fs);
  const liveTarget = path.resolve(env.pluginsDir, id);
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    const dst = path.resolve(String(dest));
    if (dst === liveTarget && String(src).includes('.staging-')) {
      throw new Error('simulated swap rename failure');
    }
    return origRenameSync(src, dest);
  }) as typeof fs.renameSync);

  await assert.rejects(() => env.creator.applyDraft({ id }), /simulated swap rename failure/);
  t.mock.restoreAll();

  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/package.json'), 'utf8')).version, '1.0.0');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), [], 'no leftover temp directories after failed swap');
});

test('deps comparison: lock file mismatch on only one side (live installed, draft has none) still carries node_modules on apply and rollback', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'lock-asym';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1'); // backup v1 created BEFORE lock file existed (no package-lock.json in backup)

  // Simulate running installDeps creating package-lock.json in liveDir.
  fs.writeFileSync(path.join(env.pluginsDir, id, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));

  // Publish V2 with same dependencies and NO package-lock.json in draft.
  const saved2 = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });
  assert.equal(saved2.ok, true);
  const applied2 = await env.creator.applyDraft({ id });
  assert.equal(applied2.ok, true, applied2.errors?.join('; '));
  assert.equal(
    fs.existsSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/index.js')),
    true,
    'node_modules must be carried over when only liveDir has package-lock.json',
  );

  // Rollback to V1 backup (which also has NO package-lock.json while liveDir does).
  const rolled = await env.creator.rollback(id);
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.plugin?.version, '1.0.0');
  assert.equal(
    fs.existsSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/index.js')),
    true,
    'node_modules must be carried over on rollback when backup has no package-lock.json',
  );
});

test('installDeps keeps .git and symlinks on success, and restores old node_modules if commit swap fails', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'inst-preserve';
  const liveDir = path.join(env.pluginsDir, id);
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id, name: id, version: '1.0.0', description: '1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `export default { apply() {} };`,
    '.git/HEAD': 'ref: refs/heads/main\n',
    'local-helper.js': 'module.exports = 42;\n',
    'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
    'node_modules/pkg-a/index.js': `module.exports = { v: 'old' };`,
  });
  fs.symlinkSync('local-helper.js', path.join(liveDir, 'link-helper.js'));

  const creatorWithNpm = new KernelPluginCreatorService({
    kernel: env.kernel,
    pluginsDir: env.pluginsDir,
    draftsDir: path.join(env.root, 'drafts'),
    backupsDir: path.join(env.root, 'backups'),
    trashDir: path.join(env.root, 'trash'),
    runNpm: async ({ cwd }) => {
      writeFiles(path.join(cwd, 'node_modules/pkg-a'), {
        'package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
        'index.js': `module.exports = { v: 'new' };`,
      });
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{"lockfileVersion":3}');
      return { code: 0, output: 'ok' };
    },
  });

  const res = await creatorWithNpm.installDeps(id);
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.readFileSync(path.join(liveDir, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  assert.equal(fs.lstatSync(path.join(liveDir, 'link-helper.js')).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(liveDir, 'node_modules/pkg-a/index.js'), 'utf8'), /'new'/);
  assert.equal(fs.existsSync(path.join(liveDir, 'package-lock.json')), true);

  // Now simulate commit failure (renameSync into live node_modules fails) -> old node_modules must come back.
  const origRename = fs.renameSync.bind(fs);
  const realLiveNm = path.join(fs.realpathSync(liveDir), 'node_modules');
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    if (path.resolve(String(dest)) === realLiveNm && path.basename(path.dirname(String(src))).startsWith('.npm-staging-')) {
      throw new Error('simulated commit rename failure');
    }
    return origRename(src, dest);
  }) as typeof fs.renameSync);

  const failedInstall = await creatorWithNpm.installDeps(id);
  t.mock.restoreAll();
  assert.equal(failedInstall.ok, false);
  assert.match(failedInstall.error ?? '', /simulated commit rename failure/);
  assert.equal(fs.existsSync(path.join(liveDir, 'node_modules/pkg-a/index.js')), true, 'old node_modules must be restored after commit failure');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), []);
});

test('K4 (#43): when restoration fails and no node_modules exist, error omits preserved-at path and removes temp dirs', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'no-nm-restore-fail';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');
  // Remove live node_modules and publish a draft WITHOUT node_modules so live ends up without node_modules.
  fs.rmSync(path.join(env.pluginsDir, id, 'node_modules'), { recursive: true, force: true });
  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const v = 2; export default { apply() {} };`,
    },
  });
  assert.equal(saved.ok, true);
  const applied = await env.creator.applyDraft({ id });
  assert.equal(applied.ok, true, applied.errors?.join('; '));
  assert.equal(fs.existsSync(path.join(env.pluginsDir, id, 'node_modules')), false);

  // Next apply: presetPluginState fails AND restoreLiveDirectoryFromBackup fails (rename into liveDir blocked),
  // while plugin has NO node_modules anywhere -> must NOT claim "preserved at ..." and must clean temp dirs.
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '3.0.0', description: '3', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const v = 3; export default { apply() {} };`,
    },
  });
  const liveTarget = path.resolve(env.pluginsDir, id);
  const origRename = fs.renameSync.bind(fs);
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    if (path.resolve(String(dest)) === liveTarget && path.basename(String(src)).startsWith('.restore-')) {
      throw new Error('simulated restore rename failure');
    }
    return origRename(src, dest);
  }) as typeof fs.renameSync);
  t.mock.method(env.kernel, 'presetPluginStateUnlocked', async () => {
    throw new Error('simulated preset failure');
  });

  let caught: Error | undefined;
  try {
    await env.creator.applyDraft({ id });
  } catch (e) {
    caught = e as Error;
  } finally {
    t.mock.restoreAll();
  }
  assert.ok(caught, 'applyDraft must fail');
  assert.match(caught!.message, /state restoration failed/);
  assert.doesNotMatch(caught!.message, /preserved at/, 'must not report a preserved path when there is no node_modules');
  assert.deepEqual(listStagingLeftovers(env.pluginsDir), [], 'no leftover staging or hold directories');
});

test('K4 (#43): applyDraft catch does not delete staging preserved by swapPluginDirectorySafely', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'preserve-staging-nm';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');
  const liveNm = path.join(env.pluginsDir, id, 'node_modules');
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const v = 2; export default { apply() {} };`,
    },
  });

  // Same deps -> carryMatch=true moves holdNm into stagingDir/node_modules before backupLiveDirectory.
  // Make backupLiveDirectory throw (patch fs.mkdirSync inside backupsDir), and make rescuing node_modules
  // from stagedNm -> holdNm fail -> stagingDir/node_modules is now the ONLY remaining copy of node_modules.
  const backupsDir = path.join(env.root, 'backups');
  const origRename = fs.renameSync.bind(fs);
  const origMkdir = fs.mkdirSync.bind(fs);
  let rescueFailed = false;
  t.mock.method(fs, 'mkdirSync', ((dir: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    if (path.resolve(String(dir)).startsWith(path.resolve(backupsDir))) {
      throw new Error('simulated backup mkdir failure');
    }
    return origMkdir(dir, opts as fs.MakeDirectoryOptions);
  }) as typeof fs.mkdirSync);
  // Make rescue rename from stagedNm to holdNm fail once, and the subsequent restore into liveNm also fail
  // ONLY when dest === liveNm (so stagedNm remains the sole surviving copy). Then assert creator catch did not delete it.
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    const dst = path.resolve(String(dest));
    if (dst.endsWith('node_modules') && path.basename(String(src)) === 'node_modules' && path.basename(path.dirname(String(src))).startsWith('.staging-')) {
      rescueFailed = true;
      throw new Error('simulated rescue rename failure');
    }
    return origRename(src, dest);
  }) as typeof fs.renameSync);

  let caught: Error | undefined;
  try {
    await env.creator.applyDraft({ id });
  } catch (e) {
    caught = e as Error;
  } finally {
    t.mock.restoreAll();
  }
  assert.ok(caught, 'applyDraft must fail');
  assert.equal(rescueFailed, true);
  assert.match(caught!.message, /previous node_modules preserved at (.*\/node_modules)/);
  const preservedPath = caught!.message.match(/previous node_modules preserved at ([^)\s]+)/)?.[1];
  assert.ok(preservedPath, 'error must include preserved node_modules path');
  assert.equal(fs.existsSync(path.join(preservedPath!, 'pkg-a/package.json')), true, 'preserved node_modules must still exist on disk');
  // Clean up the intentionally preserved leftover so tmp cleanup sees no stray staging dir.
  fs.rmSync(path.dirname(preservedPath!), { recursive: true, force: true });
  // liveDir lost its node_modules (moved to hold then preserved path); verify creator.ts catch did NOT delete it.
  assert.equal(fs.existsSync(liveNm), false);
});

test('installDeps double fault: when staged swap fails AND moving old node_modules back fails, old deps survive in reported path', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'double-fault';
  const liveDir = path.join(env.pluginsDir, id);
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id, name: id, version: '1.0.0', description: '1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `export default { apply() {} };`,
    'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
    'node_modules/pkg-a/index.js': `module.exports = { v: 'old-only-copy' };`,
  });

  const creatorWithNpm = new KernelPluginCreatorService({
    kernel: env.kernel,
    pluginsDir: env.pluginsDir,
    draftsDir: path.join(env.root, 'drafts'),
    backupsDir: path.join(env.root, 'backups'),
    trashDir: path.join(env.root, 'trash'),
    runNpm: async ({ cwd }) => {
      writeFiles(path.join(cwd, 'node_modules/pkg-a'), {
        'package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
        'index.js': `module.exports = { v: 'staged-broken' };`,
      });
      return { code: 0, output: 'ok' };
    },
  });

  // Case A: staged -> live rename fails; removing liveNm fails; restoring oldNmInHold -> liveNm also fails.
  const origRename = fs.renameSync.bind(fs);
  const origRmSync = fs.rmSync.bind(fs);
  const realLiveNm = path.join(fs.realpathSync(liveDir), 'node_modules');
  t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
    if (path.resolve(String(target)) === realLiveNm) {
      throw new Error('EIO rmSync liveNm injected');
    }
    return origRmSync(target, opts as fs.RmOptions);
  }) as typeof fs.rmSync);
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    const dst = path.resolve(String(dest));
    const baseSrc = path.basename(path.dirname(String(src)));
    // Block staged -> live and hold -> live renames of node_modules, allow live -> hold.
    if (dst === realLiveNm && (baseSrc.startsWith('.npm-staging-') || baseSrc.startsWith('.nm-install-old-'))) {
      throw new Error('EIO injected');
    }
    return origRename(src, dest);
  }) as typeof fs.renameSync);

  const res = await creatorWithNpm.installDeps(id);
  t.mock.restoreAll();

  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /EIO injected/);
  assert.match(res.error ?? '', /previous node_modules preserved at /);
  const preservedNm = res.error!.match(/previous node_modules preserved at ([^)\s]+)/)?.[1];
  assert.ok(preservedNm, 'error must name preserved node_modules path');
  assert.equal(fs.existsSync(path.join(preservedNm!, 'pkg-a/index.js')), true, 'old node_modules must exist at reported path');
  assert.match(fs.readFileSync(path.join(preservedNm!, 'pkg-a/index.js'), 'utf8'), /old-only-copy/);
  assert.equal(fs.existsSync(realLiveNm), false, 'old deps were not restored into liveNm (stayed in preserved path)');
  // Clean up preserved hold dir so tmp-cleanup doesn't hold leftover
  fs.rmSync(path.dirname(preservedNm!), { recursive: true, force: true });
});

test('rollback: returns install-deps notice when deps differ on success and backup declares deps, omits notice when backup declares none', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'rb-notice';
  const liveDir = path.join(env.pluginsDir, id);
  // V1 backup: has package.json declaring dep 'pkg-a' (host/optional or lazy-loaded, code does not require it at load)
  writeFiles(liveDir, {
    'plugin.json': JSON.stringify({ id, name: id, version: '1.0.0', description: '1', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
    'index.ts': `export default { apply(ctx) { ctx.provide('ver', 'v1'); } };`,
  });
  await env.kernel.presetPluginState(id, { enabled: true });
  await env.kernel.start();

  // Publish V2 via applyDraft with different dep version -> V1 backup saved (no node_modules in backup).
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '2.0.0' } }),
      'index.ts': `export default { apply(ctx) { ctx.provide('ver', 'v2'); } };`,
    },
  });
  const ap = await env.creator.applyDraft({ id });
  assert.equal(ap.ok, true, ap.errors?.join('; '));

  // Now live has node_modules pkg-a@1.0.0 installed (old version) so V2 rollback backup from V1 (dep 1.0.0) differs
  // from live package.json (2.0.0): rollback target backup has dep 1.0.0, live has 2.0.0 -> depsMatch false.
  // To make rollback SUCCEED despite deps mismatch, rollback code must not fail to import:
  // V1 code doesn't import pkg-a, and live has NO node_modules (so pkg-a@1.0.0 isn't loaded) -> reload succeeds.
  writeFiles(path.join(liveDir, 'node_modules/pkg-a'), {
    'package.json': JSON.stringify({ name: 'pkg-a', version: '2.0.0' }),
    'index.js': `module.exports = {};`,
  });
  // Backup for current live V2 will be V2 (deps 2.0.0); rollback goes to V1 (deps 1.0.0) != live (2.0.0).
  // V1 code doesn't require pkg-a, so plugin loads active!
  const rolled = await env.creator.rollback(id);
  assert.equal(rolled.plugin?.version, '1.0.0');
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.plugin?.status, 'active');
  assert.match((rolled as { warning?: string }).warning ?? '', /install-deps/i);

  // Now create a backup with NO declared deps and live WITH declared deps, rollback -> ok and NO install-deps warning.
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '3.0.0', description: '3', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true }),
      'index.ts': `export default { apply(ctx) { ctx.provide('ver', 'v3'); } };`,
    },
  });
  // Draft validate might allow package.json without deps; apply creates backup of V1 (which HAS deps).
  const ap3 = await env.creator.applyDraft({ id });
  assert.equal(ap3.ok, true, ap3.errors?.join('; '));
  // Now backup list top is V1 (deps), below is V1... use explicit stamp: backup of V3 (no deps) is created on NEXT apply.
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '4.0.0', description: '4', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export default { apply(ctx) { ctx.provide('ver', 'v4'); } };`,
    },
  });
  const ap4 = await env.creator.applyDraft({ id });
  assert.equal(ap4.ok, true);
  // Find backup stamp for V3 (package.json without dependencies).
  const backups = env.creator.listBackups(id);
  let v3Stamp: string | undefined;
  for (const b of backups) {
    const pkgP = path.join(env.root, 'backups', id, b.stamp, 'package.json');
    if (fs.existsSync(pkgP)) {
      const pj = JSON.parse(fs.readFileSync(pkgP, 'utf8'));
      if (!pj.dependencies && b.stamp !== rolled.backupId) {
        // V3 has version 3.0.0 in plugin.json
        const meta = JSON.parse(fs.readFileSync(path.join(env.root, 'backups', id, b.stamp, 'plugin.json'), 'utf8'));
        if (meta.version === '3.0.0') v3Stamp = b.stamp;
      }
    }
  }
  assert.ok(v3Stamp, 'expected a backup of version 3.0.0 without declared deps');
  // Live has deps (pkg-a 1.0.0) vs target V3 backup has none -> depsMatch false, backup has NO declared deps -> NO notice.
  const rolledNoDeps = await env.creator.rollback(id, v3Stamp);
  assert.equal(rolledNoDeps.plugin?.version, '3.0.0');
  assert.equal(rolledNoDeps.ok, true, rolledNoDeps.error);
  assert.equal((rolledNoDeps as { warning?: string }).warning, undefined);
  void liveDir;
});

test('K4 rollback catch: backup fails AND moving node_modules back from .rollback- fails -> preserved path in error keeps pkg-a', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'rb-catch-preserve';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');

  // Publish V2 with SAME deps so carryMatch=true (moves holdNm into .rollback-.../node_modules before backup).
  await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version: '2.0.0', description: '2', entry: 'index.ts' }),
      'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } }),
      'index.ts': `export const marker = 'v2'; export default { apply() {} };`,
    },
  });
  const ap = await env.creator.applyDraft({ id });
  assert.equal(ap.ok, true, ap.errors?.join('; '));

  // Create a V3 backup so rollback can pick a specific target stamp (latest V2 backup has version 2.0.0).
  const backups = env.creator.listBackups(id);
  const targetStamp = backups[backups.length - 1]!.stamp;

  // Intercept: fs.mkdirSync inside backupsDir throws -> backupLiveDirectory fails BEFORE swap.
  // Then rescue rename from .rollback-.../node_modules -> holdNm/node_modules throws -> stagedNm is the ONLY copy.
  const origRename = fs.renameSync.bind(fs);
  const origMkdir = fs.mkdirSync.bind(fs);
  const backupsDir = path.join(env.root, 'backups');
  t.mock.method(fs, 'mkdirSync', ((dir: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    if (path.resolve(String(dir)).startsWith(path.resolve(backupsDir))) {
      throw new Error('simulated rollback backup mkdir failure');
    }
    return origMkdir(dir, opts as fs.MakeDirectoryOptions);
  }) as typeof fs.mkdirSync);
  t.mock.method(fs, 'renameSync', ((src: fs.PathLike, dest: fs.PathLike) => {
    const srcDir = path.basename(path.dirname(String(src)));
    if (path.basename(String(src)) === 'node_modules' && srcDir.startsWith('.rollback-')) {
      throw new Error('simulated rollback rescue rename failure');
    }
    return origRename(src, dest);
  }) as typeof fs.renameSync);

  let res: Awaited<ReturnType<typeof env.creator.rollback>> | undefined;
  try {
    res = await env.creator.rollback(id, targetStamp);
  } finally {
    t.mock.restoreAll();
  }
  assert.ok(res);
  assert.equal(res!.ok, false);
  assert.match(res!.error ?? '', /previous node_modules preserved at /);
  const preservedNm = res!.error!.match(/previous node_modules preserved at ([^)\s]+)/)?.[1];
  assert.ok(preservedNm, 'rollback error must include preserved node_modules path: ' + res!.error);
  assert.equal(fs.existsSync(path.join(preservedNm!, 'pkg-a/package.json')), true, 'pkg-a must survive inside preserved path');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(preservedNm!, 'pkg-a/package.json'), 'utf8')).version,
    '1.0.0',
  );
  // Clean up the preserved staging directory (left intentionally by production code)
  fs.rmSync(path.dirname(preservedNm!), { recursive: true, force: true });
});

test('rollback to the OLDEST backup among 5 backups still reports install-deps warning when deps differ', async (t) => {
  const env = makeCreatorEnv();
  await env.kernel.start();
  t.after(() => env.kernel.stop());
  const id = 'prune-oldest-warn';
  await publishWithDeps(env, id, '1.0.0', '1.0.0', 'v1');
  // Pre-seed 5 older backups using real fsStamp timestamps so the new live backup sorts newest.
  const backupsDir = path.join(env.root, 'backups');
  const baseTs = Date.now() - 600_000;
  const stamps: string[] = [];
  for (let i = 0; i < 5; i++) {
    const stamp = fsStamp(baseTs + i * 60_000);
    stamps.push(stamp);
    writeFiles(path.join(backupsDir, id, stamp), {
      'plugin.json': JSON.stringify({ id, name: id, version: `1.0.${i + 1}`, description: `${i}`, entry: 'index.ts' }),
      'index.ts': `export default { apply(ctx) { ctx.provide('ver', '1.0.${i + 1}'); } };`,
      ...(i === 0 ? { 'package.json': JSON.stringify({ name: id, private: true, dependencies: { 'lazy-pkg': '1.0.0' } }) } : {}),
    });
  }
  fs.writeFileSync(path.join(env.pluginsDir, id, 'package.json'), JSON.stringify({ name: id, private: true, dependencies: { 'lazy-pkg': '2.0.0' } }));
  writeFiles(path.join(env.pluginsDir, id, 'node_modules/lazy-pkg'), {
    'package.json': JSON.stringify({ name: 'lazy-pkg', version: '2.0.0' }),
  });

  const before = env.creator.listBackups(id);
  assert.equal(before.length, 5);
  const oldestStamp = stamps[0]!;
  assert.equal(before[before.length - 1]!.stamp, oldestStamp);

  const res = await env.creator.rollback(id, oldestStamp);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.restoredFrom, oldestStamp);
  assert.equal(res.plugin?.version, '1.0.1');
  assert.match(res.warning ?? '', /install-deps/i);
  // Confirm the chosen oldest backup really was pruned by the 5-backup cap during rollback (so post-swap check would miss it).
  assert.equal(fs.existsSync(path.join(backupsDir, id, oldestStamp)), false, 'oldest backup pruned by cap of 5');
});
