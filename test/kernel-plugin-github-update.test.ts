import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { KernelPluginsDb } from '../src/db/kernel-plugins.js';
import { normalizeGitHubPluginUrl } from '../src/kernel/creator/creator-github.js';
import { readPackageManifestFromZip } from '../src/kernel/creator/creator-package.js';
import { pickLatestVersionTag, writeDraftSource } from '../src/kernel/creator/creator-update.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { createZip } from '../src/util/zip.js';

const tempDirs: string[] = [];
const SHA_MAIN = '1111111111111111111111111111111111111111';
const ORIGIN = 'http://localhost:3210';
const PLUGIN_ENTRY = "import { defineKernelPlugin } from 'pi-bot/kernel'; export default defineKernelPlugin({ apply() {} });\n";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function pkt(line: string): Buffer {
  const payload = Buffer.from(line, 'utf8');
  const len = (payload.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), payload]);
}

function buildRefsAdvertisement(
  branch = 'main',
  tags: Record<string, string> = {},
  branches: Record<string, string> = {},
  peeledTags: Record<string, string> = {},
): Buffer {
  const parts: Buffer[] = [
    pkt('# service=git-upload-pack\n'),
    Buffer.from('0000', 'ascii'),
    pkt(`${SHA_MAIN} HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/${branch} agent=git/test\n`),
    pkt(`${SHA_MAIN} refs/heads/${branch}\n`),
  ];
  for (const [name, sha] of Object.entries(branches)) {
    parts.push(pkt(`${sha} refs/heads/${name}\n`));
  }
  for (const [name, sha] of Object.entries(tags)) {
    parts.push(pkt(`${sha} refs/tags/${name}\n`));
    const peeled = peeledTags[name];
    if (peeled) parts.push(pkt(`${peeled} refs/tags/${name}^{}\n`));
  }
  parts.push(Buffer.from('0000', 'ascii'));
  return Buffer.concat(parts);
}

function tagSha(n: number): string {
  return n.toString(16).padStart(40, '0');
}

function pluginManifest(id: string, version: string): string {
  return JSON.stringify({
    id,
    name: `Name ${id}`,
    version,
    description: `Description for ${id}`,
    entry: 'index.ts',
  });
}

function pluginZip(repoName: string, id: string, version: string, sha = SHA_MAIN): Buffer {
  const wrapper = `${repoName}-${sha}`;
  return createZip([
    { path: `${wrapper}/plugin.json`, data: pluginManifest(id, version) },
    { path: `${wrapper}/index.ts`, data: PLUGIN_ENTRY },
  ]);
}

function subdirZip(repoName: string, subdir: string, id: string, version: string, sha = SHA_MAIN): Buffer {
  const wrapper = `${repoName}-${sha}`;
  return createZip([
    { path: `${wrapper}/README.md`, data: 'mono repo root' },
    { path: `${wrapper}/${subdir}/plugin.json`, data: pluginManifest(id, version) },
    { path: `${wrapper}/${subdir}/index.ts`, data: PLUGIN_ENTRY },
  ]);
}

interface MockRepo {
  zip?: Buffer;
  /** Per-commit archives (commit sha → zip); falls back to `zip` when the commit is not listed. */
  zipsByCommit?: Record<string, Buffer>;
  /** Advertised tags (tag name → commit sha). */
  tags?: Record<string, string>;
  /** Extra advertised branches (branch name → commit sha). */
  branches?: Record<string, string>;
  /** Peeled `^{}` commit SHA for annotated tags (tag name → peeled commit sha). */
  peeledTags?: Record<string, string>;
  /** Advertised default branch name (defaults to `main`). */
  branch?: string;
  refsStatus?: number;
}

function makeGitHubMock(initial: Record<string, MockRepo>) {
  const repos = new Map<string, MockRepo>(Object.entries(initial));
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push(url);
    const refs = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/info\/refs\?service=git-upload-pack$/.exec(url);
    if (refs) {
      const repo = repos.get(`${refs[1]}/${refs[2]}`);
      if (!repo) return new Response('not found', { status: 404 });
      if (repo.refsStatus) return new Response('error', { status: repo.refsStatus });
      return new Response(
        new Uint8Array(buildRefsAdvertisement(repo.branch ?? 'main', repo.tags, repo.branches, repo.peeledTags)),
        { status: 200 },
      );
    }
    const zip = /^https:\/\/codeload\.github\.com\/([^/]+)\/([^/]+)\/zip\/([0-9a-f]{40})$/.exec(url);
    if (zip) {
      const repo = repos.get(`${zip[1]}/${zip[2]}`);
      const bytes = repo?.zipsByCommit?.[zip[3]!] ?? repo?.zip;
      if (!bytes) return new Response('not found', { status: 404 });
      return new Response(new Uint8Array(bytes), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };
  return { repos, calls, fetchImpl };
}

function makeEnv(options: {
  fetchImpl: typeof fetch;
  withBuiltin?: boolean;
  updateCheckTtlMs?: number;
}) {
  const root = makeTempDir('pi-bot-gh-update-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const builtinPluginsDir = path.join(root, 'builtin-kernel-plugins');
  const draftsDir = path.join(root, 'kernel-plugin-drafts');
  const backupsDir = path.join(root, 'kernel-plugin-backups');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinPluginsDir, { recursive: true });

  if (options.withBuiltin) {
    const bDir = path.join(builtinPluginsDir, 'builtin-pkg');
    fs.mkdirSync(bDir, { recursive: true });
    fs.writeFileSync(path.join(bDir, 'plugin.json'), pluginManifest('builtin-pkg', '1.0.0'));
    fs.writeFileSync(path.join(bDir, 'index.ts'), PLUGIN_ENTRY);
  }

  const clock = {
    now: Date.UTC(2026, 11, 30, 8, 0, 0),
    advance(ms: number) {
      this.now += ms;
    },
  };
  const kernel = new PluginKernel({ pluginsDir, builtinPluginsDir, dataDir, dbFile, safeMode: false });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    githubFetch: options.fetchImpl,
    updateCheckTtlMs: options.updateCheckTtlMs,
    now: () => clock.now,
  });
  const app = new Hono();
  app.use('*', writeGuard());
  registerKernelPlugins(app, { kernel, kernelCreator: creator });
  return { root, pluginsDir, draftsDir, backupsDir, kernel, creator, app, clock };
}

function seedInstalledPlugin(pluginsDir: string, id: string, version: string): void {
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), pluginManifest(id, version));
  fs.writeFileSync(path.join(dir, 'index.ts'), PLUGIN_ENTRY);
}

async function request(
  app: Hono,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { origin: ORIGIN, host: 'localhost:3210' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return await app.request(`${ORIGIN}${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function sidecarPath(draftsDir: string, id: string): string {
  return path.join(draftsDir, `.source-${id}.json`);
}

function listUpdateTempStagingDirs(id?: string): string[] {
  const prefix = id ? `pibot-plugin-update-${id}-` : 'pibot-plugin-update-';
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix)).sort();
}

function listLiveTempDirs(pluginsDir: string): string[] {
  return fs
    .readdirSync(pluginsDir)
    .filter((name) => name.startsWith('.staging-') || name.startsWith('.nm-hold-'))
    .sort();
}

describe('kernel_plugin_registry source_url migration', () => {
  it('adds source_url to a legacy table in place and keeps existing rows', () => {
    const dir = makeTempDir('pi-bot-gh-update-db-');
    const dbFile = path.join(dir, 'kernel-plugins.db');
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
      CREATE TABLE kernel_plugin_registry (
        plugin_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        scope_json TEXT NOT NULL DEFAULT '{}',
        config_json TEXT NOT NULL DEFAULT '{}',
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    legacy
      .prepare(
        'INSERT INTO kernel_plugin_registry (plugin_id, enabled, scope_json, config_json, installed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('legacy-plugin', 1, JSON.stringify({ scope: 'selected', bots: ['bot-a'] }), JSON.stringify({ greeting: 'hi' }), 100, 200);
    legacy.close();

    let db = new KernelPluginsDb(dbFile);
    try {
      const columns = db.db.prepare('PRAGMA table_info(kernel_plugin_registry)').all() as Array<{ name: string }>;
      assert.ok(columns.some((column) => column.name === 'source_url'), 'source_url column must be added');
      assert.deepEqual(db.getRegistry('legacy-plugin'), {
        pluginId: 'legacy-plugin',
        enabled: true,
        scope: { scope: 'selected', bots: ['bot-a'] },
        config: { greeting: 'hi' },
        sourceUrl: '',
        installedAt: 100,
        updatedAt: 200,
      });

      db.upsertRegistry({ pluginId: 'legacy-plugin', sourceUrl: 'https://github.com/acme/demo' });
      // Partial update must not drop sourceUrl.
      db.upsertRegistry({ pluginId: 'legacy-plugin', enabled: false });
      assert.equal(db.getRegistry('legacy-plugin')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(db.getRegistry('legacy-plugin')?.enabled, false);
      db.close();

      // Fresh connection: the new column persists across restarts.
      db = new KernelPluginsDb(dbFile);
      assert.equal(db.getRegistry('legacy-plugin')?.sourceUrl, 'https://github.com/acme/demo');
      const restored = structuredClone(db.getRegistry('legacy-plugin'));
      db.upsertRegistry({ pluginId: 'legacy-plugin', sourceUrl: '' });
      assert.equal(db.getRegistry('legacy-plugin')?.sourceUrl, '');
      db.restoreRegistry(restored);
      assert.equal(db.getRegistry('legacy-plugin')?.sourceUrl, 'https://github.com/acme/demo');
    } finally {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  });
});

describe('normalizeGitHubPluginUrl / readPackageManifestFromZip', () => {
  it('normalizes supported URLs and rejects unsupported ones', () => {
    assert.equal(normalizeGitHubPluginUrl('https://github.com/acme/demo'), 'https://github.com/acme/demo');
    assert.equal(normalizeGitHubPluginUrl('https://github.com/acme/demo.git/'), 'https://github.com/acme/demo');
    assert.equal(
      normalizeGitHubPluginUrl('https://github.com/acme/demo/tree/feat/v2/plugins/my-ext/'),
      'https://github.com/acme/demo/tree/feat/v2/plugins/my-ext',
    );
    assert.equal(
      normalizeGitHubPluginUrl('https://github.com/acme/demo/tree/main/my%20dir'),
      'https://github.com/acme/demo/tree/main/my%20dir',
    );
    assert.throws(
      () => normalizeGitHubPluginUrl('http://github.com/acme/demo'),
      (err: unknown) => (err as { code?: string }).code === 'invalid_github_url',
    );
  });

  it('reads plugin.json from root and subdir archives and enforces full package limits (P2-4)', () => {
    const rootZip = pluginZip('demo', 'manifest-demo', '0.3.0');
    assert.equal(readPackageManifestFromZip(rootZip).version, '0.3.0');

    const nested = subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '2.4.1');
    assert.equal(readPackageManifestFromZip(nested, { subdir: 'plugins/gh-sub' }).version, '2.4.1');
    assert.throws(
      () => readPackageManifestFromZip(nested, { missingManifestCode: 'missing_plugin_json' }),
      (err: unknown) => (err as { code?: string }).code === 'missing_plugin_json',
    );
    assert.throws(
      () => readPackageManifestFromZip(nested, { subdir: 'plugins/nope' }),
      (err: unknown) => (err as { code?: string }).code === 'subdir_not_found',
    );

    // Shares preparePackageFiles' per-file size validation (256 KiB cap).
    const oversizeZip = createZip([
      { path: `big-${SHA_MAIN}/plugin.json`, data: pluginManifest('big-demo', '0.1.0') },
      { path: `big-${SHA_MAIN}/big.bin`, data: Buffer.alloc(300 * 1024, 1) },
    ]);
    assert.throws(
      () => readPackageManifestFromZip(oversizeZip),
      (err: unknown) => (err as { code?: string }).code === 'file_too_large',
    );
  });
});

describe('GitHub source sidecar + sourceUrl in plugin views', () => {
  it('records normalized sourceUrl on GitHub import → apply, clears it on upload apply, and keeps it on failed validation', async () => {
    const mock = makeGitHubMock({
      'acme/demo': { zip: pluginZip('demo', 'src-demo', '1.0.0') },
      'acme/mono': { zip: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '2.0.0') },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();

      // 1. GitHub import through the route (URL with .git + trailing slash gets normalized).
      const importRes = await request(env.app, 'POST', '/api/kernel-plugins/import-github', {
        url: 'https://github.com/acme/demo.git/',
      });
      assert.equal(importRes.status, 200);
      const imported = (await importRes.json()) as { ok: boolean; id: string };
      assert.equal(imported.ok, true);
      assert.equal(imported.id, 'src-demo');

      // Sidecar lives next to the draft directory (not inside it) with the normalized URL.
      const sidecar = sidecarPath(env.draftsDir, 'src-demo');
      assert.ok(fs.existsSync(sidecar), 'sidecar must be written after GitHub import');
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecar, 'utf8')), { url: 'https://github.com/acme/demo' });
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'src-demo', '.source-src-demo.json')), false);
      assert.deepEqual(fs.readdirSync(path.join(env.draftsDir, 'src-demo')).filter((f) => f.startsWith('.')), []);

      // Apply → registry.source_url persisted, sidecar consumed, view/snapshot expose sourceUrl.
      const applyRes = await request(env.app, 'POST', '/api/kernel-plugins/creator/apply', { id: 'src-demo' });
      assert.equal(applyRes.status, 200);
      assert.equal(fs.existsSync(sidecar), false, 'sidecar must be removed after successful apply');
      assert.equal(env.kernel.db.getRegistry('src-demo')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(env.kernel.listPlugins().find((p) => p.id === 'src-demo')?.sourceUrl, 'https://github.com/acme/demo');

      const snapshotRes = await request(env.app, 'GET', '/api/kernel-plugins');
      const snapshot = (await snapshotRes.json()) as { plugins: Array<{ id: string; sourceUrl?: string }> };
      assert.equal(snapshot.plugins.find((p) => p.id === 'src-demo')?.sourceUrl, 'https://github.com/acme/demo');

      // 2. Subdir GitHub import keeps the /tree/<ref>/<subdir> URL.
      const subImport = await env.creator.importPackageFromGitHub('https://github.com/acme/mono/tree/main/plugins/gh-sub');
      assert.equal(subImport.ok, true);
      assert.equal(subImport.id, 'gh-sub');
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-sub'), 'utf8')), {
        url: 'https://github.com/acme/mono/tree/main/plugins/gh-sub',
      });
      assert.equal((await env.creator.applyDraft({ id: 'gh-sub' })).ok, true);
      assert.equal(env.kernel.db.getRegistry('gh-sub')?.sourceUrl, 'https://github.com/acme/mono/tree/main/plugins/gh-sub');

      // 3. Uploaded zip draft clears the GitHub source on apply.
      const uploadZip = pluginZip('demo-upload', 'src-demo', '1.1.0');
      const uploadImport = await env.creator.importPackageZip(uploadZip);
      assert.equal(uploadImport.ok, true);
      assert.equal(uploadImport.id, 'src-demo');
      const uploadApply = await env.creator.applyDraft({ id: 'src-demo' });
      assert.equal(uploadApply.ok, true);
      assert.equal(env.kernel.db.getRegistry('src-demo')?.sourceUrl, '');
      const viewAfterUpload = env.kernel.listPlugins().find((p) => p.id === 'src-demo');
      assert.ok(viewAfterUpload);
      assert.equal('sourceUrl' in viewAfterUpload, false, 'empty sourceUrl must be omitted from the view');

      // 4. Failed validation during apply leaves registry.sourceUrl and the sidecar untouched.
      mock.repos.set('acme/demo', { zip: pluginZip('demo', 'src-demo', '1.2.0') });
      const reImport = await env.creator.importPackageFromGitHub('https://github.com/acme/demo');
      assert.equal(reImport.ok, true);
      const restoredSidecar = sidecarPath(env.draftsDir, 'src-demo');
      assert.deepEqual(JSON.parse(fs.readFileSync(restoredSidecar, 'utf8')), { url: 'https://github.com/acme/demo' });

      fs.rmSync(path.join(env.draftsDir, 'src-demo', 'index.ts'));
      const brokenApply = await env.creator.applyDraft({ id: 'src-demo' });
      assert.equal(brokenApply.ok, false);
      assert.equal(env.kernel.db.getRegistry('src-demo')?.sourceUrl, '');
      assert.equal(fs.existsSync(restoredSidecar), true, 'sidecar must survive a failed apply');

      // Restoring the missing entry lets the same draft apply and commit the source URL.
      fs.writeFileSync(path.join(env.draftsDir, 'src-demo', 'index.ts'), PLUGIN_ENTRY);
      const retryApply = await env.creator.applyDraft({ id: 'src-demo' });
      assert.equal(retryApply.ok, true);
      assert.equal(env.kernel.db.getRegistry('src-demo')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(fs.existsSync(restoredSidecar), false);
    } finally {
      await env.kernel.stop();
    }
  });

  it('keeps the sidecar and sourceUrl across repeated applyDraft({discardDraft:false}) (P2-3)', async () => {
    const mock = makeGitHubMock({ 'acme/demo': { zip: pluginZip('demo', 'keep-src', '1.0.0') } });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      const first = await env.creator.applyDraft({ id: 'keep-src', discardDraft: false });
      assert.equal(first.ok, true);
      assert.equal(env.kernel.db.getRegistry('keep-src')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'keep-src')), true, 'sidecar kept with the draft');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'keep-src')), true);

      // Second apply with discardDraft:false still reads the same source URL (not '').
      const second = await env.creator.applyDraft({ id: 'keep-src', discardDraft: false });
      assert.equal(second.ok, true);
      assert.equal(env.kernel.db.getRegistry('keep-src')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'keep-src')), true);

      // Final apply with the default discardDraft consumes both draft and sidecar; URL stays.
      const third = await env.creator.applyDraft({ id: 'keep-src' });
      assert.equal(third.ok, true);
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'keep-src')), false);
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'keep-src')), false);
      assert.equal(env.kernel.db.getRegistry('keep-src')?.sourceUrl, 'https://github.com/acme/demo');
    } finally {
      await env.kernel.stop();
    }
  });

  it('clears the GitHub source when an uploaded zip overwrites a GitHub draft of the same id (B11)', async () => {
    const mock = makeGitHubMock({ 'acme/demo': { zip: pluginZip('demo', 'src-upload', '1.0.0') } });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'src-upload')), true);

      // Never applied: the same id is overwritten by an uploaded zip first.
      const uploadImport = await env.creator.importPackageZip(pluginZip('upload', 'src-upload', '1.1.0'));
      assert.equal(uploadImport.ok, true);
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'src-upload')), false, 'upload import clears the GitHub sidecar');

      assert.equal((await env.creator.applyDraft({ id: 'src-upload' })).ok, true);
      assert.equal(env.kernel.db.getRegistry('src-upload')?.sourceUrl, '');
      const view = env.kernel.listPlugins().find((p) => p.id === 'src-upload');
      assert.ok(view);
      assert.equal('sourceUrl' in view, false, 'update button source is gone from the view');
      assert.equal((await env.creator.checkGithubUpdates()).some((u) => u.id === 'src-upload'), false);
    } finally {
      await env.kernel.stop();
    }
  });

  it('does not write a source sidecar when GitHub import fails static validation (P2-10)', async () => {
    const mock = makeGitHubMock({
      'acme/broken': {
        zip: createZip([
          { path: `broken-${SHA_MAIN}/plugin.json`, data: pluginManifest('broken-plugin', '1.0.0') },
          { path: `broken-${SHA_MAIN}/index.ts`, data: 'export default {{{' },
        ]),
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const imported = await env.creator.importPackageFromGitHub('https://github.com/acme/broken');
      assert.equal(imported.ok, false);
      assert.ok(imported.errors.length > 0);
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'broken-plugin')), false, 'no sidecar after failed validation');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'broken-plugin')), true, 'draft dir stays for inspection');
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('pickLatestVersionTag', () => {
  it('picks the highest x.y.z tag by version number, accepts optional v prefix, and ignores non-version tags', () => {
    const latest = pickLatestVersionTag(new Map([
      ['v0.2.0', 'a'],
      ['v0.10.0', 'b'],
      ['v0.9.0', 'c'],
      ['0.11.0', 'd'],
      ['release-1', 'e'],
      ['1.0', 'f'],
      ['latest', 'g'],
    ]));
    assert.deepEqual(latest, { tag: '0.11.0', version: '0.11.0', commit: 'd' });

    const prefixed = pickLatestVersionTag(new Map([['v1.2.3', 'x'], ['1.2.3', 'y']]));
    assert.equal(prefixed?.version, '1.2.3');
    assert.ok(prefixed?.tag === 'v1.2.3' || prefixed?.tag === '1.2.3');

    assert.equal(pickLatestVersionTag(new Map([['release-1', 'a'], ['latest', 'b']])), undefined);
    // Pre-release tags (`v1.2.0-beta.1`) are not comparable triples and are ignored.
    assert.equal(pickLatestVersionTag(new Map([['v1.2.0-beta.1', 'a'], ['v1.2.0-rc.1', 'b']])), undefined);
    assert.deepEqual(
      pickLatestVersionTag(new Map([['v1.2.0-beta.1', 'a'], ['v1.1.0', 'b']])),
      { tag: 'v1.1.0', version: '1.1.0', commit: 'b' },
    );
    assert.equal(pickLatestVersionTag(new Map()), undefined);
  });
});

describe('checkGithubUpdates', () => {
  function buildUpdateEnv(updateCheckTtlMs?: number) {
    const mock = makeGitHubMock({
      'acme/newer': { tags: { 'v0.3.0': tagSha(1) } },
      'acme/same': { tags: { 'v0.2.0': tagSha(2) } },
      'acme/older': { tags: { '0.1.0': tagSha(3) } },
      'acme/multi': {
        tags: {
          'v0.2.0': tagSha(4),
          'v0.10.0': tagSha(5),
          'v0.9.0': tagSha(6),
          '0.11.0': tagSha(7),
          'release-1': tagSha(8),
        },
      },
      'acme/badver': { zip: pluginZip('badver', 'badver-plugin', '1.0'), tags: { 'release-1': tagSha(9) } },
      'acme/flaky': { refsStatus: 500 },
      'acme/sub': { tags: { 'v0.5.0': tagSha(10) } },
      'acme/notags': { zip: pluginZip('notags', 'notags-plugin', '0.3.0') },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl, withBuiltin: true, updateCheckTtlMs });
    // Seed installed plugins (load-time records) and then registry sourceUrl rows in startUpdateEnv.
    seedInstalledPlugin(env.pluginsDir, 'newer-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'same-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'older-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'multi-plugin', '0.10.0');
    seedInstalledPlugin(env.pluginsDir, 'badver-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'flaky-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'sub-plugin', '0.4.0');
    seedInstalledPlugin(env.pluginsDir, 'notags-plugin', '0.2.0');
    seedInstalledPlugin(env.pluginsDir, 'upload-only', '0.2.0');
    return { mock, env };
  }

  async function startUpdateEnv(updateCheckTtlMs?: number) {
    const built = buildUpdateEnv(updateCheckTtlMs);
    await built.env.kernel.start();
    const { kernel } = built.env;
    kernel.db.upsertRegistry({ pluginId: 'newer-plugin', sourceUrl: 'https://github.com/acme/newer' });
    kernel.db.upsertRegistry({ pluginId: 'same-plugin', sourceUrl: 'https://github.com/acme/same' });
    kernel.db.upsertRegistry({ pluginId: 'older-plugin', sourceUrl: 'https://github.com/acme/older' });
    kernel.db.upsertRegistry({ pluginId: 'multi-plugin', sourceUrl: 'https://github.com/acme/multi' });
    kernel.db.upsertRegistry({ pluginId: 'badver-plugin', sourceUrl: 'https://github.com/acme/badver' });
    kernel.db.upsertRegistry({ pluginId: 'flaky-plugin', sourceUrl: 'https://github.com/acme/flaky' });
    kernel.db.upsertRegistry({
      pluginId: 'sub-plugin',
      sourceUrl: 'https://github.com/acme/sub/tree/main/plugins/sub-plugin',
    });
    kernel.db.upsertRegistry({ pluginId: 'notags-plugin', sourceUrl: 'https://github.com/acme/notags' });
    return built;
  }

  it('reports newest tag / same / older / fallback versions, isolates failures, and skips builtin + non-GitHub plugins', async () => {
    const { mock, env } = await startUpdateEnv();
    try {
      const updates = await env.creator.checkGithubUpdates();
      const byId = new Map(updates.map((u) => [u.id, u]));

      assert.deepEqual([...byId.keys()].sort(), [
        'badver-plugin',
        'flaky-plugin',
        'multi-plugin',
        'newer-plugin',
        'notags-plugin',
        'older-plugin',
        'same-plugin',
        'sub-plugin',
      ]);

      assert.deepEqual(byId.get('newer-plugin'), {
        id: 'newer-plugin',
        sourceUrl: 'https://github.com/acme/newer',
        currentVersion: '0.2.0',
        latestVersion: '0.3.0',
        latestTag: 'v0.3.0',
        hasUpdate: true,
      });
      // Tag-based checks only fetch refs, never the archive.
      assert.equal(mock.calls.some((u) => u.startsWith('https://codeload.github.com/acme/newer/')), false);

      assert.equal(byId.get('same-plugin')?.hasUpdate, false);
      assert.equal(byId.get('same-plugin')?.latestVersion, '0.2.0');
      assert.equal(byId.get('same-plugin')?.latestTag, 'v0.2.0');
      assert.equal(byId.get('same-plugin')?.error, undefined);

      assert.equal(byId.get('older-plugin')?.hasUpdate, false);
      assert.equal(byId.get('older-plugin')?.latestVersion, '0.1.0');
      assert.equal(byId.get('older-plugin')?.latestTag, '0.1.0');
      assert.equal(byId.get('older-plugin')?.error, undefined);

      // Highest version-like tag wins by version number (0.11.0 > 0.10.0 > 0.9.0); release-1 is ignored.
      assert.equal(byId.get('multi-plugin')?.latestVersion, '0.11.0');
      assert.equal(byId.get('multi-plugin')?.latestTag, '0.11.0');
      assert.equal(byId.get('multi-plugin')?.hasUpdate, true);

      // No parseable version tag → fallback reads plugin.json from the recorded URL archive.
      assert.equal(byId.get('notags-plugin')?.latestVersion, '0.3.0');
      assert.equal(byId.get('notags-plugin')?.latestTag, null);
      assert.equal(byId.get('notags-plugin')?.hasUpdate, true);
      assert.ok(
        mock.calls.some((u) => u.startsWith('https://codeload.github.com/acme/notags/zip/')),
        'fallback path downloads the archive',
      );

      const badver = byId.get('badver-plugin');
      assert.ok(badver);
      assert.equal(badver.hasUpdate, false);
      assert.equal(badver.latestVersion, '1.0');
      assert.equal(badver.latestTag, null);
      assert.match(badver.error ?? '', /不是 x\.y\.z 格式/);

      const flaky = byId.get('flaky-plugin');
      assert.ok(flaky);
      assert.equal(flaky.hasUpdate, false);
      assert.equal(flaky.latestVersion, null);
      assert.equal(flaky.latestTag, null);
      assert.match(flaky.error ?? '', /^检查更新失败：/);

      assert.equal(byId.get('sub-plugin')?.currentVersion, '0.4.0');
      assert.equal(byId.get('sub-plugin')?.latestVersion, '0.5.0');
      assert.equal(byId.get('sub-plugin')?.latestTag, 'v0.5.0');
      assert.equal(byId.get('sub-plugin')?.hasUpdate, true);

      // builtin-pkg and upload-only (no sourceUrl) never show up.
      assert.equal(byId.has('builtin-pkg'), false);
      assert.equal(byId.has('upload-only'), false);
    } finally {
      await env.kernel.stop();
    }
  });

  it('caches per sourceUrl, force bypasses the cache, and the TTL expiry triggers a refetch', async () => {
    const { mock, env } = await startUpdateEnv(1000);
    try {
      const refsCalls = () => mock.calls.filter((u) => u === 'https://github.com/acme/newer/info/refs?service=git-upload-pack').length;

      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 1, 'first check fetches refs once (tag path skips the archive)');
      assert.equal(mock.calls.some((u) => u.startsWith('https://codeload.github.com/acme/newer/')), false);

      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 1, 'cached result must not refetch');

      await env.creator.checkGithubUpdates({ force: true });
      assert.equal(refsCalls(), 2, 'force bypasses the cache');

      // Cache was refreshed by the forced check: still cached now.
      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 2);

      env.clock.advance(1001);
      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 3, 'expired cache must refetch');
    } finally {
      await env.kernel.stop();
    }
  });

  it('caches failures briefly (max 30s) and retries after the failure TTL', async () => {
    const { mock, env } = await startUpdateEnv(60_000);
    try {
      const callsForFlaky = () => mock.calls.filter((u) => u.includes('/acme/flaky/')).length;

      const first = await env.creator.checkGithubUpdates();
      assert.match(first.find((u) => u.id === 'flaky-plugin')?.error ?? '', /^检查更新失败：/);
      const afterFirst = callsForFlaky();
      assert.ok(afterFirst >= 1);

      env.clock.advance(10_000);
      await env.creator.checkGithubUpdates();
      assert.equal(callsForFlaky(), afterFirst, 'failure result is cached for the short failure TTL');

      env.clock.advance(25_000); // 35s total > 30s failure TTL
      await env.creator.checkGithubUpdates();
      assert.ok(callsForFlaky() > afterFirst, 'failure cache expires after ~30s even with a 10-minute TTL');
    } finally {
      await env.kernel.stop();
    }
  });

  it('shares a single in-flight fetch between concurrent checks', async () => {
    const { mock, env } = await startUpdateEnv();
    try {
      const slowFetch: typeof fetch = async (input, init) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return await mock.fetchImpl(input, init);
      };
      const env2 = makeEnv({ fetchImpl: slowFetch });
      seedInstalledPlugin(env2.pluginsDir, 'newer-plugin', '0.2.0');
      await env2.kernel.start();
      env2.kernel.db.upsertRegistry({ pluginId: 'newer-plugin', sourceUrl: 'https://github.com/acme/newer' });
      try {
        const [a, b] = await Promise.all([env2.creator.checkGithubUpdates(), env2.creator.checkGithubUpdates()]);
        assert.equal(a[0]?.hasUpdate, true);
        assert.equal(b[0]?.hasUpdate, true);
        // One refs lookup per source URL despite two concurrent check calls.
        const refsCalls = mock.calls.filter((u) => u === 'https://github.com/acme/newer/info/refs?service=git-upload-pack').length;
        assert.equal(refsCalls, 1);
      } finally {
        await env2.kernel.stop();
      }
    } finally {
      await env.kernel.stop();
    }
  });

  it('serves GET /api/kernel-plugins/updates and honors ?force=1', async () => {
    const { mock, env } = await startUpdateEnv();
    try {
      const res = await request(env.app, 'GET', '/api/kernel-plugins/updates');
      assert.equal(res.status, 200);
      const body = (await res.json()) as { updates: Array<{ id: string; hasUpdate: boolean }> };
      assert.equal(body.updates.find((u) => u.id === 'newer-plugin')?.hasUpdate, true);
      const before = mock.calls.filter((u) => u.includes('/acme/newer/')).length;

      const cached = await request(env.app, 'GET', '/api/kernel-plugins/updates');
      assert.equal(cached.status, 200);
      assert.equal(mock.calls.filter((u) => u.includes('/acme/newer/')).length, before);

      const forced = await request(env.app, 'GET', '/api/kernel-plugins/updates?force=1');
      assert.equal(forced.status, 200);
      assert.ok(mock.calls.filter((u) => u.includes('/acme/newer/')).length > before);
    } finally {
      await env.kernel.stop();
    }
  });

  it('prunes cached results for URLs that are no longer installed with a sourceUrl (P2-5)', async () => {
    const { mock, env } = await startUpdateEnv(60_000);
    try {
      const refsCalls = () => mock.calls.filter((u) => u === 'https://github.com/acme/newer/info/refs?service=git-upload-pack').length;
      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 1);
      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 1, 'cache hit while the plugin still has the sourceUrl');

      // Drop the sourceUrl → plugin is no longer a target → its cache entry is pruned.
      env.kernel.db.upsertRegistry({ pluginId: 'newer-plugin', sourceUrl: '' });
      const afterDrop = await env.creator.checkGithubUpdates();
      assert.equal(afterDrop.some((u) => u.id === 'newer-plugin'), false);

      // Restoring the sourceUrl must refetch (the cache entry was trimmed, not kept).
      env.kernel.db.upsertRegistry({ pluginId: 'newer-plugin', sourceUrl: 'https://github.com/acme/newer' });
      await env.creator.checkGithubUpdates();
      assert.equal(refsCalls(), 2);
    } finally {
      await env.kernel.stop();
    }
  });

  it('limits concurrent GitHub lookups to a small pool (P2-5)', async () => {
    const repos: Record<string, MockRepo> = {};
    for (let i = 0; i < 7; i += 1) {
      repos[`acme/c${i}`] = { tags: { 'v1.0.0': tagSha(100 + i) } };
    }
    const mock = makeGitHubMock(repos);
    let active = 0;
    let maxActive = 0;
    const slowFetch: typeof fetch = async (input, init) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        return await mock.fetchImpl(input, init);
      } finally {
        active -= 1;
      }
    };
    const env = makeEnv({ fetchImpl: slowFetch });
    try {
      for (let i = 0; i < 7; i += 1) seedInstalledPlugin(env.pluginsDir, `pool-${i}`, '0.5.0');
      await env.kernel.start();
      for (let i = 0; i < 7; i += 1) {
        env.kernel.db.upsertRegistry({ pluginId: `pool-${i}`, sourceUrl: `https://github.com/acme/c${i}` });
      }
      const updates = await env.creator.checkGithubUpdates();
      assert.equal(updates.length, 7);
      assert.ok(updates.every((u) => u.hasUpdate && u.latestVersion === '1.0.0'));
      assert.ok(maxActive <= 3, `lookups capped at 3 concurrent fetches, saw ${maxActive}`);
      assert.ok(maxActive >= 2, `lookups still run with parallelism, saw ${maxActive}`);
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('updateFromGithub', () => {
  it('updates from the highest version tag (not main), creates a backup, preserves state, and keeps the recorded sourceUrl', async () => {
    const tag030 = tagSha(0x30);
    const mock = makeGitHubMock({
      'acme/demo': {
        zip: pluginZip('demo', 'gh-update', '0.2.0'),
        tags: { 'v0.3.0': tag030 },
        zipsByCommit: { [tag030]: pluginZip('demo', 'gh-update', '0.3.0', tag030) },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const imported = await env.creator.importPackageFromGitHub('https://github.com/acme/demo');
      assert.equal(imported.ok, true);
      const applied = await env.creator.applyDraft({
        id: 'gh-update',
        enable: true,
        scope: { scope: 'selected', bots: ['bot-a'] },
        config: { greet: 'hi' },
      });
      assert.equal(applied.ok, true);
      assert.equal(env.kernel.db.getRegistry('gh-update')?.sourceUrl, 'https://github.com/acme/demo');

      // Main branch still has 0.2.0; only the tag v0.3.0 has 0.3.0.
      const before = mock.calls.length;
      const result = await env.creator.updateFromGithub('gh-update');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.3.0');
      assert.equal(result.plugin?.version, '0.3.0');
      assert.ok(result.backupId, 'update must create a backup of the previous live version');
      assert.equal(result.id, 'gh-update');

      const updateCalls = mock.calls.slice(before);
      assert.ok(
        updateCalls.includes(`https://codeload.github.com/acme/demo/zip/${tag030}`),
        'update must download the latest tag archive',
      );
      assert.equal(
        updateCalls.includes(`https://codeload.github.com/acme/demo/zip/${SHA_MAIN}`),
        false,
        'update must not download the main branch archive',
      );

      // Live tree now has the tag version; previous version is kept as a backup.
      const liveManifest = JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-update', 'plugin.json'), 'utf8')) as { version: string };
      assert.equal(liveManifest.version, '0.3.0');
      const backups = env.creator.listBackups('gh-update');
      assert.equal(backups.length, 1);
      assert.equal(backups[0]?.version, '0.2.0');

      // enabled / scope / config / sourceUrl preserved (original URL, not the temporary tag URL).
      const reg = env.kernel.db.getRegistry('gh-update');
      assert.equal(reg?.enabled, true);
      assert.deepEqual(reg?.scope, { scope: 'selected', bots: ['bot-a'] });
      assert.deepEqual(reg?.config, { greet: 'hi' });
      assert.equal(reg?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'gh-update')), false);
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'gh-update')), false);

      // Follow-up check compares against the same latest tag and no longer reports an update.
      const checks = await env.creator.checkGithubUpdates();
      assert.equal(checks.find((c) => c.id === 'gh-update')?.hasUpdate, false);
      assert.equal(checks.find((c) => c.id === 'gh-update')?.currentVersion, '0.3.0');
      assert.equal(checks.find((c) => c.id === 'gh-update')?.latestVersion, '0.3.0');
      assert.equal(checks.find((c) => c.id === 'gh-update')?.latestTag, 'v0.3.0');
    } finally {
      await env.kernel.stop();
    }
  });

  it('keeps the recorded subdir when updating a /tree/<ref>/<subdir> source from a tag', async () => {
    const tag060 = tagSha(0x60);
    const mock = makeGitHubMock({
      'acme/mono': {
        zip: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.4.0'),
        tags: { 'v0.6.0': tag060 },
        zipsByCommit: { [tag060]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.6.0', tag060) },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/mono/tree/main/plugins/gh-sub';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-sub' })).ok, true);
      assert.equal(env.kernel.db.getRegistry('gh-sub')?.sourceUrl, sourceUrl);

      const before = mock.calls.length;
      const result = await env.creator.updateFromGithub('gh-sub');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.6.0');
      assert.ok(mock.calls.slice(before).includes(`https://codeload.github.com/acme/mono/zip/${tag060}`));
      assert.equal(env.kernel.db.getRegistry('gh-sub')?.sourceUrl, sourceUrl);
      const liveVersion = (JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-sub', 'plugin.json'), 'utf8')) as { version: string }).version;
      assert.equal(liveVersion, '0.6.0');
    } finally {
      await env.kernel.stop();
    }
  });

  it('keeps the recorded subdir as a fallback when the original /tree ref disappeared (P2-1)', async () => {
    const tag060 = tagSha(0x61);
    const mock = makeGitHubMock({
      'acme/mono': {
        zip: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.4.0'),
        tags: { 'v0.6.0': tag060 },
        zipsByCommit: { [tag060]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.6.0', tag060) },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/mono/tree/main/plugins/gh-sub';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-sub' })).ok, true);

      // The recorded branch `main` is renamed to `trunk`; only the tag survives.
      mock.repos.set('acme/mono', {
        branch: 'trunk',
        zip: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.4.0'),
        tags: { 'v0.6.0': tag060 },
        zipsByCommit: { [tag060]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.6.0', tag060) },
      });
      const result = await env.creator.updateFromGithub('gh-sub');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.6.0');
      const liveVersion = (JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-sub', 'plugin.json'), 'utf8')) as { version: string }).version;
      assert.equal(liveVersion, '0.6.0');
      assert.equal(env.kernel.db.getRegistry('gh-sub')?.sourceUrl, sourceUrl);
    } finally {
      await env.kernel.stop();
    }
  });

  it('falls back to the recorded URL archive when the repo has no parseable version tag', async () => {
    const mock = makeGitHubMock({ 'acme/notag': { zip: pluginZip('notag', 'gh-notag', '0.2.0') } });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/notag')).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-notag' })).ok, true);

      mock.repos.set('acme/notag', { zip: pluginZip('notag', 'gh-notag', '0.3.0'), tags: { 'release-1': tagSha(0x77) } });
      const before = mock.calls.length;
      const result = await env.creator.updateFromGithub('gh-notag');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.3.0');
      assert.equal(result.plugin?.version, '0.3.0');
      assert.ok(mock.calls.slice(before).includes(`https://codeload.github.com/acme/notag/zip/${SHA_MAIN}`));
      assert.equal(env.kernel.db.getRegistry('gh-notag')?.sourceUrl, 'https://github.com/acme/notag');
    } finally {
      await env.kernel.stop();
    }
  });

  it('keeps the old version and source untouched when the repo fails validation', async () => {
    const mock = makeGitHubMock({ 'acme/demo': { zip: pluginZip('demo', 'gh-update', '0.2.0') } });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-update' })).ok, true);
      const regBefore = structuredClone(env.kernel.db.getRegistry('gh-update'));

      // 1. Missing plugin.json: rejected before any disk write.
      mock.repos.set('acme/demo', {
        zip: createZip([{ path: `demo-${SHA_MAIN}/README.md`, data: 'no manifest here' }]),
      });
      const noManifest = await env.creator.updateFromGithub('gh-update');
      assert.equal(noManifest.ok, false);
      assert.equal(noManifest.updated, false);
      assert.equal(noManifest.code, 'missing_plugin_json');
      assert.match(noManifest.errors?.[0] ?? '', /plugin\.json/);
      assert.deepEqual(env.kernel.db.getRegistry('gh-update'), regBefore);
      assert.equal(env.creator.listBackups('gh-update').length, 0);
      assert.equal(env.kernel.getPlugin('gh-update')?.version, '0.2.0');

      // 2. Static validation failure (broken entry syntax): no sidecar, live stays on 0.2.0.
      mock.repos.set('acme/demo', {
        zip: createZip([
          { path: `demo-${SHA_MAIN}/plugin.json`, data: pluginManifest('gh-update', '0.3.0') },
          { path: `demo-${SHA_MAIN}/index.ts`, data: 'export default {{{' },
        ]),
      });
      const invalid = await env.creator.updateFromGithub('gh-update');
      assert.equal(invalid.ok, false);
      assert.equal(invalid.updated, false);
      assert.equal(invalid.code, 'invalid_plugin_package');
      assert.equal(fs.existsSync(sidecarPath(env.draftsDir, 'gh-update')), false, 'no sidecar after failed validation');
      assert.deepEqual(env.kernel.db.getRegistry('gh-update'), regBefore);
      assert.equal(env.creator.listBackups('gh-update').length, 0);
      const liveVersion = (JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-update', 'plugin.json'), 'utf8')) as { version: string }).version;
      assert.equal(liveVersion, '0.2.0');
      assert.equal(env.kernel.getPlugin('gh-update')?.version, '0.2.0');
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects a changed repo plugin id before touching any other plugin draft or sidecar (P1)', async () => {
    const mock = makeGitHubMock({ 'acme/demo': { zip: pluginZip('demo', 'gh-update', '0.2.0') } });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-update' })).ok, true);
      const regBefore = structuredClone(env.kernel.db.getRegistry('gh-update'));

      // Plugin B (draft-b) has an unpublished draft directory + source sidecar.
      const bDraft = await env.creator.saveDraft({
        id: 'draft-b',
        files: {
          'plugin.json': pluginManifest('draft-b', '0.1.0'),
          'index.ts': PLUGIN_ENTRY,
        },
        replaceAll: true,
      });
      assert.equal(bDraft.ok, true);
      writeDraftSource(env.draftsDir, 'draft-b', 'https://github.com/acme/draft-b');
      const bPluginBefore = fs.readFileSync(path.join(env.draftsDir, 'draft-b', 'plugin.json'), 'utf8');
      const bSidecarBefore = fs.readFileSync(sidecarPath(env.draftsDir, 'draft-b'), 'utf8');
      const draftsBefore = fs.readdirSync(env.draftsDir).sort();

      // The repo for A now claims manifest id `draft-b` (the unrelated draft's id).
      mock.repos.set('acme/demo', { zip: pluginZip('demo', 'draft-b', '0.3.0') });
      const idChanged = await env.creator.updateFromGithub('gh-update');
      assert.equal(idChanged.ok, false);
      assert.equal(idChanged.updated, false);
      assert.equal(idChanged.code, 'plugin_id_mismatch');
      assert.match(idChanged.errors?.[0] ?? '', /draft-b/);
      assert.match(idChanged.errors?.[0] ?? '', /gh-update/);

      // B's draft directory + sidecar are untouched and nothing new was left in draftsDir.
      assert.equal(fs.readFileSync(path.join(env.draftsDir, 'draft-b', 'plugin.json'), 'utf8'), bPluginBefore);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'draft-b'), 'utf8'), bSidecarBefore);
      assert.deepEqual(fs.readdirSync(env.draftsDir).sort(), draftsBefore);

      // A's installed version, backups, and registry (incl. sourceUrl) are unchanged.
      assert.deepEqual(env.kernel.db.getRegistry('gh-update'), regBefore);
      assert.equal(env.kernel.db.getRegistry('gh-update')?.sourceUrl, 'https://github.com/acme/demo');
      assert.equal(env.creator.listBackups('gh-update').length, 0);
      const liveVersion = (JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-update', 'plugin.json'), 'utf8')) as { version: string }).version;
      assert.equal(liveVersion, '0.2.0');
      assert.equal(env.kernel.getPlugin('gh-update')?.version, '0.2.0');
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects upload-only plugins and builtin plugins; route returns matching shapes', async () => {
    const mock = makeGitHubMock({});
    const env = makeEnv({ fetchImpl: mock.fetchImpl, withBuiltin: true });
    try {
      await env.kernel.start();
      const uploadZip = createZip([
        { path: 'uploaded/plugin.json', data: pluginManifest('upload-plugin', '1.0.0') },
        { path: 'uploaded/index.ts', data: PLUGIN_ENTRY },
      ]);
      assert.equal((await env.creator.importPackageZip(uploadZip)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'upload-plugin' })).ok, true);

      const uploadUpdate = await env.creator.updateFromGithub('upload-plugin');
      assert.equal(uploadUpdate.ok, false);
      assert.equal(uploadUpdate.updated, false);
      assert.equal(uploadUpdate.code, 'not_github_source');
      assert.deepEqual(uploadUpdate.errors, ['该插件不是通过 GitHub 安装的，无法自动更新']);

      const uploadRoute = await request(env.app, 'POST', '/api/kernel-plugins/upload-plugin/update-from-github');
      assert.equal(uploadRoute.status, 400);
      const uploadBody = (await uploadRoute.json()) as { ok: boolean; code: string; error: string; errors: string[]; updated: boolean };
      assert.equal(uploadBody.ok, false);
      assert.equal(uploadBody.updated, false);
      assert.equal(uploadBody.code, 'not_github_source');
      assert.equal(uploadBody.error, '该插件不是通过 GitHub 安装的，无法自动更新');
      assert.deepEqual(uploadBody.errors, ['该插件不是通过 GitHub 安装的，无法自动更新']);

      const builtinUpdate = await env.creator.updateFromGithub('builtin-pkg');
      assert.equal(builtinUpdate.ok, false);
      assert.equal(builtinUpdate.code, 'builtin_protected');
      const builtinRoute = await request(env.app, 'POST', '/api/kernel-plugins/builtin-pkg/update-from-github');
      assert.equal(builtinRoute.status, 400);
      assert.equal(((await builtinRoute.json()) as { code: string }).code, 'builtin_protected');

      const missingRoute = await request(env.app, 'POST', '/api/kernel-plugins/ghost-plugin/update-from-github');
      assert.equal(missingRoute.status, 404);
      assert.equal(((await missingRoute.json()) as { code: string }).code, 'not_found');

      const badIdRoute = await request(env.app, 'POST', '/api/kernel-plugins/BAD_ID/update-from-github');
      assert.equal(badIdRoute.status, 400);
      assert.equal(((await badIdRoute.json()) as { code: string }).code, 'invalid_id');
    } finally {
      await env.kernel.stop();
    }
  });

  it('route POST /:id/update-from-github returns apply-shaped JSON on success', async () => {
    const tag040 = tagSha(0x40);
    const mock = makeGitHubMock({
      'acme/demo': {
        zip: pluginZip('demo', 'gh-route', '0.2.0'),
        tags: { 'v0.4.0': tag040 },
        zipsByCommit: { [tag040]: pluginZip('demo', 'gh-route', '0.4.0', tag040) },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-route', enable: true })).ok, true);

      const res = await request(env.app, 'POST', '/api/kernel-plugins/gh-route/update-from-github');
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        id: string;
        updated: boolean;
        version?: string;
        backupId?: string;
        plugin?: { version: string; sourceUrl?: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.id, 'gh-route');
      assert.equal(body.updated, true);
      assert.equal(body.version, '0.4.0');
      assert.ok(body.backupId);
      assert.equal(body.plugin?.version, '0.4.0');
      assert.equal(body.plugin?.sourceUrl, 'https://github.com/acme/demo');

      const snapshot = (await (await request(env.app, 'GET', '/api/kernel-plugins')).json()) as {
        plugins: Array<{ id: string; version: string; sourceUrl?: string }>;
      };
      const view = snapshot.plugins.find((p) => p.id === 'gh-route');
      assert.equal(view?.version, '0.4.0');
      assert.equal(view?.sourceUrl, 'https://github.com/acme/demo');
    } finally {
      await env.kernel.stop();
    }
  });

  it('preserves an unapplied same-ID draft and its sidecar on both validation failure and successful update (#1250)', async () => {
    const tag030 = tagSha(0x31);
    const mock = makeGitHubMock({
      'acme/demo': {
        zip: pluginZip('demo', 'gh-update', '0.2.0'),
        tags: { 'v0.3.0': tag030 },
        zipsByCommit: {
          [tag030]: createZip([
            { path: `demo-${tag030}/plugin.json`, data: pluginManifest('gh-update', '0.3.0') },
            { path: `demo-${tag030}/index.ts`, data: 'export default {{{' },
          ]),
        },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/demo';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-update' })).ok, true);

      // Save an unapplied same-ID draft + its own source sidecar.
      const draftEntry = `${PLUGIN_ENTRY}// local unapplied draft\n`;
      const saved = await env.creator.saveDraft({
        id: 'gh-update',
        files: {
          'plugin.json': pluginManifest('gh-update', '0.2.5'),
          'index.ts': draftEntry,
          'notes.txt': 'keep me intact',
        },
        replaceAll: true,
      });
      assert.equal(saved.ok, true);
      const draftSourceUrl = 'https://github.com/acme/draft-fork';
      writeDraftSource(env.draftsDir, 'gh-update', draftSourceUrl);
      const draftDir = path.join(env.draftsDir, 'gh-update');
      const draftBefore = {
        manifest: fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'),
        entry: fs.readFileSync(path.join(draftDir, 'index.ts'), 'utf8'),
        notes: fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'),
        sidecar: fs.readFileSync(sidecarPath(env.draftsDir, 'gh-update'), 'utf8'),
        entries: fs.readdirSync(env.draftsDir).sort(),
      };

      // 1. Static validation failure leaves draft, sidecar, and live install untouched.
      const failed = await env.creator.updateFromGithub('gh-update');
      assert.equal(failed.ok, false);
      assert.equal(failed.updated, false);
      assert.equal(failed.code, 'invalid_plugin_package');
      assert.equal(failed.backupId, undefined);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftBefore.manifest);
      assert.equal(fs.readFileSync(path.join(draftDir, 'index.ts'), 'utf8'), draftBefore.entry);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftBefore.notes);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-update'), 'utf8'), draftBefore.sidecar);
      assert.deepEqual(fs.readdirSync(env.draftsDir).sort(), draftBefore.entries);
      assert.equal(env.kernel.getPlugin('gh-update')?.version, '0.2.0');
      assert.deepEqual(listUpdateTempStagingDirs('gh-update'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);

      // 1b. expectedId mismatch also leaves the SAME-ID draft and its sidecar untouched, with no temp dir left.
      const tag040 = tagSha(0x41);
      mock.repos.set('acme/demo', {
        zip: pluginZip('demo', 'gh-update', '0.2.0'),
        tags: { 'v0.4.0': tag040 },
        zipsByCommit: { [tag040]: pluginZip('demo', 'other-id', '0.4.0', tag040) },
      });
      const mismatch = await env.creator.updateFromGithub('gh-update');
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.updated, false);
      assert.equal(mismatch.code, 'plugin_id_mismatch');
      assert.equal(mismatch.backupId, undefined);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftBefore.manifest);
      assert.equal(fs.readFileSync(path.join(draftDir, 'index.ts'), 'utf8'), draftBefore.entry);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftBefore.notes);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-update'), 'utf8'), draftBefore.sidecar);
      assert.deepEqual(fs.readdirSync(env.draftsDir).sort(), draftBefore.entries);
      assert.equal(env.creator.listBackups('gh-update').length, 0);
      assert.deepEqual(listUpdateTempStagingDirs('gh-update'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);

      // 2. Successful update upgrades live to 0.3.0 and records sourceUrl while leaving the draft untouched.
      mock.repos.set('acme/demo', {
        zip: pluginZip('demo', 'gh-update', '0.2.0'),
        tags: { 'v0.3.0': tag030 },
        zipsByCommit: { [tag030]: pluginZip('demo', 'gh-update', '0.3.0', tag030) },
      });
      const updated = await env.creator.updateFromGithub('gh-update');
      assert.equal(updated.ok, true);
      assert.equal(updated.updated, true);
      assert.equal(updated.version, '0.3.0');
      assert.equal(env.kernel.getPlugin('gh-update')?.version, '0.3.0');
      assert.equal(env.kernel.db.getRegistry('gh-update')?.sourceUrl, sourceUrl);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftBefore.manifest);
      assert.equal(fs.readFileSync(path.join(draftDir, 'index.ts'), 'utf8'), draftBefore.entry);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftBefore.notes);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-update'), 'utf8'), draftBefore.sidecar);
      assert.deepEqual(fs.readdirSync(env.draftsDir).sort(), draftBefore.entries);
      assert.deepEqual(listUpdateTempStagingDirs('gh-update'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);
    } finally {
      await env.kernel.stop();
    }
  });

  it('cleans isolated temp staging directories on thrown validation/apply errors and preserves drafts (#1250)', async () => {
    const tag030 = tagSha(0x32);
    const mock = makeGitHubMock({
      'acme/demo': {
        zip: pluginZip('demo', 'gh-tmpclean', '0.2.0'),
        tags: { 'v0.3.0': tag030 },
        zipsByCommit: { [tag030]: pluginZip('demo', 'gh-tmpclean', '0.3.0', tag030) },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    const origValidate = env.creator.validateDirectory.bind(env.creator);
    const origReload = env.kernel.reloadPluginUnlocked.bind(env.kernel);
    try {
      await env.kernel.start();
      assert.equal((await env.creator.importPackageFromGitHub('https://github.com/acme/demo')).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-tmpclean' })).ok, true);

      assert.equal((await env.creator.saveDraft({
        id: 'gh-tmpclean',
        files: {
          'plugin.json': pluginManifest('gh-tmpclean', '0.2.5'),
          'index.ts': PLUGIN_ENTRY,
          'notes.txt': 'draft survives thrown errors',
        },
        replaceAll: true,
      })).ok, true);
      writeDraftSource(env.draftsDir, 'gh-tmpclean', 'https://github.com/acme/draft-fork');
      const draftDir = path.join(env.draftsDir, 'gh-tmpclean');
      const draftManifestBefore = fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8');
      const draftNotesBefore = fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8');
      const sidecarBefore = fs.readFileSync(sidecarPath(env.draftsDir, 'gh-tmpclean'), 'utf8');

      // 1. Exception thrown by validateDirectory → finally removes the os.tmpdir() staging directory.
      env.creator.validateDirectory = async () => {
        throw new Error('injected validateDirectory failure');
      };
      await assert.rejects(env.creator.updateFromGithub('gh-tmpclean'), /injected validateDirectory failure/);
      assert.deepEqual(listUpdateTempStagingDirs('gh-tmpclean'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftManifestBefore);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftNotesBefore);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-tmpclean'), 'utf8'), sidecarBefore);
      assert.equal(env.kernel.getPlugin('gh-tmpclean')?.version, '0.2.0');

      // 2. Exception thrown during reload after swap → live restored, temp dirs cleaned, draft intact.
      env.creator.validateDirectory = origValidate;
      env.kernel.reloadPluginUnlocked = async (pluginId: string) => {
        throw new Error(`injected reload failure for ${pluginId}`);
      };
      await assert.rejects(env.creator.updateFromGithub('gh-tmpclean'), /injected reload failure/);
      assert.deepEqual(listUpdateTempStagingDirs('gh-tmpclean'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);
      const liveManifest = JSON.parse(
        fs.readFileSync(path.join(env.pluginsDir, 'gh-tmpclean', 'plugin.json'), 'utf8'),
      ) as { version: string };
      assert.equal(liveManifest.version, '0.2.0');
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftManifestBefore);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftNotesBefore);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-tmpclean'), 'utf8'), sidecarBefore);

      // Route catches the thrown apply error and reports failure without a false backupId hint.
      const res = await request(env.app, 'POST', '/api/kernel-plugins/gh-tmpclean/update-from-github');
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; updated: boolean; code?: string; backupId?: string; error?: string };
      assert.equal(body.ok, false);
      assert.equal(body.updated, false);
      assert.equal(body.backupId, undefined);
      assert.match(body.error ?? '', /injected reload failure/);
      assert.deepEqual(listUpdateTempStagingDirs('gh-tmpclean'), []);
      assert.deepEqual(listLiveTempDirs(env.pluginsDir), []);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftManifestBefore);
    } finally {
      env.creator.validateDirectory = origValidate;
      env.kernel.reloadPluginUnlocked = origReload;
      await env.kernel.stop();
    }
  });

  it('downloads the selected tag commit (not a same-name branch or SHA-named branch) and keeps subdir (#1251)', async () => {
    const tagCommit = tagSha(0xaa);
    const branchCommit = tagSha(0xbb);
    const shaBranchCommit = tagSha(0xcc);
    const mock = makeGitHubMock({
      'acme/mono': {
        zip: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.4.0'),
        tags: { 'v0.6.0': tagCommit },
        branches: {
          'v0.6.0': branchCommit,
          [tagCommit]: shaBranchCommit,
        },
        zipsByCommit: {
          [tagCommit]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.6.0', tagCommit),
          [branchCommit]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.9.0', branchCommit),
          [shaBranchCommit]: subdirZip('mono', 'plugins/gh-sub', 'gh-sub', '0.8.0', shaBranchCommit),
        },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/mono/tree/main/plugins/gh-sub';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-sub' })).ok, true);

      const before = mock.calls.length;
      const result = await env.creator.updateFromGithub('gh-sub');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.6.0');
      const updateCalls = mock.calls.slice(before);
      assert.ok(updateCalls.includes(`https://codeload.github.com/acme/mono/zip/${tagCommit}`));
      assert.equal(updateCalls.includes(`https://codeload.github.com/acme/mono/zip/${branchCommit}`), false);
      assert.equal(updateCalls.includes(`https://codeload.github.com/acme/mono/zip/${shaBranchCommit}`), false);
      const liveVersion = (JSON.parse(fs.readFileSync(path.join(env.pluginsDir, 'gh-sub', 'plugin.json'), 'utf8')) as { version: string }).version;
      assert.equal(liveVersion, '0.6.0');
      assert.equal(env.kernel.db.getRegistry('gh-sub')?.sourceUrl, sourceUrl);
    } finally {
      await env.kernel.stop();
    }
  });

  it('downloads the peeled commit of an annotated tag rather than the tag object SHA or branch (#1251)', async () => {
    const tagObjectSha = tagSha(0x301);
    const peeledCommit = tagSha(0x302);
    const branchCommit = tagSha(0x303);
    const mock = makeGitHubMock({
      'acme/annotated': {
        zip: pluginZip('annotated', 'gh-annotated', '0.2.0'),
        tags: { 'v0.7.0': tagObjectSha },
        peeledTags: { 'v0.7.0': peeledCommit },
        branches: { 'v0.7.0': branchCommit },
        zipsByCommit: {
          [peeledCommit]: pluginZip('annotated', 'gh-annotated', '0.7.0', peeledCommit),
          [tagObjectSha]: pluginZip('annotated', 'gh-annotated', '0.5.0', tagObjectSha),
          [branchCommit]: pluginZip('annotated', 'gh-annotated', '0.9.0', branchCommit),
        },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/annotated';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-annotated' })).ok, true);

      const before = mock.calls.length;
      const result = await env.creator.updateFromGithub('gh-annotated');
      assert.equal(result.ok, true);
      assert.equal(result.updated, true);
      assert.equal(result.version, '0.7.0');
      // Exactly one refs snapshot fetch + archive download by the peeled commit SHA.
      assert.deepEqual(mock.calls.slice(before), [
        'https://github.com/acme/annotated/info/refs?service=git-upload-pack',
        `https://codeload.github.com/acme/annotated/zip/${peeledCommit}`,
      ]);
      assert.equal(env.kernel.db.getRegistry('gh-annotated')?.sourceUrl, sourceUrl);
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects downgrade and same-version packages when repo tag disagrees with plugin manifest (#1252)', async () => {
    const tag200 = tagSha(0x200);
    const tag150 = tagSha(0x150);
    const mock = makeGitHubMock({
      'acme/mono': {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v2.0.0': tag200 },
        zipsByCommit: {
          [tag200]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.2.0', tag200),
        },
      },
    });
    const env = makeEnv({ fetchImpl: mock.fetchImpl });
    try {
      await env.kernel.start();
      const sourceUrl = 'https://github.com/acme/mono/tree/main/plugins/gh-mono';
      assert.equal((await env.creator.importPackageFromGitHub(sourceUrl)).ok, true);
      assert.equal((await env.creator.applyDraft({ id: 'gh-mono' })).ok, true);
      const regBefore = structuredClone(env.kernel.db.getRegistry('gh-mono'));

      // Pre-seed a user draft for the same ID: version rejection must happen before replacing it too.
      assert.equal((await env.creator.saveDraft({
        id: 'gh-mono',
        files: {
          'plugin.json': pluginManifest('gh-mono', '1.4.0'),
          'index.ts': PLUGIN_ENTRY,
          'notes.txt': 'mono user draft',
        },
        replaceAll: true,
      })).ok, true);
      writeDraftSource(env.draftsDir, 'gh-mono', 'https://github.com/acme/mono-draft');
      const draftDir = path.join(env.draftsDir, 'gh-mono');
      const draftManifestBefore = fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8');
      const draftNotesBefore = fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8');
      const sidecarBefore = fs.readFileSync(sidecarPath(env.draftsDir, 'gh-mono'), 'utf8');
      const liveManifestPath = path.join(env.pluginsDir, 'gh-mono', 'plugin.json');
      const liveManifestBefore = fs.readFileSync(liveManifestPath, 'utf8');
      const assertRejectedCleanly = (
        result: { ok: boolean; updated: boolean; code?: string; backupId?: string; error?: string },
        expectedLiveRaw = liveManifestBefore,
      ) => {
        assert.equal(result.ok, false);
        assert.equal(result.updated, false);
        assert.equal(result.code, 'version_not_newer');
        assert.equal(result.backupId, undefined);
        assert.equal(env.kernel.getPlugin('gh-mono')?.version, '1.5.0');
        assert.equal(fs.readFileSync(liveManifestPath, 'utf8'), expectedLiveRaw);
        assert.equal(fs.existsSync(path.join(env.backupsDir, 'gh-mono')), false, 'no backup dir written before version check');
        assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftManifestBefore);
        assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftNotesBefore);
        assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-mono'), 'utf8'), sidecarBefore);
        assert.deepEqual(listUpdateTempStagingDirs('gh-mono'), []);
      };

      // 1. Highest tag is v2.0.0, but subdir plugin.json is 1.2.0 (< installed 1.5.0) → reject downgrade.
      const downgrade = await env.creator.updateFromGithub('gh-mono');
      assertRejectedCleanly(downgrade);
      assert.match(downgrade.error ?? '', /仓库标签版本.*v2\.0\.0.*不一致/);
      assert.match(downgrade.error ?? '', /不执行降级/);
      assert.match(downgrade.error ?? '', /1\.5\.0/);
      assert.match(downgrade.error ?? '', /1\.2\.0/);
      assert.deepEqual(env.kernel.db.getRegistry('gh-mono'), regBefore);

      // Route returns HTTP 400 with structured version_not_newer body (no backupId / plugin payload).
      const routeRes = await request(env.app, 'POST', '/api/kernel-plugins/gh-mono/update-from-github');
      assert.equal(routeRes.status, 400);
      const routeBody = (await routeRes.json()) as {
        ok: boolean; updated: boolean; code?: string; backupId?: string; plugin?: unknown; error?: string; errors?: string[];
      };
      assertRejectedCleanly(routeBody);
      assert.equal(routeBody.plugin, undefined);
      assert.equal(routeBody.error, routeBody.errors?.[0]);
      assert.match(routeBody.error ?? '', /仓库标签版本.*v2\.0\.0.*不一致/);

      // 2. Highest tag is v2.0.0, but subdir plugin.json is 1.5.0 (== installed 1.5.0) → reject.
      mock.repos.set('acme/mono', {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v2.0.0': tag200 },
        zipsByCommit: { [tag200]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0', tag200) },
      });
      const sameMismatch = await env.creator.updateFromGithub('gh-mono');
      assertRejectedCleanly(sameMismatch);
      assert.match(sameMismatch.error ?? '', /仓库标签版本.*v2\.0\.0.*不一致/);

      // 3. Matching tag v1.5.0 with plugin.json 1.5.0 → also reject as same version.
      mock.repos.set('acme/mono', {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v1.5.0': tag150 },
        zipsByCommit: { [tag150]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0', tag150) },
      });
      const sameExact = await env.creator.updateFromGithub('gh-mono');
      assertRejectedCleanly(sameExact);

      // 3b. Non-x.y.z package version (allowed by manifest schema) cannot be verified → reject before writes.
      mock.repos.set('acme/mono', {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v2.0.0': tag200 },
        zipsByCommit: { [tag200]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '2.0-beta', tag200) },
      });
      const nonSemverPkg = await env.creator.updateFromGithub('gh-mono');
      assertRejectedCleanly(nonSemverPkg);
      assert.match(nonSemverPkg.error ?? '', /x\.y\.z/);
      assert.match(nonSemverPkg.error ?? '', /2\.0-beta/);

      // 3c. Non-x.y.z on-disk live version (read from live plugin.json) cannot be verified → reject before writes.
      mock.repos.set('acme/mono', {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v2.0.0': tag200 },
        zipsByCommit: { [tag200]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '2.0.0', tag200) },
      });
      fs.writeFileSync(liveManifestPath, pluginManifest('gh-mono', '1.5'));
      const nonSemverCurrent = await env.creator.updateFromGithub('gh-mono');
      assertRejectedCleanly(nonSemverCurrent, pluginManifest('gh-mono', '1.5'));
      assert.equal(JSON.parse(fs.readFileSync(liveManifestPath, 'utf8')).version, '1.5');
      assert.match(nonSemverCurrent.error ?? '', /x\.y\.z/);
      fs.writeFileSync(liveManifestPath, liveManifestBefore);

      // 4. Genuinely higher version (2.0.0 > 1.5.0) updates normally while user draft remains untouched.
      mock.repos.set('acme/mono', {
        zip: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '1.5.0'),
        tags: { 'v2.0.0': tag200 },
        zipsByCommit: { [tag200]: subdirZip('mono', 'plugins/gh-mono', 'gh-mono', '2.0.0', tag200) },
      });
      const upgraded = await env.creator.updateFromGithub('gh-mono');
      assert.equal(upgraded.ok, true);
      assert.equal(upgraded.updated, true);
      assert.equal(upgraded.version, '2.0.0');
      assert.ok(upgraded.backupId);
      assert.equal(env.kernel.getPlugin('gh-mono')?.version, '2.0.0');
      assert.equal(env.creator.listBackups('gh-mono').length, 1);
      assert.equal(fs.readFileSync(path.join(draftDir, 'plugin.json'), 'utf8'), draftManifestBefore);
      assert.equal(fs.readFileSync(path.join(draftDir, 'notes.txt'), 'utf8'), draftNotesBefore);
      assert.equal(fs.readFileSync(sidecarPath(env.draftsDir, 'gh-mono'), 'utf8'), sidecarBefore);
      assert.deepEqual(listUpdateTempStagingDirs('gh-mono'), []);
    } finally {
      await env.kernel.stop();
    }
  });
});
