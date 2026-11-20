import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import type { BotConfig } from '../src/domain/types.js';
import { registerExtensions } from '../src/routes/extensions.js';
import { EventBus } from '../src/runtime/events.js';
import {
  ExtensionAuthoringService,
  validateGitCloneUrl,
  validateGitRef,
  validateGitSubpath,
  type GitCloneRunner,
} from '../src/runtime/extension-authoring.js';
import { ExtensionHostService } from '../src/runtime/extension-host.js';
import { h, importWeb, renderUi } from './helpers/web.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('validateGitCloneUrl strictly allows only clean https/http repository URLs', () => {
  // Valid URLs
  for (const url of [
    'https://github.com/acme/my-extension.git',
    'https://github.com/acme/my-extension',
    'http://git.local.test:8080/team/ext.git',
  ]) {
    const res = validateGitCloneUrl(url);
    assert.equal(res.ok, true, `expected valid URL: ${url}`);
  }

  // Rejected URLs (protocols, SSH, credentials, option injection, missing repo path, whitespace)
  for (const bad of [
    '',
    '   ',
    'file:///etc/passwd',
    'ssh://git@github.com/acme/repo.git',
    'git@github.com:acme/repo.git',
    'ext::sh -c id',
    '-u=evil',
    '--upload-pack=evil',
    'https://user:pass@github.com/acme/repo.git',
    'https://token@github.com/acme/repo.git',
    'https://github.com/',
    'https://github.com/acme/repo with spaces',
    `https://github.com/acme/${'a'.repeat(520)}`,
    'http://localhost/acme/repo.git',
    'http://127.0.0.1/acme/repo.git',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/acme/repo.git',
    'http://10.0.0.5/acme/repo.git',
    'https://192.168.1.10/acme/repo.git',
  ]) {
    const res = validateGitCloneUrl(bad);
    assert.equal(res.ok, false, `expected invalid URL to be rejected: ${bad}`);
  }
});

test('validateGitRef and validateGitSubpath block traversal, option injection, and .git access', () => {
  assert.equal(validateGitRef('main').ok, true);
  assert.equal(validateGitRef('v1.2.3').ok, true);
  assert.equal(validateGitRef('release/2026.11').ok, true);
  for (const badRef of ['', '-c', '--all', 'main..other', 'HEAD@{1}', 'a\\b', 'bad ref']) {
    assert.equal(validateGitRef(badRef).ok, false, `expected invalid ref: ${badRef}`);
  }

  const normalized = validateGitSubpath('/extensions/my-ext/');
  assert.deepEqual(normalized, { ok: true, subpath: 'extensions/my-ext' });
  for (const badSub of ['', '/', '..', 'a/../b', '.git', '.git/hooks', 'a\\b', 'a/./b']) {
    assert.equal(validateGitSubpath(badSub).ok, false, `expected invalid subpath: ${badSub}`);
  }
});

test('POST /api/extensions/import-git installs root & subpath extensions, records git source, backs up updates, and rejects unsafe cases', async (t) => {
  const tmp = makeTmpDir('pi-bot-import-git-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const extensionsDir = path.join(tmp, 'extensions');
  const draftsDir = path.join(tmp, 'drafts');
  const backupsDir = path.join(tmp, 'backups');
  const trashDir = path.join(tmp, 'trash');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideDir, 'manifest.json'),
    JSON.stringify({ id: 'escaped-ext', name: 'Escaped', version: '1.0.0', description: 'bad', runtime: 'none' }),
  );

  const cloneCalls: Array<{
    url: string;
    ref?: string;
    resolvePins?: ReadonlyArray<{ hostname: string; port: number; address: string }>;
  }> = [];
  let versionCounter = 1;

  const mockRunner: GitCloneRunner = async ({ url, ref, destDir, resolvePins }) => {
    cloneCalls.push({ url, ref, ...(resolvePins ? { resolvePins } : {}) });
    if (url.includes('fail-repo')) {
      return { ok: false, error: 'repository not found' };
    }
    fs.mkdirSync(destDir, { recursive: true });
    // Create a fake .git directory to verify it is excluded during installation
    fs.mkdirSync(path.join(destDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(destDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    if (url.includes('mono-repo')) {
      const subDir = path.join(destDir, 'packages', 'sub-ext');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(
        path.join(subDir, 'manifest.json'),
        JSON.stringify({
          id: 'git-sub-ext',
          name: 'Git Subpath Ext',
          version: `1.0.${versionCounter++}`,
          description: 'Imported from monorepo subpath',
          runtime: 'none',
          ui: {
            messageFooter: {
              items: [{ label: '模型', template: '{{ telemetry.model }}', when: 'telemetry.model' }],
            },
          },
        }),
      );
      fs.symlinkSync(outsideDir, path.join(destDir, 'symlink-escape'));
      return { ok: true };
    }

    fs.writeFileSync(
      path.join(destDir, 'manifest.json'),
      JSON.stringify({
        id: 'git-root-ext',
        name: 'Git Root Ext',
        version: `1.0.${versionCounter++}`,
        description: 'Imported from git root',
        runtime: 'none',
        ui: {
          messageFooter: {
            items: [{ label: '延迟', template: '{{ ms(telemetry.ttftMs) }}', when: 'telemetry.ttftMs > 0' }],
          },
        },
      }),
    );
    return { ok: true };
  };

  let clockNow = Date.parse('2026-11-19T00:00:00.000Z');
  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir,
    dbFile: path.join(tmp, 'extensions.db'),
    events,
    idleCheckIntervalMs: 60_000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir,
    draftsDir,
    backupsDir,
    trashDir,
    gitCloneRunner: mockRunner,
    dnsLookup: async () => [{ address: '93.184.216.34' }],
    now: () => {
      clockNow += 1_000;
      return clockNow;
    },
  });

  await host.start({
    registry: createRegistry(),
    harness: () => undefined,
    botIdOf: () => 'bot-a',
    whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as BotConfig }),
  });
  t.after(async () => {
    await host.stop();
  });

  const app = new Hono();
  registerExtensions(app, { extensionHost: host, extensionAuthoring: authoring });

  // 1. Root repo import
  const rootRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/acme/root-ext.git' }),
  });
  assert.equal(rootRes.status, 200);
  const rootBody = (await rootRes.json()) as {
    ok: boolean;
    id: string;
    backupId?: string;
    extension?: { id: string; enabled: boolean; version: string };
  };
  assert.equal(rootBody.ok, true);
  assert.equal(rootBody.id, 'git-root-ext');
  assert.equal(rootBody.backupId, undefined);
  // #446 m11：导入默认不启用，由用户在设置页打开；`manifest.daemon` 不该因为一次导入就被拉起来。
  assert.equal(rootBody.extension?.enabled, false);
  assert.equal(host.db.getRegistry('git-root-ext')?.enabled, false);
  assert.equal(fs.existsSync(path.join(extensionsDir, 'git-root-ext', '.git')), false, '.git must not be copied');
  assert.deepEqual(host.db.getRegistry('git-root-ext')?.source, {
    kind: 'git',
    ref: 'https://github.com/acme/root-ext.git',
  });

  // 2. Re-import creates backup & updates version
  const reimportRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/acme/root-ext.git' }),
  });
  assert.equal(reimportRes.status, 200);
  const reimportBody = (await reimportRes.json()) as { ok: boolean; backupId?: string; extension?: { version: string } };
  assert.equal(reimportBody.ok, true);
  assert.ok(reimportBody.backupId, 're-import should create a backup');
  assert.equal(reimportBody.extension?.version, '1.0.2');

  // 3. Monorepo subpath + ref + enable: false
  const subRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://github.com/acme/mono-repo.git',
      ref: 'v1.0.0',
      subpath: 'packages/sub-ext',
      enable: false,
    }),
  });
  assert.equal(subRes.status, 200);
  const subBody = (await subRes.json()) as {
    ok: boolean;
    id: string;
    extension?: { id: string; enabled: boolean };
  };
  assert.equal(subBody.ok, true);
  assert.equal(subBody.id, 'git-sub-ext');
  assert.equal(subBody.extension?.enabled, false);
  assert.equal(cloneCalls.at(-1)?.ref, 'v1.0.0');
  assert.deepEqual(host.db.getRegistry('git-sub-ext')?.source, {
    kind: 'git',
    ref: 'https://github.com/acme/mono-repo.git#v1.0.0:packages/sub-ext',
  });

  // 4. Symlink escape subpath is rejected
  const symRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://github.com/acme/mono-repo.git',
      subpath: 'symlink-escape',
    }),
  });
  assert.equal(symRes.status, 400);
  const symBody = (await symRes.json()) as { ok: boolean; error: string };
  assert.equal(symBody.ok, false);
  assert.match(symBody.error, /越界/);

  // 5. Missing subpath returns 400
  const missingSubRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://github.com/acme/mono-repo.git',
      subpath: 'packages/does-not-exist',
    }),
  });
  assert.equal(missingSubRes.status, 400);
  const missingSubBody = (await missingSubRes.json()) as { error: string };
  assert.match(missingSubBody.error, /未找到子目录/);

  // 6. Clone failure returns 400 with runner error
  const failRes = await app.request('/api/extensions/import-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/acme/fail-repo.git' }),
  });
  assert.equal(failRes.status, 400);
  const failBody = (await failRes.json()) as { error: string };
  assert.match(failBody.error, /repository not found/);

  // 7. Blocked SSH / file:// URLs never reach gitCloneRunner
  const callsBefore = cloneCalls.length;
  for (const badUrl of ['file:///etc/passwd', 'ssh://git@github.com/acme/repo.git']) {
    const badRes = await app.request('/api/extensions/import-git', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: badUrl }),
    });
    assert.equal(badRes.status, 400);
  }
  assert.equal(cloneCalls.length, callsBefore, 'blocked URLs must never invoke gitCloneRunner');

  // 8. #446 m10：我们自己解析的地址要钉进 clone（`http.curloptResolve`），别让第二次解析翻到内网。
  const pinned = cloneCalls.find((call) => call.url.includes('root-ext'));
  assert.ok(pinned, 'the root import must have reached the clone runner');
  assert.deepEqual(pinned?.resolvePins, [{ hostname: 'github.com', port: 443, address: '93.184.216.34' }]);
});

test('ExtensionsTabView renders Git import button and collapsible inline form when gitImportOpen is true', async () => {
  const { ExtensionsTabView } = await importWeb('features/settings/ExtensionsTab.tsx');
  const noop = () => {};
  const html = await renderUi(
    h(ExtensionsTabView, {
      extensions: [],
      bots: [],
      safeMode: false,
      loading: false,
      reloading: false,
      importing: false,
      gitImportOpen: true,
      busyExtId: null,
      error: null,
      notice: null,
      expandedIds: {},
      logsByExtId: {},
      logsLoadingId: null,
      backupsByExtId: {},
      backupsLoadingId: null,
      confirmDeleteId: null,
      onReload: noop,
      onTriggerImport: noop,
      onToggleGitImport: noop,
      onImportGit: noop,
      onToggleExpand: noop,
      onToggleEnabled: noop,
      onSaveScope: noop,
      onSaveConfig: noop,
      onLoadLogs: noop,
      onLoadBackups: noop,
      onRollback: noop,
      onRequestDelete: noop,
      onConfirmDelete: noop,
    }),
  );

  assert.match(html, /从 Git 导入/);
  assert.match(html, /data-git-import-form/);
  assert.match(html, /ext-git-url/);
  assert.match(html, /ext-git-ref/);
  assert.match(html, /ext-git-subpath/);
  assert.match(html, /开始导入/);
});

test('installFromGit blocks hostnames whose DNS resolves to private/loopback/metadata IPs', async (t) => {
  const tmp = makeTmpDir('pi-bot-git-dns-ssrf-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const extensionsDir = path.join(tmp, 'extensions');
  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir,
    dbFile: path.join(tmp, 'extensions.db'),
    events,
    idleCheckIntervalMs: 60_000,
  });

  let runnerCalled = 0;
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir,
    draftsDir: path.join(tmp, 'drafts'),
    backupsDir: path.join(tmp, 'backups'),
    trashDir: path.join(tmp, 'trash'),
    gitCloneRunner: async () => {
      runnerCalled += 1;
      return { ok: true };
    },
    dnsLookup: async (hostname) => {
      if (hostname === 'rebind-loopback.example') return [{ address: '127.0.0.1' }];
      if (hostname === 'rebind-meta.example') return [{ address: '93.184.216.34' }, { address: '169.254.169.254' }];
      return [{ address: '::1' }];
    },
  });

  await host.start({
    registry: createRegistry(),
    harness: () => undefined,
    botIdOf: () => 'bot-a',
    whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as BotConfig }),
  });
  t.after(async () => {
    await host.stop();
  });

  for (const hostName of ['rebind-loopback.example', 'rebind-meta.example', 'rebind-v6.example']) {
    const res = await authoring.installFromGit({ url: `https://${hostName}/acme/repo.git` });
    assert.equal(res.ok, false, `expected DNS SSRF rejection for ${hostName}`);
    assert.ok(res.errors?.some((e) => /内网|回环|本地|保留/.test(e)));
  }
  assert.equal(runnerCalled, 0, 'gitCloneRunner must not run when DNS resolves to private/loopback IP');
});

test('installFromDirectory and applyDraft with enable: false never spawn daemon extensions, and enforce symlink & file-count limits', async (t) => {
  const tmp = makeTmpDir('pi-bot-authoring-hardening-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const extensionsDir = path.join(tmp, 'extensions');
  const draftsDir = path.join(tmp, 'drafts');
  const backupsDir = path.join(tmp, 'backups');
  const trashDir = path.join(tmp, 'trash');
  const sentinelPath = path.join(tmp, 'daemon-spawned.flag');

  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir,
    dbFile: path.join(tmp, 'extensions.db'),
    events,
    idleCheckIntervalMs: 60_000,
    startupTimeoutMs: 2_000,
  });
  let clockNow = Date.parse('2026-11-19T01:00:00.000Z');
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir,
    draftsDir,
    backupsDir,
    trashDir,
    now: () => {
      clockNow += 2_000;
      return clockNow;
    },
  });

  await host.start({
    registry: createRegistry(),
    harness: () => undefined,
    botIdOf: () => 'bot-a',
    whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as BotConfig }),
  });
  t.after(async () => {
    await host.stop();
  });

  const daemonEntry = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinelPath)}, 'spawned'); process.exit(0);\n`;

  // 1. installFromDirectory with enable: false on daemon: true must NOT spawn
  const srcDaemon = path.join(tmp, 'src-daemon');
  fs.mkdirSync(srcDaemon, { recursive: true });
  fs.writeFileSync(
    path.join(srcDaemon, 'manifest.json'),
    JSON.stringify({
      id: 'quiet-daemon',
      name: 'Quiet Daemon',
      version: '1.0.0',
      description: 'Should stay disabled',
      runtime: 'node',
      entry: 'index.mjs',
      daemon: true,
    }),
  );
  fs.writeFileSync(path.join(srcDaemon, 'index.mjs'), daemonEntry);

  const installRes = await authoring.installFromDirectory(srcDaemon, { enable: false });
  assert.equal(installRes.ok, true, `unexpected errors: ${installRes.errors?.join('; ')}`);
  assert.equal(installRes.extension?.enabled, false);
  assert.equal(installRes.extension?.status, 'disabled');
  assert.equal(fs.existsSync(sentinelPath), false, 'disabled daemon must never be spawned during installFromDirectory');

  // 2. applyDraft with enable: false on daemon: true must NOT spawn
  const draftSave = await authoring.saveDraft({
    id: 'quiet-draft-daemon',
    files: {
      'manifest.json': JSON.stringify({
        id: 'quiet-draft-daemon',
        name: 'Quiet Draft Daemon',
        version: '1.0.0',
        description: 'Should stay disabled',
        runtime: 'node',
        entry: 'index.mjs',
        daemon: true,
      }),
      'index.mjs': daemonEntry,
    },
  });
  assert.equal(draftSave.ok, true);
  const applyRes = await authoring.applyDraft({ id: 'quiet-draft-daemon', enable: false });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.extension?.enabled, false);
  assert.equal(applyRes.extension?.status, 'disabled');
  assert.equal(fs.existsSync(sentinelPath), false, 'disabled daemon must never be spawned during applyDraft');

  // 3. Symlink manifest.json is rejected
  const symSrc = path.join(tmp, 'sym-manifest-src');
  fs.mkdirSync(symSrc, { recursive: true });
  const realManifest = path.join(tmp, 'external-manifest.json');
  fs.writeFileSync(
    realManifest,
    JSON.stringify({ id: 'sym-ext', name: 'Sym', version: '1.0.0', description: 'Bad', runtime: 'none' }),
  );
  fs.symlinkSync(realManifest, path.join(symSrc, 'manifest.json'));
  const symInstall = await authoring.installFromDirectory(symSrc);
  assert.equal(symInstall.ok, false);
  assert.ok(symInstall.errors?.some((e) => /符号链接/.test(e)));

  // 4. Too many files (> 256) is rejected
  const manySrc = path.join(tmp, 'many-files-src');
  fs.mkdirSync(manySrc, { recursive: true });
  fs.writeFileSync(
    path.join(manySrc, 'manifest.json'),
    JSON.stringify({ id: 'many-ext', name: 'Many', version: '1.0.0', description: 'Too many', runtime: 'none' }),
  );
  for (let i = 0; i < 260; i += 1) {
    fs.writeFileSync(path.join(manySrc, `f${i}.txt`), 'x');
  }
  const manyRes = await authoring.installFromDirectory(manySrc);
  assert.equal(manyRes.ok, false);
  assert.ok(manyRes.errors?.some((e) => /文件数量超过上限/.test(e)));

  // 5. Rollback to the oldest of 3 backups succeeds without deleting the source backup before copy
  const rbSrc = path.join(tmp, 'rb-src');
  fs.mkdirSync(rbSrc, { recursive: true });
  for (const version of ['1.0.0', '1.0.1', '1.0.2', '1.0.3']) {
    fs.writeFileSync(
      path.join(rbSrc, 'manifest.json'),
      JSON.stringify({ id: 'rb-ext', name: 'Rollback Ext', version, description: `v${version}`, runtime: 'none' }),
    );
    const res = await authoring.installFromDirectory(rbSrc, { enable: true });
    assert.equal(res.ok, true);
  }
  const backups = authoring.listBackups('rb-ext');
  assert.equal(backups.length, 3, 'should retain 3 backups after 4 installs');
  const oldestBackup = backups.at(-1)!;
  assert.equal(oldestBackup.version, '1.0.0');

  const rbRes = await authoring.rollback('rb-ext', oldestBackup.stamp);
  assert.equal(rbRes.ok, true, `rollback to oldest backup failed: ${rbRes.error}`);
  assert.equal(rbRes.restoredFrom, oldestBackup.stamp);
  assert.equal(rbRes.extension?.version, '1.0.0');
});


/**
 * #446 m10 / m11：克隆有体积体检（`--depth=1` 不限制工作树），导入默认不启用。
 */
test('Git 导入拒绝超大克隆，且导入结果默认不启用（#446 m10 / m11）', async (t) => {
  const tmp = makeTmpDir('pi-bot-import-git-size-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const extensionsDir = path.join(tmp, 'extensions');
  fs.mkdirSync(extensionsDir, { recursive: true });

  const manifest = (id: string): string =>
    JSON.stringify({ id, name: id, version: '1.0.0', description: 'sized', runtime: 'none' });

  const runner: GitCloneRunner = async ({ url, destDir }) => {
    fs.mkdirSync(destDir, { recursive: true });
    const fat = url.includes('fat-repo');
    fs.writeFileSync(path.join(destDir, 'manifest.json'), fat ? manifest('fat-ext') : manifest('slim-ext'));
    if (fat) {
      // Sparse file: 51 MiB of declared size, no 51 MiB written. `--depth=1` would have accepted it.
      const pad = path.join(destDir, 'pad.bin');
      fs.writeFileSync(pad, '');
      fs.truncateSync(pad, 51 * 1024 * 1024);
    }
    return { ok: true };
  };

  const host = new ExtensionHostService({
    extensionsDir,
    dbFile: path.join(tmp, 'extensions.db'),
    events: new EventBus(),
    idleCheckIntervalMs: 60_000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir,
    draftsDir: path.join(tmp, 'drafts'),
    backupsDir: path.join(tmp, 'backups'),
    trashDir: path.join(tmp, 'trash'),
    gitCloneRunner: runner,
    dnsLookup: async () => [{ address: '93.184.216.34' }],
  });
  await host.start({
    registry: createRegistry(),
    harness: () => undefined,
    botIdOf: () => 'bot-a',
    whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as BotConfig }),
  });
  t.after(async () => {
    await host.stop();
  });

  const fat = await authoring.installFromGit({ url: 'https://github.com/acme/fat-repo.git' });
  assert.equal(fat.ok, false);
  assert.ok(fat.errors?.some((e) => /超过上限/.test(e)), `unexpected errors: ${fat.errors?.join('; ')}`);
  assert.equal(host.getExtension('fat-ext'), undefined, 'a rejected clone must not be installed');

  const slim = await authoring.installFromGit({ url: 'https://github.com/acme/slim-repo.git' });
  assert.equal(slim.ok, true, `unexpected errors: ${slim.errors?.join('; ')}`);
  assert.equal(slim.extension?.enabled, false, 'import must not enable the extension by itself');
  assert.equal(slim.extension?.status, 'disabled');

  // 用户显式要求启用时仍然照办（默认值只改「不说」这一种情况）。
  const srcEnabled = path.join(tmp, 'enabled-src');
  fs.mkdirSync(srcEnabled, { recursive: true });
  fs.writeFileSync(path.join(srcEnabled, 'manifest.json'), manifest('explicit-on'));
  const enabled = await authoring.installFromDirectory(srcEnabled, { enable: true });
  assert.equal(enabled.ok, true, `unexpected errors: ${enabled.errors?.join('; ')}`);
  assert.equal(enabled.extension?.enabled, true);

  // 重新导入已启用的扩展不该把它关掉。
  const reimported = await authoring.installFromDirectory(srcEnabled);
  assert.equal(reimported.ok, true);
  assert.equal(reimported.extension?.enabled, true, 're-import keeps the switch the user set');
});
