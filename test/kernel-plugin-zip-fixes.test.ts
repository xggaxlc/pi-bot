import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { MAX_DRAFT_FILES, MAX_FILE_BYTES, MAX_LOCKFILE_BYTES } from '../src/kernel/creator/creator-package.js';
import { validateKernelPluginDirectory, verifyPendingClientBundle } from '../src/kernel/creator/creator-validate.js';
import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { createZip, readZip } from '../src/util/zip.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(options: {
  safeMode?: boolean;
  runNpm?: ConstructorParameters<typeof KernelPluginCreatorService>[0]['runNpm'];
} = {}) {
  const root = makeTempDir('pi-bot-kpkg-fix-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const builtinPluginsDir = path.join(root, 'builtin-kernel-plugins');
  const draftsDir = path.join(root, 'kernel-plugin-drafts');
  const backupsDir = path.join(root, 'kernel-plugin-backups');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinPluginsDir, { recursive: true });

  let tick = Date.UTC(2026, 11, 26, 12, 0, 0);
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir,
    dataDir,
    dbFile,
    safeMode: options.safeMode ?? false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    runNpm: options.runNpm,
    now: () => (tick += 1000),
  });
  const app = new Hono();
  app.use('*', writeGuard());
  registerKernelPlugins(app, { kernel, kernelCreator: creator });
  return { root, pluginsDir, draftsDir, backupsDir, kernel, creator, app };
}

function manifest(id: string, version = '1.0.0', extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id,
    name: `Name ${id}`,
    version,
    description: `Description for ${id}`,
    entry: 'index.ts',
    ...extra,
  });
}

function zipOf(entries: Array<{ path: string; data: string | Buffer }>): Buffer {
  return createZip(
    entries.map((e) => ({
      path: e.path,
      data: typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data,
    })),
  );
}

async function upload(app: Hono, zip: Buffer, filename = 'plugin.zip'): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), filename);
  return await app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:3210', host: '127.0.0.1:3210' },
    body: form,
  });
}

async function apply(app: Hono, body: Record<string, unknown>): Promise<Response> {
  return await app.request('http://127.0.0.1:3210/api/kernel-plugins/creator/apply', {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:3210',
      host: '127.0.0.1:3210',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function testDraftHttp(app: Hono, body: Record<string, unknown>): Promise<Response> {
  return await app.request('http://127.0.0.1:3210/api/kernel-plugins/creator/test', {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:3210',
      host: '127.0.0.1:3210',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('#1076 draftHash concurrency guard on ZIP preview -> apply', () => {
  it('rejects stale v1 preview with 409 draft_changed after v2 upload, allows v2 and independent IDs, and keeps draftHash-less apply compatible', async () => {
    const env = makeEnv();
    try {
      const v1Zip = zipOf([
        { path: 'plugin.json', data: manifest('race-pkg', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} }; // v1' },
      ]);
      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('race-pkg', '2.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} }; // v2' },
      ]);
      const otherZip = zipOf([
        { path: 'plugin.json', data: manifest('other-pkg', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ]);

      const impV1 = await upload(env.app, v1Zip);
      assert.equal(impV1.status, 200);
      const previewV1 = (await impV1.json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV1.ok, true);
      assert.match(previewV1.draftHash, /^[a-f0-9]{64}$/);

      const impOther = await upload(env.app, otherZip);
      const previewOther = (await impOther.json()) as { ok: boolean; draftHash: string };
      assert.equal(previewOther.ok, true);

      const impV2 = await upload(env.app, v2Zip);
      assert.equal(impV2.status, 200);
      const previewV2 = (await impV2.json()) as { ok: boolean; draftHash: string };
      assert.notEqual(previewV2.draftHash, previewV1.draftHash);

      // Stale v1 confirmation must fail with 409 draft_changed without installing anything.
      const staleApply = await apply(env.app, { id: 'race-pkg', enable: true, discardDraft: true, draftHash: previewV1.draftHash });
      assert.equal(staleApply.status, 409);
      const staleBody = (await staleApply.json()) as { ok: boolean; code: string; errors: string[] };
      assert.equal(staleBody.ok, false);
      assert.equal(staleBody.code, 'draft_changed');
      assert.ok(staleBody.errors.some((e) => e.includes('刷新预览')));
      assert.equal(env.kernel.getPlugin('race-pkg'), undefined);

      // Draft refresh endpoint exposes v2 preview and hash.
      const refreshedRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/drafts/race-pkg');
      assert.equal(refreshedRes.status, 200);
      const refreshed = (await refreshedRes.json()) as { draftHash: string; manifest: { version: string } };
      assert.equal(refreshed.draftHash, previewV2.draftHash);
      assert.equal(refreshed.manifest.version, '2.0.0');

      // Different ID is unaffected.
      const otherApply = await apply(env.app, { id: 'other-pkg', enable: true, discardDraft: true, draftHash: previewOther.draftHash });
      assert.equal(otherApply.status, 200);
      assert.equal(env.kernel.getPlugin('other-pkg')?.version, '1.0.0');

      // Fresh v2 confirmation succeeds.
      const okApply = await apply(env.app, { id: 'race-pkg', enable: true, discardDraft: true, draftHash: previewV2.draftHash });
      assert.equal(okApply.status, 200);
      const okBody = (await okApply.json()) as { ok: boolean; reloaded: boolean; plugin: { version: string } };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.reloaded, true);
      assert.equal(okBody.plugin.version, '2.0.0');

      // After discard, draft preview returns 404.
      const goneRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/drafts/race-pkg');
      assert.equal(goneRes.status, 404);

      // Creator direct save + apply without draftHash remains compatible.
      const saved = await env.creator.saveDraft({
        id: 'race-pkg',
        files: {
          'plugin.json': manifest('race-pkg', '3.0.0'),
          'index.ts': 'export default { apply() {} }; // v3',
        },
        replaceAll: true,
      });
      assert.equal(saved.ok, true);
      const compatApply = await env.creator.applyDraft({ id: 'race-pkg', enable: true, discardDraft: true });
      assert.equal(compatApply.ok, true);
      assert.equal(compatApply.plugin?.version, '3.0.0');
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('#1093 draftHash concurrency guard on ZIP preview -> test', () => {
  it('rejects stale v1 preview with 409 draft_changed without running v2 dry-run, allows matching v2 draftHash, and keeps draftHash-less test compatible', async () => {
    const env = makeEnv();
    const markerFile = path.join(env.root, 'v2-dry-run-executed.txt');
    try {
      const v1Zip = zipOf([
        { path: 'plugin.json', data: manifest('test-race-pkg', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} }; // v1' },
      ]);
      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('test-race-pkg', '2.0.0') },
        {
          path: 'index.ts',
          data: `import fs from 'node:fs'; export default { apply() { fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran'); } };`,
        },
      ]);

      const previewV1 = (await (await upload(env.app, v1Zip)).json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV1.ok, true);
      const previewV2 = (await (await upload(env.app, v2Zip)).json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV2.ok, true);
      assert.notEqual(previewV2.draftHash, previewV1.draftHash);

      const staleRes = await testDraftHttp(env.app, {
        id: 'test-race-pkg',
        dryRunMount: true,
        draftHash: previewV1.draftHash,
      });
      assert.equal(staleRes.status, 409);
      const staleBody = (await staleRes.json()) as { ok: boolean; id: string; code: string; errors: string[]; warnings: string[] };
      assert.equal(staleBody.ok, false);
      assert.equal(staleBody.id, 'test-race-pkg');
      assert.equal(staleBody.code, 'draft_changed');
      assert.ok(staleBody.errors.some((e) => e.includes('刷新预览')));
      assert.deepEqual(staleBody.warnings, []);
      assert.equal(fs.existsSync(markerFile), false, 'stale test must NOT execute v2 dry-run code');

      const directStale = await env.creator.testDraft({
        id: 'test-race-pkg',
        dryRunMount: true,
        draftHash: previewV1.draftHash,
      });
      assert.equal(directStale.ok, false);
      assert.equal(directStale.code, 'draft_changed');
      assert.equal(fs.existsSync(markerFile), false);

      const freshRes = await testDraftHttp(env.app, {
        id: 'test-race-pkg',
        dryRunMount: true,
        draftHash: previewV2.draftHash,
      });
      assert.equal(freshRes.status, 200);
      const freshBody = (await freshRes.json()) as { ok: boolean; dryRunStatus?: string };
      assert.equal(freshBody.ok, true);
      assert.equal(freshBody.dryRunStatus, 'mounted');
      assert.equal(fs.existsSync(markerFile), true, 'matching draftHash should execute dry-run');

      // Omitting draftHash remains backward-compatible for manual editor drafts.
      fs.rmSync(markerFile, { force: true });
      const compatRes = await testDraftHttp(env.app, { id: 'test-race-pkg', dryRunMount: true });
      assert.equal(compatRes.status, 200);
      assert.equal(((await compatRes.json()) as { ok: boolean }).ok, true);
      assert.equal(fs.existsSync(markerFile), true);
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('#1078 standalone frontend npm dependencies during preview and install-deps', () => {
  it('downgrades missing declared frontend bare imports to warning, keeps syntax/undeclared errors hard failures, reuses matching node_modules, and validates bundle after installDeps', async () => {
    let installMode: 'valid' | 'broken' = 'valid';
    const env = makeEnv({
      runNpm: async ({ cwd }) => {
        const pkgDir = path.join(cwd, 'node_modules', 'dayjs');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dayjs', main: 'index.js', type: 'module' }));
        if (installMode === 'valid') {
          fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export default function dayjs() { return "ok"; }\n');
        } else {
          fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const notDefault = 1;\n');
        }
        const utcDir = path.join(pkgDir, 'plugin', 'utc');
        fs.mkdirSync(utcDir, { recursive: true });
        fs.writeFileSync(path.join(utcDir, 'index.js'), 'export default {};\n');
        const scopedDir = path.join(cwd, 'node_modules', '@acme', 'ui');
        fs.mkdirSync(scopedDir, { recursive: true });
        fs.writeFileSync(path.join(scopedDir, 'package.json'), JSON.stringify({ name: '@acme/ui', main: 'index.js', type: 'module' }));
        fs.writeFileSync(path.join(scopedDir, 'index.js'), 'export const badge = "ok";\n');
        return { code: 0, output: 'installed' };
      },
    });
    try {
      const depsPkg = JSON.stringify({
        name: 'fe-deps-pkg',
        type: 'module',
        dependencies: { dayjs: '^1.11.0', '@acme/ui': '^1.0.0' },
      });

      // 1. Declared missing frontend deps -> ok:true with pendingDepsClientBundle warning.
      const goodZip = zipOf([
        { path: 'plugin.json', data: manifest('fe-deps-pkg', '1.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        {
          path: 'client.tsx',
          data: [
            "import dayjs from 'dayjs';",
            "import utc from 'dayjs/plugin/utc';",
            "import { badge } from '@acme/ui';",
            'export default { apply() { void dayjs; void utc; void badge; return () => {}; } };',
          ].join('\n'),
        },
      ]);
      const impGood = await upload(env.app, goodZip);
      assert.equal(impGood.status, 200);
      const previewGood = (await impGood.json()) as {
        ok: boolean;
        draftHash: string;
        errors: string[];
        warnings: string[];
        pendingDepsClientBundle?: boolean;
      };
      assert.equal(previewGood.ok, true, JSON.stringify(previewGood));
      assert.equal(previewGood.pendingDepsClientBundle, true);
      assert.deepEqual(previewGood.errors, []);
      assert.ok(previewGood.warnings.some((w) => w.includes('dayjs') && w.includes('@acme/ui')));

      // 2. Undeclared bare import -> still hard error!
      const undeclaredZip = zipOf([
        { path: 'plugin.json', data: manifest('fe-undeclared', '1.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        {
          path: 'client.tsx',
          data: "import dayjs from 'dayjs';\nimport evil from 'not-declared';\nexport default { apply() { void dayjs; void evil; } };",
        },
      ]);
      const previewUndeclared = (await (await upload(env.app, undeclaredZip)).json()) as { ok: boolean; errors: string[] };
      assert.equal(previewUndeclared.ok, false);
      assert.ok(previewUndeclared.errors.some((e) => e.includes('not-declared')));

      // 3. Syntax error alongside declared dep -> still hard error!
      const syntaxZip = zipOf([
        { path: 'plugin.json', data: manifest('fe-syntax', '1.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        { path: 'client.tsx', data: "import dayjs from 'dayjs';\nexport default { apply( {" },
      ]);
      const previewSyntax = (await (await upload(env.app, syntaxZip)).json()) as { ok: boolean; errors: string[] };
      assert.equal(previewSyntax.ok, false);
      assert.ok(previewSyntax.errors.some((e) => /Syntax error|Client bundle failed/i.test(e)));

      // 4. Missing relative import alongside declared dep -> still hard error!
      const relZip = zipOf([
        { path: 'plugin.json', data: manifest('fe-rel', '1.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        {
          path: 'client.tsx',
          data: "import dayjs from 'dayjs';\nimport './missing';\nexport default { apply() { void dayjs; } };",
        },
      ]);
      const previewRel = (await (await upload(env.app, relZip)).json()) as { ok: boolean; errors: string[] };
      assert.equal(previewRel.ok, false);
      assert.ok(previewRel.errors.some((e) => e.includes('missing')));

      // 5. Apply + installDeps (valid) -> bundles cleanly!
      const applyRes = await apply(env.app, { id: 'fe-deps-pkg', enable: true, discardDraft: true, draftHash: previewGood.draftHash });
      assert.equal(applyRes.status, 200);
      const installed = await env.creator.installDeps('fe-deps-pkg');
      assert.equal(installed.ok, true, JSON.stringify(installed));
      assert.equal(installed.reloaded, true);
      const bundle = await env.kernel.getClientBundle('fe-deps-pkg');
      assert.ok(bundle && bundle.code.length > 0);

      // 6. Reusable live node_modules: draft v2 importing dayjs trial-bundles fully without pending flag.
      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('fe-deps-pkg', '2.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        {
          path: 'client.tsx',
          data: "import dayjs from 'dayjs';\nexport default { apply() { return dayjs(); } };",
        },
      ]);
      const previewV2 = (await (await upload(env.app, v2Zip)).json()) as {
        ok: boolean;
        clientBundleBytes?: number;
        clientBundleHash?: string;
        pendingDepsClientBundle?: boolean;
      };
      assert.equal(previewV2.ok, true);
      assert.equal(previewV2.pendingDepsClientBundle, undefined);
      assert.ok((previewV2.clientBundleBytes ?? 0) > 0);
      assert.equal(typeof previewV2.clientBundleHash, 'string');

      // 7. Post-installDeps client bundle failure surfaces honestly with structured code.
      installMode = 'broken';
      const brokenInstall = await env.creator.installDeps('fe-deps-pkg');
      assert.equal(brokenInstall.ok, false);
      assert.equal(brokenInstall.code, 'client_bundle_failed');
      assert.match(brokenInstall.error ?? '', /Client bundle failed after installing dependencies/);

      // 8. Route returns 400 (not 404) when post-installDeps client bundle error contains "not found",
      //    while genuinely missing plugins still return 404 with code 'not_found'.
      const missingPluginRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/does-not-exist/install-deps', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:3210', host: '127.0.0.1:3210', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(missingPluginRes.status, 404);
      assert.equal(((await missingPluginRes.json()) as { code: string }).code, 'not_found');

      installMode = 'valid';
      fs.rmSync(path.join(env.pluginsDir, 'fe-deps-pkg', 'client.tsx'));
      const bundleNotFoundRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/fe-deps-pkg/install-deps', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:3210', host: '127.0.0.1:3210', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(bundleNotFoundRes.status, 400);
      const bundleNotFoundBody = (await bundleNotFoundRes.json()) as { ok: boolean; code: string; error: string };
      assert.equal(bundleNotFoundBody.ok, false);
      assert.equal(bundleNotFoundBody.code, 'client_bundle_failed');
      assert.match(bundleNotFoundBody.error, /not found/i);
    } finally {
      await env.kernel.stop();
    }
  });

  it('downgrades preview only when missing package roots are absent from reusable node_modules, fails applyDraft if carried bundle fails, and recovers via installDeps', async () => {
    const env = makeEnv({
      runNpm: async ({ cwd }) => {
        const pkgDir = path.join(cwd, 'node_modules', 'dayjs');
        const utcDir = path.join(pkgDir, 'plugin', 'utc');
        fs.mkdirSync(utcDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dayjs', main: 'index.js', type: 'module' }));
        fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export default function dayjs() { return "ok"; }\n');
        fs.writeFileSync(path.join(utcDir, 'index.js'), 'export default {};\n');
        return { code: 0, output: 'installed' };
      },
    });
    try {
      const depsPkg = JSON.stringify({
        name: 'stale-nm-pkg',
        type: 'module',
        dependencies: { dayjs: '^1.11.0' },
      });
      const liveDir = path.join(env.pluginsDir, 'stale-nm-pkg');
      fs.mkdirSync(path.join(liveDir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'plugin.json'), manifest('stale-nm-pkg', '1.0.0', { clientEntry: 'client.tsx' }));
      fs.writeFileSync(path.join(liveDir, 'package.json'), depsPkg);
      fs.writeFileSync(path.join(liveDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(liveDir, 'client.tsx'), 'export default { apply() {} };');

      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('stale-nm-pkg', '2.0.0', { clientEntry: 'client.tsx' }) },
        { path: 'package.json', data: depsPkg },
        { path: 'index.ts', data: 'export default { apply() {} };' },
        {
          path: 'client.tsx',
          data: "import dayjs from 'dayjs';\nimport utc from 'dayjs/plugin/utc';\nexport default { apply() { void dayjs; void utc; } };",
        },
      ]);

      // Case A: empty live node_modules directory (dayjs package root absent) -> preview downgrades.
      const emptyNmPreview = (await (await upload(env.app, v2Zip)).json()) as {
        ok: boolean;
        draftHash: string;
        errors: string[];
        warnings: string[];
        pendingDepsClientBundle?: boolean;
      };
      assert.equal(emptyNmPreview.ok, true, JSON.stringify(emptyNmPreview));
      assert.equal(emptyNmPreview.pendingDepsClientBundle, true);
      assert.deepEqual(emptyNmPreview.errors, []);
      assert.ok(emptyNmPreview.warnings.some((w) => w.includes('node_modules') && w.includes('dayjs')));

      // Case A2: node_modules contains unrelated package only (dayjs package root still absent) -> preview downgrades.
      const unrelatedDir = path.join(liveDir, 'node_modules', 'unrelated-pkg');
      fs.mkdirSync(unrelatedDir, { recursive: true });
      fs.writeFileSync(path.join(unrelatedDir, 'package.json'), JSON.stringify({ name: 'unrelated-pkg', main: 'index.js' }));
      fs.writeFileSync(path.join(unrelatedDir, 'index.js'), 'export default 1;\n');
      const missingPkgPreview = (await (await upload(env.app, v2Zip)).json()) as {
        ok: boolean;
        draftHash: string;
        errors: string[];
        warnings: string[];
        pendingDepsClientBundle?: boolean;
      };
      assert.equal(missingPkgPreview.ok, true, JSON.stringify(missingPkgPreview));
      assert.equal(missingPkgPreview.pendingDepsClientBundle, true);
      assert.deepEqual(missingPkgPreview.errors, []);
      assert.ok(missingPkgPreview.warnings.some((w) => w.includes('node_modules') && w.includes('dayjs')));

      // Double-insurance: applyDraft carries node_modules without running npm install, so it must fail loudly
      // (code client_bundle_failed, keeping plugin for UI deps-install button) until installDeps restores dayjs.
      const applyEmptyRes = await apply(env.app, { id: 'stale-nm-pkg', enable: true, discardDraft: true, draftHash: missingPkgPreview.draftHash });
      assert.equal(applyEmptyRes.status, 400);
      const applyEmptyBody = (await applyEmptyRes.json()) as { ok: boolean; code?: string; errors?: string[]; plugin?: { hasNodeModules?: boolean } };
      assert.equal(applyEmptyBody.ok, false);
      assert.equal(applyEmptyBody.code, 'client_bundle_failed');
      assert.equal(applyEmptyBody.plugin?.hasNodeModules, true);
      assert.ok(applyEmptyBody.errors?.some((e) => e.includes('dayjs')));
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'stale-nm-pkg')), true);

      // Installing dependencies recovers cleanly and produces a valid client bundle.
      const recovered = await env.creator.installDeps('stale-nm-pkg');
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      const recoveredBundle = await env.kernel.getClientBundle('stale-nm-pkg');
      assert.ok(recoveredBundle && recoveredBundle.code.length > 0);

      // Case B: dayjs package root EXISTS in liveDir/node_modules without subpath plugin/utc -> HARD FAILURE.
      fs.rmSync(path.join(liveDir, 'node_modules', 'dayjs', 'plugin'), { recursive: true, force: true });
      const missingSubpathPreview = (await (await upload(env.app, v2Zip)).json()) as {
        ok: boolean;
        errors: string[];
        pendingDepsClientBundle?: boolean;
      };
      assert.equal(missingSubpathPreview.ok, false, JSON.stringify(missingSubpathPreview));
      assert.equal(missingSubpathPreview.pendingDepsClientBundle, undefined);
      assert.ok(missingSubpathPreview.errors.some((e) => e.includes('dayjs/plugin/utc')));

      // Case C: undeclared import or missing relative file with the same live node_modules stays hard failure.
      for (const badClient of [
        "import dayjs from 'dayjs';\nimport evil from 'not-declared';\nexport default { apply() { void dayjs; void evil; } };",
        "import dayjs from 'dayjs';\nimport './missing-local';\nexport default { apply() { void dayjs; } };",
      ]) {
        const badZip = zipOf([
          { path: 'plugin.json', data: manifest('stale-nm-pkg', '2.0.1', { clientEntry: 'client.tsx' }) },
          { path: 'package.json', data: depsPkg },
          { path: 'index.ts', data: 'export default { apply() {} };' },
          { path: 'client.tsx', data: badClient },
        ]);
        const badPreview = (await (await upload(env.app, badZip)).json()) as { ok: boolean; errors: string[] };
        assert.equal(badPreview.ok, false);
        assert.ok(badPreview.errors.length > 0);
      }
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects nonexistent/unexported subpaths and missing named exports inside installed reusable node_modules packages', async () => {
    const env = makeEnv();
    try {
      const depsPkg = JSON.stringify({
        name: 'reusable-exports-pkg',
        type: 'module',
        dependencies: { lodash: '^4.17.21', dayjs: '^1.11.0' },
      });
      const liveDir = path.join(env.pluginsDir, 'reusable-exports-pkg');
      const lodashDir = path.join(liveDir, 'node_modules', 'lodash');
      fs.mkdirSync(lodashDir, { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'plugin.json'), manifest('reusable-exports-pkg', '1.0.0', { clientEntry: 'client.ts' }));
      fs.writeFileSync(path.join(liveDir, 'package.json'), depsPkg);
      fs.writeFileSync(path.join(liveDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(liveDir, 'client.ts'), 'export default { apply() { return "live-v1"; } };');
      fs.writeFileSync(
        path.join(lodashDir, 'package.json'),
        JSON.stringify({ name: 'lodash', version: '4.17.21', type: 'module', exports: { '.': './index.js' } }),
      );
      fs.writeFileSync(path.join(lodashDir, 'index.js'), 'export default { noop() {} };\n');

      for (const bad of [
        {
          label: 'nonexistent subpath',
          code: "import x from 'lodash/nonexistent-subpath';\nexport default { apply() { return x; } };",
          expectRe: /lodash\/nonexistent-subpath/,
        },
        {
          label: 'unexported private subpath',
          code: "import x from 'lodash/private/internal';\nexport default { apply() { return x; } };",
          expectRe: /lodash\/private\/internal/,
        },
        {
          label: 'missing named export',
          code: "import { missingNamed } from 'lodash';\nexport default { apply() { return missingNamed; } };",
          expectRe: /No matching export|missingNamed/i,
        },
        {
          label: 'mixed missing pkg root + installed pkg bad subpath',
          code: "import dayjs from 'dayjs';\nimport x from 'lodash/nonexistent-subpath';\nexport default { apply() { return [dayjs, x]; } };",
          expectRe: /lodash\/nonexistent-subpath/,
        },
      ]) {
        const badZip = zipOf([
          { path: 'plugin.json', data: manifest('reusable-exports-pkg', '2.0.0', { clientEntry: 'client.ts' }) },
          { path: 'package.json', data: depsPkg },
          { path: 'index.ts', data: 'export default { apply() {} };' },
          { path: 'client.ts', data: bad.code },
        ]);
        const previewRes = await upload(env.app, badZip);
        assert.equal(previewRes.status, 200, bad.label);
        const preview = (await previewRes.json()) as {
          ok: boolean;
          draftHash: string;
          errors: string[];
          pendingDepsClientBundle?: boolean;
        };
        assert.equal(preview.ok, false, `${bad.label}: ${JSON.stringify(preview)}`);
        assert.equal(preview.pendingDepsClientBundle, undefined, bad.label);
        assert.ok(preview.errors.some((e) => bad.expectRe.test(e)), `${bad.label}: ${JSON.stringify(preview.errors)}`);

        // Direct validator check matches HTTP preview.
        const direct = await validateKernelPluginDirectory({
          dir: path.join(env.draftsDir, 'reusable-exports-pkg'),
          expectedId: 'reusable-exports-pkg',
          pluginsDir: env.pluginsDir,
          liveServices: new Set(),
        });
        assert.equal(direct.ok, false, bad.label);
        assert.equal(direct.pendingDepsClientBundle, undefined, bad.label);

        // applyDraft must also fail and leave liveDir untouched.
        const applyRes = await apply(env.app, { id: 'reusable-exports-pkg', enable: true, draftHash: preview.draftHash });
        assert.equal(applyRes.status, 400, bad.label);
        const applyBody = (await applyRes.json()) as { ok: boolean; errors?: string[] };
        assert.equal(applyBody.ok, false, bad.label);
        assert.match(fs.readFileSync(path.join(liveDir, 'client.ts'), 'utf8'), /live-v1/);
      }

      // Direct double-insurance check: even if pendingDepsClientBundle were set, bundling against carried node_modules fails.
      const bypassDir = path.join(env.draftsDir, 'reusable-exports-pkg');
      fs.writeFileSync(path.join(bypassDir, 'client.ts'), "import x from 'lodash/nonexistent-subpath';\nexport default { apply() { return x; } };");
      fs.cpSync(path.join(liveDir, 'node_modules'), path.join(bypassDir, 'node_modules'), { recursive: true });
      const bundleErr = await verifyPendingClientBundle(
        new KernelClientBundler(),
        'reusable-exports-pkg',
        bypassDir,
        {
          ok: true,
          manifest: JSON.parse(manifest('reusable-exports-pkg', '2.0.0', { clientEntry: 'client.ts' })),
          errors: [],
          warnings: [],
          pendingDepsClientBundle: true,
        },
      );
      assert.match(bundleErr ?? '', /Client bundle failed:.*lodash\/nonexistent-subpath/);
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('#1079 64-file plugin with package-lock.json round-trip', () => {
  it('exports and re-imports 64 source files plus a >256KiB root package-lock.json, and enforces limits for source files and oversized lockfiles', async () => {
    const env = makeEnv();
    try {
      const liveDir = path.join(env.pluginsDir, 'full-64');
      fs.mkdirSync(liveDir, { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'plugin.json'), manifest('full-64', '1.0.0'));
      fs.writeFileSync(path.join(liveDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(liveDir, 'package.json'), JSON.stringify({ name: 'full-64', type: 'module' }));
      for (let i = 0; i < MAX_DRAFT_FILES - 3; i += 1) {
        fs.writeFileSync(path.join(liveDir, `asset-${String(i).padStart(2, '0')}.txt`), `f${i}`);
      }
      // Lockfile intentionally larger than MAX_FILE_BYTES (256 KiB) but under MAX_LOCKFILE_BYTES (2 MiB).
      const bigLock = JSON.stringify({ name: 'full-64', lockfileVersion: 3, packages: { '': { name: 'full-64' } }, pad: 'a'.repeat(MAX_FILE_BYTES + 40_000) });
      fs.writeFileSync(path.join(liveDir, 'package-lock.json'), bigLock);

      await env.kernel.reload();

      const expRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/full-64/export');
      assert.equal(expRes.status, 200);
      const exportedZip = Buffer.from(await expRes.arrayBuffer());
      assert.equal(readZip(exportedZip).length, MAX_DRAFT_FILES + 1);

      const impRes = await upload(env.app, exportedZip);
      assert.equal(impRes.status, 200);
      const preview = (await impRes.json()) as { ok: boolean; files: string[]; draftHash: string };
      assert.equal(preview.ok, true);
      assert.equal(preview.files.length, MAX_DRAFT_FILES + 1);
      assert.ok(preview.files.includes('package-lock.json'));

      // Applying 64 source files + package-lock.json must succeed via DRAFT_COPY_OPTIONS.
      const appRes = await apply(env.app, { id: 'full-64', enable: true, discardDraft: true, draftHash: preview.draftHash });
      assert.equal(appRes.status, 200, await appRes.clone().text());
      assert.equal(fs.existsSync(path.join(liveDir, 'package-lock.json')), true);

      // 65 non-lockfile files must still be rejected on both import and export.
      fs.writeFileSync(path.join(liveDir, 'extra-65.txt'), 'boom');
      const expTooMany = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/full-64/export');
      assert.equal(expTooMany.status, 400);
      assert.equal(((await expTooMany.json()) as { code: string }).code, 'too_many_files');

      const impTooMany = await upload(
        env.app,
        zipOf([
          { path: 'plugin.json', data: manifest('too-many') },
          { path: 'index.ts', data: 'export default { apply() {} };' },
          { path: 'package-lock.json', data: '{}' },
          ...Array.from({ length: MAX_DRAFT_FILES - 1 }, (_, i) => ({ path: `e${i}.txt`, data: 'x' })),
        ]),
      );
      assert.equal(impTooMany.status, 400);
      assert.equal(((await impTooMany.json()) as { code: string }).code, 'too_many_files');

      // Oversized package-lock.json (> 2 MiB) must be rejected on both import and export.
      fs.rmSync(path.join(liveDir, 'extra-65.txt'));
      fs.writeFileSync(path.join(liveDir, 'package-lock.json'), 'b'.repeat(MAX_LOCKFILE_BYTES + 1));
      const expBigLock = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/full-64/export');
      assert.equal(expBigLock.status, 400);
      assert.equal(((await expBigLock.json()) as { code: string }).code, 'file_too_large');

      const impBigLock = await upload(
        env.app,
        zipOf([
          { path: 'plugin.json', data: manifest('big-lock') },
          { path: 'index.ts', data: 'export default { apply() {} };' },
          { path: 'package-lock.json', data: 'c'.repeat(MAX_LOCKFILE_BYTES + 1) },
        ]),
      );
      assert.equal(impBigLock.status, 400);
      assert.equal(((await impBigLock.json()) as { code: string }).code, 'file_too_large');
    } finally {
      await env.kernel.stop();
    }
  });

  it('excludes root package-lock.json from saveDraft 2 MiB source total and enforces lockfile limits identically to ZIP import', async () => {
    const env = makeEnv();
    try {
      const sourceFiles: Record<string, string> = {
        'plugin.json': manifest('save-lock-pkg', '1.0.0'),
        'index.ts': 'export default { apply() {} };',
        'package-lock.json': 'L'.repeat(Math.floor(1.5 * 1024 * 1024)),
      };
      for (let i = 0; i < 5; i += 1) {
        sourceFiles[`chunk-${i}.txt`] = 'S'.repeat(200 * 1024);
      }
      // 1.5 MiB lockfile + ~1 MiB source = ~2.5 MiB overall, must succeed.
      const created = await env.creator.saveDraft({ id: 'save-lock-pkg', files: sourceFiles, replaceAll: true });
      assert.equal(created.ok, true, JSON.stringify(created));

      // Editing a source file on the existing draft must still succeed.
      const edited = await env.creator.saveDraft({
        id: 'save-lock-pkg',
        files: { 'index.ts': 'export default { apply() { return 1; } };' },
      });
      assert.equal(edited.ok, true, JSON.stringify(edited));

      // Updating root package-lock.json within MAX_LOCKFILE_BYTES must succeed.
      const updatedLock = await env.creator.saveDraft({
        id: 'save-lock-pkg',
        files: { 'package-lock.json': 'K'.repeat(Math.floor(1.6 * 1024 * 1024)) },
      });
      assert.equal(updatedLock.ok, true, JSON.stringify(updatedLock));

      // Root package-lock.json exceeding MAX_LOCKFILE_BYTES must fail.
      await assert.rejects(
        () => env.creator.saveDraft({ id: 'save-lock-pkg', files: { 'package-lock.json': 'X'.repeat(MAX_LOCKFILE_BYTES + 1) } }),
        /lockfile size limit/i,
      );

      // Nested sub/package-lock.json is NOT exempt from MAX_FILE_BYTES.
      await assert.rejects(
        () => env.creator.saveDraft({ id: 'save-lock-pkg', files: { 'sub/package-lock.json': 'Y'.repeat(MAX_FILE_BYTES + 1) } }),
        /exceeds size limit/i,
      );

      // Source bytes exceeding 2 MiB (excluding root lockfile) must still fail.
      const overflowFiles: Record<string, string> = {};
      for (let i = 0; i < 6; i += 1) {
        overflowFiles[`over-${i}.txt`] = 'Z'.repeat(200 * 1024);
      }
      await assert.rejects(
        () => env.creator.saveDraft({ id: 'save-lock-pkg', files: overflowFiles }),
        /total size limit/i,
      );
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('#1080 hasDependencies accuracy and safeMode reload reporting', () => {
  it('distinguishes hasPackageJson vs hasDependencies on KernelPluginView', async () => {
    const env = makeEnv();
    try {
      const noDepsDir = path.join(env.pluginsDir, 'type-module-only');
      fs.mkdirSync(noDepsDir, { recursive: true });
      fs.writeFileSync(path.join(noDepsDir, 'plugin.json'), manifest('type-module-only'));
      fs.writeFileSync(path.join(noDepsDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(noDepsDir, 'package.json'), JSON.stringify({ type: 'module' }));

      const withDepsDir = path.join(env.pluginsDir, 'with-opt-dep');
      fs.mkdirSync(withDepsDir, { recursive: true });
      fs.writeFileSync(path.join(withDepsDir, 'plugin.json'), manifest('with-opt-dep'));
      fs.writeFileSync(path.join(withDepsDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(withDepsDir, 'package.json'), JSON.stringify({ type: 'module', optionalDependencies: { foo: '1.0.0' } }));

      await env.kernel.reload();

      const noDepsView = env.kernel.getPlugin('type-module-only');
      assert.equal(noDepsView?.hasPackageJson, true);
      assert.equal(noDepsView?.hasDependencies, undefined);

      const withDepsView = env.kernel.getPlugin('with-opt-dep');
      assert.equal(withDepsView?.hasPackageJson, true);
      assert.equal(withDepsView?.hasDependencies, true);
    } finally {
      await env.kernel.stop();
    }
  });

  it('reports reloaded:false and safeMode:true in safe mode for both applyDraft and installDeps', async () => {
    const env = makeEnv({
      safeMode: true,
      runNpm: async () => ({ code: 0, output: 'ok' }),
    });
    try {
      const zip = zipOf([
        { path: 'plugin.json', data: manifest('safe-pkg', '1.0.0') },
        { path: 'package.json', data: JSON.stringify({ type: 'module', dependencies: { foo: '^1.0.0' } }) },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ]);
      const imp = await upload(env.app, zip);
      const preview = (await imp.json()) as { ok: boolean; draftHash: string };
      assert.equal(preview.ok, true);

      const appRes = await apply(env.app, { id: 'safe-pkg', enable: true, discardDraft: true, draftHash: preview.draftHash });
      assert.equal(appRes.status, 200);
      const appBody = (await appRes.json()) as { ok: boolean; reloaded: boolean; safeMode?: boolean };
      assert.equal(appBody.ok, true);
      assert.equal(appBody.reloaded, false);
      assert.equal(appBody.safeMode, true);

      const depsRes = await env.creator.installDeps('safe-pkg');
      assert.equal(depsRes.ok, true);
      assert.equal(depsRes.reloaded, false);
      assert.equal(depsRes.safeMode, true);
      assert.match(depsRes.warning ?? '', /safe mode/i);
      assert.doesNotMatch(depsRes.warning ?? '', /entry was reloaded/i);
    } finally {
      await env.kernel.stop();
    }
  });
});

describe('#1104 testDraft serialization prevents TOCTOU draft swap', () => {
  it('serializes concurrent importDraftZip behind in-flight static testDraft so v1 manifest never checks v2 entry', async () => {
    const env = makeEnv();
    try {
      const v1Zip = zipOf([
        { path: 'plugin.json', data: manifest('toctou-pkg', '1.0.0') },
        { path: 'index.ts', data: 'export const notAnEntry = 1;' },
      ]);
      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('toctou-pkg', '2.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ]);

      const previewV1 = (await (await upload(env.app, v1Zip)).json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV1.ok, true);

      let enteredValidate!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { enteredValidate = resolve; });
      let releaseValidate!: () => void;
      const gatePromise = new Promise<void>((resolve) => { releaseValidate = resolve; });

      const origValidate = env.creator.validateDirectory.bind(env.creator);
      let pausedOnce = false;
      env.creator.validateDirectory = async (dir, expectedId) => {
        if (!pausedOnce) {
          pausedOnce = true;
          enteredValidate();
          await gatePromise;
        }
        return await origValidate(dir, expectedId);
      };

      const testPromise = env.creator.testDraft({
        id: 'toctou-pkg',
        dryRunMount: false,
        draftHash: previewV1.draftHash,
      });
      await enteredPromise;

      let uploadSettled = false;
      const uploadPromise = upload(env.app, v2Zip).then((res) => {
        uploadSettled = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 50));

      const diskManifest = JSON.parse(
        fs.readFileSync(path.join(env.draftsDir, 'toctou-pkg', 'plugin.json'), 'utf8'),
      ) as { version: string };
      assert.equal(uploadSettled, false, 'concurrent upload must wait for in-flight testDraft lock');
      assert.equal(diskManifest.version, '1.0.0', 'draft directory must stay at v1 during v1 testDraft');

      releaseValidate();
      const [testRes, uploadRes] = await Promise.all([testPromise, uploadPromise]);
      assert.equal(testRes.ok, false, 'v1 static test must fail on v1 missing export instead of passing on v2');
      assert.equal(testRes.manifest?.version, '1.0.0');
      assert.ok(testRes.errors.some((e) => /export/i.test(e)), JSON.stringify(testRes.errors));

      assert.equal(uploadRes.status, 200);
      const previewV2 = (await uploadRes.json()) as { ok: boolean; draftHash: string; manifest?: { version: string } };
      assert.equal(previewV2.ok, true);
      assert.equal(previewV2.manifest?.version, '2.0.0');

      const v2Test = await env.creator.testDraft({
        id: 'toctou-pkg',
        dryRunMount: false,
        draftHash: previewV2.draftHash,
      });
      assert.equal(v2Test.ok, true);
      assert.equal(v2Test.manifest?.version, '2.0.0');
    } finally {
      await env.kernel.stop();
    }
  });

  it('releases lock cleanly if validateDirectory throws and flags missing draft with code draft_changed only when draftHash is passed', async () => {
    const env = makeEnv();
    try {
      const missingWithHash = await testDraftHttp(env.app, { id: 'missing-pkg', draftHash: 'abc123' });
      assert.equal(missingWithHash.status, 409);
      const missingWithHashBody = (await missingWithHash.json()) as { ok: boolean; code?: string; errors: string[] };
      assert.equal(missingWithHashBody.ok, false);
      assert.equal(missingWithHashBody.code, 'draft_changed');
      assert.match(missingWithHashBody.errors[0] ?? '', /Draft directory not found/);

      const missingNoHash = await testDraftHttp(env.app, { id: 'missing-pkg' });
      assert.equal(missingNoHash.status, 200);
      const missingNoHashBody = (await missingNoHash.json()) as { ok: boolean; code?: string; errors: string[] };
      assert.equal(missingNoHashBody.ok, false);
      assert.equal(missingNoHashBody.code, undefined);
      assert.match(missingNoHashBody.errors[0] ?? '', /Draft directory not found/);

      const v1Zip = zipOf([
        { path: 'plugin.json', data: manifest('lock-recover-pkg', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ]);
      const v2Zip = zipOf([
        { path: 'plugin.json', data: manifest('lock-recover-pkg', '2.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ]);
      const previewV1 = (await (await upload(env.app, v1Zip)).json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV1.ok, true);

      let enteredValidate!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { enteredValidate = resolve; });
      let releaseValidate!: () => void;
      const gatePromise = new Promise<void>((resolve) => { releaseValidate = resolve; });

      const origValidate = env.creator.validateDirectory.bind(env.creator);
      let throwOnce = true;
      env.creator.validateDirectory = async (dir, expectedId) => {
        if (throwOnce) {
          throwOnce = false;
          enteredValidate();
          await gatePromise;
          throw new Error('simulated validation failure');
        }
        return await origValidate(dir, expectedId);
      };

      const failingTest = env.creator.testDraft({ id: 'lock-recover-pkg', dryRunMount: false, draftHash: previewV1.draftHash });
      await enteredPromise;
      const queuedUpload = upload(env.app, v2Zip);
      await new Promise((r) => setTimeout(r, 30));
      releaseValidate();

      await assert.rejects(() => failingTest, /simulated validation failure/);
      const uploadRes = await queuedUpload;
      assert.equal(uploadRes.status, 200);
      const previewV2 = (await uploadRes.json()) as { ok: boolean; draftHash: string };
      assert.equal(previewV2.ok, true);

      const okRes = await env.creator.testDraft({ id: 'lock-recover-pkg', dryRunMount: false, draftHash: previewV2.draftHash });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.manifest?.version, '2.0.0');
    } finally {
      await env.kernel.stop();
    }
  });
});
