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

  const cloneCalls: Array<{ url: string; ref?: string }> = [];
  let versionCounter = 1;

  const mockRunner: GitCloneRunner = async ({ url, ref, destDir }) => {
    cloneCalls.push({ url, ref });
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
  assert.equal(rootBody.extension?.enabled, true);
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
