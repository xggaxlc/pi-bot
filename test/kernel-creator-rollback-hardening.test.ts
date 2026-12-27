import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KernelPluginRegistryRow } from '../src/db/kernel-plugins.js';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} did not finish within ${ms}ms (possible lock self-deadlock)`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

type RunNpm = (input: { cwd: string; args: string[]; timeoutMs: number }) => Promise<{ code: number; output: string }>;

function makeEnv(options: { runNpm?: RunNpm } = {}) {
  const root = makeTempDir('pi-bot-kph-creator-');
  const pluginsDir = path.join(root, 'plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(pluginsDir, { recursive: true });
  let tick = Date.UTC(2026, 11, 20, 9, 0, 0);
  const now = () => {
    tick += 1000;
    return tick;
  };
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    now,
    ...(options.runNpm ? { runNpm: options.runNpm } : {}),
  });
  return { root, pluginsDir, draftsDir, backupsDir, trashDir, kernel, creator };
}

type CreatorEnv = ReturnType<typeof makeEnv>;

async function saveVersion(
  env: CreatorEnv,
  id: string,
  version: string,
  extraFiles: Record<string, string> = {},
): Promise<void> {
  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: id, version, description: `v${version}`, entry: 'index.ts' }),
      'index.ts': 'export default { apply() {} };',
      ...extraFiles,
    },
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));
}

function dotEntries(pluginsDir: string): string[] {
  return fs.readdirSync(pluginsDir).filter((name) => name.startsWith('.')).sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Kernel creator rollback hardening (applyDraft / rollback / locks / .nm-hold-*)', () => {
  it('applyDraft overwrite: reloadPluginUnlocked throws after mounting the draft → restores live dir, registry, bot_config and host memory', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-apply-overwrite';

    await saveVersion(env, id, '1.0.0', { 'marker.txt': 'v1-code' });
    const first = await withTimeout(
      env.creator.applyDraft({
        id,
        enable: true,
        scope: { scope: 'selected', bots: ['bot-a'] },
        config: { tier: 'basic', keep: 1 },
      }),
      12000,
      'applyDraft v1',
    );
    assert.equal(first.ok, true, (first.errors ?? []).join('; '));

    // Per-bot config is unrelated user data that rollback must never touch.
    env.kernel.db.setBotConfig(id, 'bot-a', { theme: 'dark' });
    const registryBefore = structuredClone(env.kernel.db.getRegistry(id)) as KernelPluginRegistryRow;
    assert.ok(registryBefore, 'registry snapshot must exist after first apply');
    assert.equal(registryBefore.config.tier, 'basic');

    await saveVersion(env, id, '2.0.0', { 'marker.txt': 'v2-code' });

    // Simulate a reload that actually mounted v2 (mutating host memory) and then threw.
    const origReload = env.kernel.reloadPluginUnlocked.bind(env.kernel);
    let thrown = false;
    env.kernel.reloadPluginUnlocked = async (pluginId: string) => {
      const view = await origReload(pluginId);
      if (pluginId === id && !thrown) {
        thrown = true;
        throw new Error('simulated reload failure after swap');
      }
      return view;
    };
    let caught: Error | undefined;
    try {
      await env.creator.applyDraft({ id, enable: false, scope: { scope: 'global' }, config: { tier: 'pro' } });
    } catch (error) {
      caught = error as Error;
    } finally {
      env.kernel.reloadPluginUnlocked = origReload;
    }
    assert.ok(caught, 'applyDraft must reject with the original error');
    assert.match(caught!.message, /simulated reload failure after swap/);
    assert.equal(thrown, true);

    // (a) live directory restored to v1 code
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(env.pluginsDir, id, 'marker.txt'), 'utf8'), 'v1-code');

    // (b) registry row restored exactly to the pre-apply snapshot (enabled/scope/config/timestamps)
    assert.deepEqual(env.kernel.db.getRegistry(id), registryBefore);

    // (c) bot_config untouched
    assert.deepEqual(env.kernel.db.getBotConfig(id, 'bot-a'), { theme: 'dark' });

    // (d) host in-memory view matches the restored version/config/scope/enabled
    const live = env.kernel.getPlugin(id);
    assert.ok(live, 'plugin must still be loaded after rollback');
    assert.equal(live!.version, '1.0.0');
    assert.equal(live!.status, 'active');
    assert.equal(live!.enabled, true);
    assert.deepEqual(live!.scope, registryBefore.scope);
    assert.deepEqual(live!.config, registryBefore.config);

    // draft kept and no temp directories left behind
    assert.equal(fs.existsSync(path.join(env.draftsDir, id, 'plugin.json')), true, 'draft must be kept');
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });

  it('applyDraft first install: reloadPluginUnlocked throws → registry row deleted, bot_config kept, live + memory cleaned', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-apply-first-install';

    // bot-level config written before the plugin was ever installed must survive the rollback.
    env.kernel.db.setBotConfig(id, 'bot-a', { theme: 'dark' });
    await saveVersion(env, id, '1.0.0', { 'marker.txt': 'v1-code' });

    const origReload = env.kernel.reloadPluginUnlocked.bind(env.kernel);
    let thrown = false;
    env.kernel.reloadPluginUnlocked = async (pluginId: string) => {
      const view = await origReload(pluginId);
      if (pluginId === id && !thrown) {
        thrown = true;
        throw new Error('simulated first-install reload failure');
      }
      return view;
    };
    let caught: Error | undefined;
    try {
      const res = await env.creator.applyDraft({ id, config: { tier: 'pro' } });
      assert.fail(`applyDraft should reject, resolved with ok=${String(res.ok)}`);
    } catch (error) {
      caught = error as Error;
    } finally {
      env.kernel.reloadPluginUnlocked = origReload;
    }
    assert.match(caught!.message, /simulated first-install reload failure/);
    assert.equal(thrown, true);

    assert.equal(env.kernel.db.getRegistry(id), undefined, 'first-install rollback must drop the registry row');
    assert.deepEqual(env.kernel.db.getBotConfig(id, 'bot-a'), { theme: 'dark' }, 'bot_config must survive first-install rollback');
    const rawRow = env.kernel.db.db
      .prepare('SELECT plugin_id, bot_id FROM kernel_plugin_bot_config WHERE plugin_id = ?')
      .get(id);
    assert.ok(rawRow, 'kernel_plugin_bot_config row must still exist in SQLite');
    assert.equal(fs.existsSync(path.join(env.pluginsDir, id)), false, 'live dir must be removed');
    assert.equal(env.kernel.getPlugin(id), undefined, 'stale host memory record must be dropped');
    assert.equal(env.kernel.getPluginLocation(id), undefined);
    assert.equal(fs.existsSync(path.join(env.draftsDir, id, 'plugin.json')), true, 'draft must be kept');
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });

  it('rollback to a corrupt backup restores the previous live version and keeps the backup intact', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-bad-backup';

    for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
      await saveVersion(env, id, version, { 'marker.txt': `v${version}` });
      const applied = await withTimeout(env.creator.applyDraft({ id }), 12000, `applyDraft ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    }
    const backupsBefore = env.creator.listBackups(id);
    assert.deepEqual(backupsBefore.map((b) => b.version), ['2.0.0', '1.0.0']);
    const target = backupsBefore[0]!;
    const targetDir = path.join(env.backupsDir, id, target.stamp);
    const corruptEntry = "throw new Error('corrupted backup import failure');\nexport default { apply() {} };\n";
    fs.writeFileSync(path.join(targetDir, 'index.ts'), corruptEntry, 'utf8');

    const rolled = await withTimeout(env.creator.rollback(id, target.stamp), 15000, 'rollback corrupt backup');
    assert.equal(rolled.ok, false);
    assert.equal(rolled.restoredFrom, undefined, 'failed rollback must not claim restoredFrom');
    assert.match(rolled.error ?? '', /failed to load after rollback/);
    assert.match(rolled.error ?? '', /Previous live version was restored and reloaded/);
    assert.match(rolled.error ?? '', /corrupted backup import failure/);

    // old live (v3) is back on disk and usable again
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '3.0.0');
    assert.equal(fs.readFileSync(path.join(env.pluginsDir, id, 'marker.txt'), 'utf8'), 'v3.0.0');
    const live = env.kernel.getPlugin(id);
    assert.equal(live?.version, '3.0.0');
    assert.equal(live?.status, 'active');
    const reloaded = await withTimeout(env.kernel.reloadPlugin(id), 12000, 'reloadPlugin after corrupt rollback');
    assert.equal(reloaded?.version, '3.0.0');
    assert.equal(reloaded?.status, 'active');

    // target corrupt backup dir is untouched and all previous backups are still present
    assert.equal(fs.existsSync(targetDir), true, 'target backup directory must not be deleted');
    assert.equal(fs.readFileSync(path.join(targetDir, 'index.ts'), 'utf8'), corruptEntry);
    const stampsBefore = backupsBefore.map((b) => b.stamp);
    const backupsAfter = env.creator.listBackups(id);
    const stampsAfter = backupsAfter.map((b) => b.stamp);
    for (const stamp of stampsBefore) {
      assert.ok(stampsAfter.includes(stamp), `backup ${stamp} must remain after failed rollback`);
    }
    assert.equal(stampsAfter.length, stampsBefore.length + 1, 'only the routine pre-rollback live backup is added');
    assert.equal(backupsAfter[0]?.version, '3.0.0', 'pre-rollback live version is the newest backup');
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });

  it('rollback to a corrupt backup with matching declared deps keeps live node_modules while restoring old live code', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-bad-backup-deps';
    const pkgJson = JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } });
    for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
      await saveVersion(env, id, version, { 'marker.txt': `v${version}`, 'package.json': pkgJson });
      const applied = await withTimeout(env.creator.applyDraft({ id }), 12000, `applyDraft ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
      writeFiles(path.join(env.pluginsDir, id, 'node_modules/pkg-a'), {
        'package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
        'index.js': "module.exports = { v: '1.0.0' };",
      });
    }
    const target = env.creator.listBackups(id)[0]!;
    const targetDir = path.join(env.backupsDir, id, target.stamp);
    const corruptEntry = "throw new Error('corrupt deps backup import failure');\nexport default { apply() {} };\n";
    fs.writeFileSync(path.join(targetDir, 'index.ts'), corruptEntry, 'utf8');

    const rolled = await withTimeout(env.creator.rollback(id, target.stamp), 15000, 'rollback corrupt deps backup');
    assert.equal(rolled.ok, false);
    assert.match(rolled.error ?? '', /Previous live version was restored and reloaded/);
    assert.match(rolled.error ?? '', /corrupt deps backup import failure/);

    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '3.0.0');
    assert.equal(env.kernel.getPlugin(id)?.version, '3.0.0');
    assert.equal(env.kernel.getPlugin(id)?.status, 'active');
    assert.equal(
      fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/index.js'), 'utf8'),
      "module.exports = { v: '1.0.0' };",
      'live node_modules must be preserved when restoring previous live code',
    );
    assert.equal(fs.existsSync(targetDir), true);
    assert.equal(fs.readFileSync(path.join(targetDir, 'index.ts'), 'utf8'), corruptEntry);
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });

  it('rollback to a corrupt backup with no declared deps preserves healthy live node_modules', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-bad-backup-nodecl-deps';

    await saveVersion(env, id, '1.0.0', { 'marker.txt': 'v1' });
    const applied1 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v1');
    assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));

    const pkgJson = JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } });
    await saveVersion(env, id, '2.0.0', { 'marker.txt': 'v2', 'package.json': pkgJson });
    const applied2 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v2');
    assert.equal(applied2.ok, true, (applied2.errors ?? []).join('; '));
    writeFiles(path.join(env.pluginsDir, id, 'node_modules/pkg-a'), {
      'package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
      'index.js': "module.exports = { v: 'healthy' };",
    });
    assert.equal(env.kernel.getPlugin(id)?.status, 'active');

    const target = env.creator.listBackups(id).find((b) => b.version === '1.0.0');
    assert.ok(target, 'v1 backup without declared deps must exist');
    const targetDir = path.join(env.backupsDir, id, target.stamp);
    assert.equal(fs.existsSync(path.join(targetDir, 'package.json')), false);
    fs.writeFileSync(
      path.join(targetDir, 'index.ts'),
      "throw new Error('corrupt v1 backup import failure');\nexport default { apply() {} };\n",
      'utf8',
    );

    const rolled = await withTimeout(env.creator.rollback(id, target.stamp), 15000, 'rollback corrupt backup (no declared deps)');
    assert.equal(rolled.ok, false, 'rollback to a failing backup must fail');
    assert.match(rolled.error ?? '', /failed to load after rollback/);
    assert.match(rolled.error ?? '', /corrupt v1 backup import failure/);
    assert.match(rolled.error ?? '', /Previous live version was restored and reloaded/);

    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');
    assert.equal(fs.readFileSync(path.join(env.pluginsDir, id, 'marker.txt'), 'utf8'), 'v2');
    assert.equal(
      fs.readFileSync(path.join(env.pluginsDir, id, 'node_modules/pkg-a/index.js'), 'utf8'),
      "module.exports = { v: 'healthy' };",
      'healthy live node_modules must not be deleted by a failed rollback to a no-deps backup',
    );
    assert.equal(env.kernel.getPlugin(id)?.status, 'active');

    const reloaded = await withTimeout(env.kernel.reloadPlugin(id), 12000, 'reloadPlugin after failed rollback');
    assert.equal(reloaded?.version, '2.0.0');
    assert.equal(reloaded?.status, 'active');

    assert.equal(fs.existsSync(targetDir), true, 'target backup directory must not be deleted');
    assert.ok(env.creator.listBackups(id).some((b) => b.stamp === target.stamp), 'target backup must remain listed');
    assert.deepEqual(dotEntries(env.pluginsDir), [], 'no .nm-hold-* / staging residue after failed rollback');
  });

  it('rollback to a corrupt backup with no previous live dir removes the failed copy and leaves no ghost error record', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-no-live-ghost';

    await saveVersion(env, id, '1.0.0', { 'marker.txt': 'v1' });
    const applied1 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v1');
    assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));
    await saveVersion(env, id, '2.0.0', { 'marker.txt': 'v2' });
    const applied2 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v2');
    assert.equal(applied2.ok, true, (applied2.errors ?? []).join('; '));

    const target = env.creator.listBackups(id).find((b) => b.version === '1.0.0');
    assert.ok(target, 'v1 backup must exist');
    const targetDir = path.join(env.backupsDir, id, target.stamp);
    assert.equal(fs.existsSync(path.join(targetDir, 'package.json')), false);
    fs.writeFileSync(
      path.join(targetDir, 'index.ts'),
      "throw new Error('corrupt backup without live dir');\nexport default { apply() {} };\n",
      'utf8',
    );

    // Remove the live directory before rollback so only backups remain.
    fs.rmSync(path.join(env.pluginsDir, id), { recursive: true, force: true });

    const rolled = await withTimeout(env.creator.rollback(id, target.stamp), 15000, 'rollback without previous live dir');
    assert.equal(rolled.ok, false);
    assert.match(rolled.error ?? '', /failed to load after rollback/);
    assert.match(rolled.error ?? '', /corrupt backup without live dir/);
    assert.match(rolled.error ?? '', /No previous live version/);

    assert.equal(fs.existsSync(path.join(env.pluginsDir, id)), false, 'failed backup copy must be removed from live');
    assert.equal(env.kernel.getPlugin(id), undefined, 'no ghost in-memory error record');
    assert.equal(env.kernel.listPlugins().some((p) => p.id === id), false, 'listPlugins must not expose a ghost record');
    assert.equal(env.kernel.getPluginLocation(id), undefined);
    assert.ok(env.kernel.db.getRegistry(id), 'registry row must be left untouched in DB');
    assert.equal(fs.existsSync(targetDir), true, 'target backup directory must remain');
    assert.deepEqual(dotEntries(env.pluginsDir), [], 'no .nm-hold-* / staging residue');
  });

  it('rollback to a corrupt backup reports honestly when the previous live version is also broken', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-both-broken';
    for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
      await saveVersion(env, id, version, { 'marker.txt': `v${version}` });
      const applied = await withTimeout(env.creator.applyDraft({ id }), 12000, `applyDraft ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    }
    const target = env.creator.listBackups(id)[0]!;
    const targetDir = path.join(env.backupsDir, id, target.stamp);
    fs.writeFileSync(
      path.join(targetDir, 'index.ts'),
      "throw new Error('corrupted backup import failure');\nexport default { apply() {} };\n",
      'utf8',
    );
    // Corrupt the live v3 code in place too, so restoring the previous live also fails to load.
    fs.writeFileSync(
      path.join(env.pluginsDir, id, 'index.ts'),
      "throw new Error('previous live is broken too');\nexport default { apply() {} };\n",
      'utf8',
    );

    const rolled = await withTimeout(env.creator.rollback(id, target.stamp), 15000, 'rollback corrupt backup (both broken)');
    assert.equal(rolled.ok, false);
    assert.match(rolled.error ?? '', /corrupted backup import failure/);
    assert.match(rolled.error ?? '', /also fails to load/);
    assert.match(rolled.error ?? '', /previous live is broken too/);
    // Previous live directory (v3) was still restored on disk even though it errors as well.
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '3.0.0');
    assert.equal(rolled.plugin?.status, 'error');
    assert.equal(fs.existsSync(targetDir), true);
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });

  it('applyDraft keeps a non-throwing status:error reload in live and returns ok:false (pinned recovery path)', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-apply-error-status';
    await saveVersion(env, id, '1.0.0');
    const applied1 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v1');
    assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));
    const registryBefore = structuredClone(env.kernel.db.getRegistry(id));

    await saveVersion(env, id, '2.0.0', {
      'index.ts': "throw new Error('broken v2 at import');\nexport default { apply() {} };\n",
    });
    const applied2 = await withTimeout(env.creator.applyDraft({ id, config: { tier: 'pro' } }), 12000, 'applyDraft broken v2');
    assert.equal(applied2.ok, false);
    assert.equal(applied2.plugin?.status, 'error');
    assert.match((applied2.errors ?? []).join(' '), /broken v2 at import/);
    // Non-exception error path keeps the draft in live and keeps the applied registry state
    // so install-deps / draft fixes can recover it in place.
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');
    assert.notDeepEqual(env.kernel.db.getRegistry(id), registryBefore);
    assert.equal(env.kernel.db.getRegistry(id)?.config.tier, 'pro');
    assert.equal(fs.existsSync(path.join(env.draftsDir, id, 'plugin.json')), true);
  });

  it('.nm-hold-* directory holding the only remaining node_modules is never deleted by creator operations', async (t) => {
    const env = makeEnv({ runNpm: async () => ({ code: 1, output: 'npm install failed (simulated)' }) });
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-nm-hold-guard';
    const leftoverHold = path.join(env.pluginsDir, `.nm-hold-${id}-saved`);
    writeFiles(leftoverHold, {
      'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
      'node_modules/pkg-a/index.js': "module.exports = { v: 'only-copy' };",
    });

    await saveVersion(env, id, '1.0.0', { 'marker.txt': 'v1' });
    const applied1 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v1');
    assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));
    assert.equal(fs.existsSync(path.join(env.pluginsDir, id, 'node_modules')), false);

    await saveVersion(env, id, '2.0.0', { 'marker.txt': 'v2' });
    const applied2 = await withTimeout(env.creator.applyDraft({ id }), 12000, 'applyDraft v2');
    assert.equal(applied2.ok, true, (applied2.errors ?? []).join('; '));

    const installed = await withTimeout(env.creator.installDeps(id), 12000, 'installDeps (npm failure)');
    assert.equal(installed.ok, false);

    // Trigger the corrupt-backup rollback recovery path (uses its own .nm-hold-* dir transiently).
    const target = env.creator.listBackups(id)[0]!;
    fs.writeFileSync(
      path.join(env.backupsDir, id, target.stamp, 'index.ts'),
      "throw new Error('corrupt v1 backup');\nexport default { apply() {} };\n",
      'utf8',
    );
    const rolledBad = await withTimeout(env.creator.rollback(id, target.stamp), 12000, 'rollback corrupt backup');
    assert.equal(rolledBad.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');

    const rolled = await withTimeout(env.creator.rollback(id, env.creator.listBackups(id)[0]!.stamp), 12000, 'rollback ok');
    assert.equal(rolled.ok, true, rolled.error);

    await withTimeout(env.kernel.reload(), 12000, 'kernel.reload()');

    assert.equal(
      fs.existsSync(path.join(leftoverHold, 'node_modules/pkg-a/index.js')),
      true,
      '.nm-hold-* holding the only remaining node_modules must never be deleted',
    );
    assert.equal(
      fs.readFileSync(path.join(leftoverHold, 'node_modules/pkg-a/index.js'), 'utf8'),
      "module.exports = { v: 'only-copy' };",
    );
    assert.deepEqual(dotEntries(env.pluginsDir), [`.nm-hold-${id}-saved`]);
  });

  it('creator write operations complete quickly while holding the shared per-plugin lock (no self-deadlock with host *Unlocked calls)', async (t) => {
    let npmCalls = 0;
    const env = makeEnv({
      runNpm: async ({ cwd }) => {
        npmCalls += 1;
        writeFiles(path.join(cwd, 'node_modules/pkg-a'), {
          'package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0' }),
          'index.js': "module.exports = { v: 'new' };",
        });
        fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
        return { code: 0, output: 'ok' };
      },
    });
    await env.kernel.start();
    t.after(async () => {
      await withTimeout(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
    });
    const id = 'kh-lock-nodeadlock';
    const pkgJson = JSON.stringify({ name: id, private: true, dependencies: { 'pkg-a': '1.0.0' } });

    await saveVersion(env, id, '1.0.0', { 'package.json': pkgJson });
    const first = await withTimeout(env.creator.applyDraft({ id }), 8000, 'applyDraft v1');
    assert.equal(first.ok, true, (first.errors ?? []).join('; '));

    const deps = await withTimeout(env.creator.installDeps(id), 8000, 'installDeps');
    assert.equal(deps.ok, true, deps.error);
    assert.equal(npmCalls, 1);

    await saveVersion(env, id, '2.0.0', { 'package.json': pkgJson });
    const second = await withTimeout(env.creator.applyDraft({ id }), 8000, 'applyDraft v2');
    assert.equal(second.ok, true, (second.errors ?? []).join('; '));

    const disabled = await withTimeout(env.creator.manage({ id, enabled: false }), 8000, 'manage disable');
    assert.equal(disabled.ok, true, disabled.error);
    assert.equal(disabled.plugin?.status, 'disabled');

    const enabled = await withTimeout(env.creator.manage({ id, enabled: true }), 8000, 'manage enable');
    assert.equal(enabled.ok, true, enabled.error);
    assert.equal(enabled.plugin?.status, 'active');

    const rolled = await withTimeout(env.creator.rollback(id), 8000, 'rollback');
    assert.equal(rolled.ok, true, rolled.error);
    assert.equal(rolled.plugin?.version, '1.0.0');

    const uninstalled = await withTimeout(env.creator.manage({ id, uninstall: true }), 8000, 'manage uninstall');
    assert.equal(uninstalled.ok, true, uninstalled.error);
    assert.equal(env.kernel.getPlugin(id), undefined);
    assert.equal(fs.existsSync(path.join(env.pluginsDir, id)), false);
  });

  it('#1148: rollback load failure with full 5 backups keeps all original backups (including oldest target) and lets the target be retried', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());
    const id = 'kh-rollback-full-oldest-fail';

    for (const version of ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0', '6.0.0']) {
      await saveVersion(env, id, version, { 'marker.txt': `v${version}` });
      const applied = await withTimeout(env.creator.applyDraft({ id }), 12000, `applyDraft ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    }

    const backupsBefore = env.creator.listBackups(id);
    assert.equal(backupsBefore.length, 5);
    assert.deepEqual(backupsBefore.map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    const stampsBefore = backupsBefore.map((b) => b.stamp);
    const oldest = backupsBefore.at(-1)!;
    const oldestDir = path.join(env.backupsDir, id, oldest.stamp);
    const origEntry = fs.readFileSync(path.join(oldestDir, 'index.ts'), 'utf8');
    const corruptEntry = "throw new Error('full-cap oldest backup boom');\nexport default { apply() {} };\n";
    fs.writeFileSync(path.join(oldestDir, 'index.ts'), corruptEntry, 'utf8');

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const rolled = await withTimeout(env.creator.rollback(id, oldest.stamp), 15000, `rollback oldest fail #${attempt}`);
      assert.equal(rolled.ok, false);
      assert.match(rolled.error ?? '', /full-cap oldest backup boom/);
      assert.match(rolled.error ?? '', /Previous live version was restored and reloaded/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '6.0.0');
      assert.equal(fs.readFileSync(path.join(env.pluginsDir, id, 'marker.txt'), 'utf8'), 'v6.0.0');
      assert.equal(env.kernel.getPlugin(id)?.version, '6.0.0');
      assert.equal(env.kernel.getPlugin(id)?.status, 'active');
      assert.equal(fs.existsSync(oldestDir), true);
      assert.equal(fs.readFileSync(path.join(oldestDir, 'index.ts'), 'utf8'), corruptEntry);
      assert.deepEqual(env.creator.listBackups(id).map((b) => b.stamp), stampsBefore);
      assert.deepEqual(env.creator.listBackups(id).map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
      assert.deepEqual(dotEntries(env.pluginsDir), []);
    }

    // Repairing the oldest backup and retrying with the exact same stamp succeeds and then rotates normally.
    fs.writeFileSync(path.join(oldestDir, 'index.ts'), origEntry, 'utf8');
    const retried = await withTimeout(env.creator.rollback(id, oldest.stamp), 15000, 'rollback oldest retry success');
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.restoredFrom, oldest.stamp);
    assert.equal(env.kernel.getPlugin(id)?.version, '1.0.0');
    assert.equal(env.kernel.getPlugin(id)?.status, 'active');
    const afterSuccess = env.creator.listBackups(id);
    assert.equal(afterSuccess.length, 5);
    assert.deepEqual(afterSuccess.map((b) => b.version), ['6.0.0', '5.0.0', '4.0.0', '3.0.0', '2.0.0']);
  });

  it('#1148: repeated failed rollbacks to a corrupt backup never evict other backups (full 5-cap and 4-backup cases)', async (t) => {
    const env = makeEnv();
    await env.kernel.start();
    t.after(() => env.kernel.stop());

    // Full 5 backups [V5..V1], live V6: 5 consecutive failures against V5 leave [V5..V1] untouched.
    const fullId = 'kh-rollback-repeat-fail-full';
    for (const version of ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0', '6.0.0']) {
      await saveVersion(env, fullId, version);
      const applied = await withTimeout(env.creator.applyDraft({ id: fullId }), 12000, `applyDraft ${fullId} ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    }
    const fullBefore = env.creator.listBackups(fullId);
    const fullStampsBefore = fullBefore.map((b) => b.stamp);
    const v5Backup = fullBefore[0]!;
    fs.writeFileSync(
      path.join(env.backupsDir, fullId, v5Backup.stamp, 'index.ts'),
      "throw new Error('corrupt v5 repeat fail');\nexport default { apply() {} };\n",
      'utf8',
    );
    for (let i = 1; i <= 5; i += 1) {
      const rolled = await withTimeout(env.creator.rollback(fullId, v5Backup.stamp), 15000, `repeat fail full #${i}`);
      assert.equal(rolled.ok, false);
      assert.match(rolled.error ?? '', /corrupt v5 repeat fail/);
      assert.equal(env.kernel.getPlugin(fullId)?.version, '6.0.0');
      assert.equal(env.kernel.getPlugin(fullId)?.status, 'active');
      assert.deepEqual(env.creator.listBackups(fullId).map((b) => b.stamp), fullStampsBefore);
      assert.deepEqual(env.creator.listBackups(fullId).map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    }

    // 4 backups [V4..V1], live V5: 1st failure keeps routine V5 backup (5 total), later failures keep all 5 intact.
    const fourId = 'kh-rollback-repeat-fail-four';
    for (const version of ['1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0']) {
      await saveVersion(env, fourId, version);
      const applied = await withTimeout(env.creator.applyDraft({ id: fourId }), 12000, `applyDraft ${fourId} ${version}`);
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    }
    const fourBefore = env.creator.listBackups(fourId);
    assert.equal(fourBefore.length, 4);
    const v4Backup = fourBefore[0]!;
    fs.writeFileSync(
      path.join(env.backupsDir, fourId, v4Backup.stamp, 'index.ts'),
      "throw new Error('corrupt v4 repeat fail');\nexport default { apply() {} };\n",
      'utf8',
    );
    const first = await withTimeout(env.creator.rollback(fourId, v4Backup.stamp), 15000, 'repeat fail four #1');
    assert.equal(first.ok, false);
    const afterFirst = env.creator.listBackups(fourId);
    assert.equal(afterFirst.length, 5);
    assert.deepEqual(afterFirst.map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    const stampsAfterFirst = afterFirst.map((b) => b.stamp);

    for (let i = 2; i <= 4; i += 1) {
      const rolled = await withTimeout(env.creator.rollback(fourId, v4Backup.stamp), 15000, `repeat fail four #${i}`);
      assert.equal(rolled.ok, false);
      assert.equal(env.kernel.getPlugin(fourId)?.version, '5.0.0');
      assert.equal(env.kernel.getPlugin(fourId)?.status, 'active');
      assert.deepEqual(env.creator.listBackups(fourId).map((b) => b.stamp), stampsAfterFirst);
      assert.deepEqual(env.creator.listBackups(fourId).map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    }
    assert.deepEqual(dotEntries(env.pluginsDir), []);
  });
});
