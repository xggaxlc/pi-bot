import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import {
  MAX_DRAFT_FILES,
  MAX_FILE_BYTES,
  MAX_PLUGIN_ZIP_BYTES,
  MAX_TOTAL_DRAFT_BYTES,
} from '../src/kernel/creator/creator-package.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { createZip, readZip } from '../src/util/zip.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(options: { safeMode?: boolean; withBuiltin?: boolean } = {}) {
  const root = makeTempDir('pi-bot-kpkg-');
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
    fs.writeFileSync(
      path.join(bDir, 'plugin.json'),
      JSON.stringify({ id: 'builtin-pkg', name: 'Builtin Pkg', version: '1.0.0', description: 'Built in', entry: 'index.ts' }),
    );
    fs.writeFileSync(path.join(bDir, 'index.ts'), 'export default { apply() {} };');
  }

  let tick = Date.UTC(2026, 11, 26, 8, 0, 0);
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
    now: () => (tick += 1000),
  });
  const app = new Hono();
  app.use('*', writeGuard());
  registerKernelPlugins(app, { kernel, kernelCreator: creator });
  return { root, pluginsDir, builtinPluginsDir, draftsDir, backupsDir, kernel, creator, app };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

function replaceZipEntryName(zip: Buffer, fromName: string, toName: string): Buffer {
  assert.equal(Buffer.byteLength(fromName), Buffer.byteLength(toName));
  const out = Buffer.from(zip);
  const eocd = out.length - 22;
  let cursor = out.readUInt32LE(eocd + 16);
  const end = cursor + out.readUInt32LE(eocd + 12);
  while (cursor < end) {
    const nameLen = out.readUInt16LE(cursor + 28);
    const extraLen = out.readUInt16LE(cursor + 30);
    const commentLen = out.readUInt16LE(cursor + 32);
    const nameBuf = out.subarray(cursor + 46, cursor + 46 + nameLen);
    if (nameBuf.toString('utf8') === fromName) {
      const localOffset = out.readUInt32LE(cursor + 42);
      out.write(toName, cursor + 46, 'utf8');
      out.write(toName, localOffset + 30, 'utf8');
      return out;
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`entry ${fromName} not found in zip`);
}

function zipOf(entries: Array<{ path: string; data: string | Buffer }>): Buffer {
  return createZip(entries);
}

async function upload(
  app: Hono,
  zip: Buffer,
  options: { field?: string; contentType?: string; headers?: Record<string, string> } = {},
) {
  const form = new FormData();
  if (options.field !== null) {
    const key = options.field ?? 'file';
    form.append(key, new Blob([new Uint8Array(zip)], { type: options.contentType ?? 'application/zip' }), 'plugin.zip');
  }
  return await app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
    method: 'POST',
    body: form,
    ...(options.headers ? { headers: options.headers } : {}),
  });
}

function draftFile(env: ReturnType<typeof makeEnv>, id: string, rel: string): Buffer {
  return fs.readFileSync(path.join(env.draftsDir, id, rel));
}

function listAllFilesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listAllFilesUnder(full).map((p) => path.join(e.name, p)));
    else out.push(e.name);
  }
  return out;
}

describe('kernel plugin zip import/export', () => {
  it('imports root-layout zip with binary asset, zero execution, and applies with byte-identical round trip', async () => {
    const env = makeEnv();
    try {
      await env.kernel.start();
      const sentinel = path.join(env.root, 'should-never-execute.flag');
      const bin = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x80, 0xfe, 0x01]);
      const code = `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(sentinel)}, 'executed');\nexport default { apply() {} };\n`;
      // Manifest declares client.tsx so client pre-bundling is also exercised on import.
      const zipWithClient = zipOf([
        { path: 'plugin.json', data: manifest('pkg-root', '1.2.3', { clientEntry: 'client.tsx' }) },
        { path: 'index.ts', data: code },
        { path: 'assets/icon.png', data: bin },
        { path: 'client.tsx', data: 'export default { apply() { return () => {}; } };\n' },
      ]);

      const res = await upload(env.app, zipWithClient);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true, JSON.stringify(body.errors));
      assert.equal(body.draftSaved, true);
      assert.equal(body.id, 'pkg-root');
      assert.equal(body.alreadyInstalled, false);
      assert.equal(fs.existsSync(sentinel), false, 'import must never execute plugin code');
      assert.deepEqual(draftFile(env, 'pkg-root', 'assets/icon.png'), bin);

      const draftDir = path.join(env.draftsDir, 'pkg-root');
      const applied = await env.creator.applyDraft({ id: 'pkg-root', enable: true, discardDraft: true });
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
      const liveDir = path.join(env.pluginsDir, 'pkg-root');
      assert.deepEqual(fs.readFileSync(path.join(liveDir, 'assets/icon.png')), bin);
      assert.equal(fs.readFileSync(path.join(liveDir, 'index.ts'), 'utf8'), code);
      assert.equal(fs.existsSync(draftDir), false, 'discardDraft removes draft on success');

      // Export live plugin and re-import -> round-trip byte identity.
      const exp = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/pkg-root/export');
      assert.equal(exp.status, 200);
      assert.equal(exp.headers.get('content-type'), 'application/zip');
      assert.match(exp.headers.get('content-disposition') ?? '', /attachment; filename="pkg-root-1\.2\.3\.zip"/);
      assert.equal(exp.headers.get('cache-control'), 'no-store');
      const exportedBuf = Buffer.from(await exp.arrayBuffer());
      const entries = readZip(exportedBuf);
      assert.deepEqual(
        entries.map((e) => e.path).sort(),
        ['assets/icon.png', 'client.tsx', 'index.ts', 'plugin.json'],
      );
      assert.deepEqual(entries.find((e) => e.path === 'assets/icon.png')!.data, bin);

      const reimport = await upload(env.app, exportedBuf);
      assert.equal(reimport.status, 200);
      const reBody = (await reimport.json()) as Record<string, unknown>;
      assert.equal(reBody.ok, true);
      assert.equal(reBody.alreadyInstalled, true);
      assert.equal(reBody.installedVersion, '1.2.3');
      assert.deepEqual(draftFile(env, 'pkg-root', 'assets/icon.png'), bin);
    } finally {
      await env.kernel.stop();
    }
  });

  it('unwraps a single outer folder, strips junk files, ignores node_modules/.git with warnings, and surfaces package.json deps', async () => {
    const env = makeEnv();
    try {
      const zip = zipOf([
        { path: 'outer-pkg/', data: '' },
        { path: 'outer-pkg/plugin.json', data: manifest('wrapped-pkg') },
        { path: 'outer-pkg/index.ts', data: 'export default { apply() {} };\n' },
        { path: 'outer-pkg/.DS_Store', data: 'junk' },
        { path: 'outer-pkg/docs/Thumbs.db', data: 'junk' },
        { path: '__MACOSX/outer-pkg/._plugin.json', data: 'junk' },
        { path: 'node_modules/left-pad/index.js', data: 'module.exports = 1;' },
        { path: '.git/config', data: '[core]' },
        { path: 'outer-pkg/package.json', data: JSON.stringify({ name: 'wrapped-pkg', version: '1.0.0', dependencies: { zod: '^3.0.0' } }) },
      ]);
      const res = await upload(env.app, zip);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; warnings: string[]; dependencies?: Record<string, string>; hasDependencies: boolean };
      assert.equal(body.ok, true);
      assert.ok(body.warnings.some((w) => w.includes('node_modules') || w.includes('.git')));
      assert.deepEqual(body.dependencies, { zod: '^3.0.0' });
      assert.equal(body.hasDependencies, true);
      assert.deepEqual(listAllFilesUnder(path.join(env.draftsDir, 'wrapped-pkg')).sort(), [
        'index.ts',
        'package.json',
        'plugin.json',
      ]);
    } finally {
      await env.kernel.stop();
    }
  });

  it('unwraps single outer folder that itself contains top-level node_modules/.git', async () => {
    const env = makeEnv();
    try {
      const zip = zipOf([
        { path: 'my-folder/plugin.json', data: manifest('inner-pkg') },
        { path: 'my-folder/index.ts', data: 'export default { apply() {} };\n' },
        { path: 'my-folder/node_modules/dep/index.js', data: 'x' },
        { path: 'my-folder/.git/HEAD', data: 'ref' },
      ]);
      const res = await upload(env.app, zip);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; warnings: string[] };
      assert.equal(body.ok, true);
      assert.ok(body.warnings.some((w) => w.includes('node_modules')));
      assert.deepEqual(listAllFilesUnder(path.join(env.draftsDir, 'inner-pkg')).sort(), ['index.ts', 'plugin.json']);
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects missing plugin.json, ambiguous wrapper layouts, extra root files, and bad manifest without touching old draft', async () => {
    const env = makeEnv();
    try {
      // Seed a valid draft first.
      const good = await upload(env.app, zipOf([
        { path: 'plugin.json', data: manifest('keep-draft', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} }; // v1' },
      ]));
      assert.equal(good.status, 200);
      const beforeManifest = draftFile(env, 'keep-draft', 'plugin.json').toString('utf8');

      const cases: Array<{ label: string; entries: Array<{ path: string; data: string | Buffer }>; code?: string }> = [
        {
          label: 'missing plugin.json',
          entries: [{ path: 'index.ts', data: 'export default {};' }],
        },
        {
          label: 'two wrapper directories',
          entries: [
            { path: 'a/plugin.json', data: manifest('keep-draft') },
            { path: 'b/plugin.json', data: manifest('other-pkg') },
          ],
        },
        {
          label: 'wrapper plus stray root file',
          entries: [
            { path: 'a/plugin.json', data: manifest('keep-draft') },
            { path: 'readme.txt', data: 'stray' },
          ],
        },
        {
          label: 'wrapper plus sibling directory',
          entries: [
            { path: 'pkg/plugin.json', data: manifest('keep-draft') },
            { path: 'other/file.txt', data: 'sibling' },
          ],
        },
        {
          label: 'broken json',
          entries: [
            { path: 'plugin.json', data: '{ not json' },
            { path: 'index.ts', data: 'export default {};' },
          ],
        },
        {
          label: 'invalid id',
          entries: [{ path: 'plugin.json', data: manifest('Bad_ID') }],
        },
        {
          label: 'missing entry in manifest',
          entries: [{ path: 'plugin.json', data: JSON.stringify({ id: 'keep-draft', name: 'x', version: '1', description: 'd' }) }],
        },
      ];

      for (const c of cases) {
        const res = await upload(env.app, zipOf(c.entries));
        assert.equal(res.status, 400, `${c.label}: expected 400, got ${res.status}`);
        const body = (await res.json()) as { ok: boolean; code: string; error: string };
        assert.equal(body.ok, false, c.label);
        assert.equal(body.code, 'invalid_plugin_package', `${c.label}: ${body.code}`);
        assert.ok(typeof body.error === 'string' && body.error.length > 0);
        assert.equal(draftFile(env, 'keep-draft', 'plugin.json').toString('utf8'), beforeManifest, c.label);
      }
      assert.deepEqual(fs.readdirSync(env.draftsDir).sort(), ['keep-draft']);
    } finally {
      await env.kernel.stop();
    }
  });

  it('blocks path traversal (../evil and absolute paths) with zero writes outside draft dir', async () => {
    const env = makeEnv();
    try {
      for (const evilPath of ['../evil.txt', 'a/../../evil2.txt', '/tmp/evil-abs.txt']) {
        // Build a raw zip manually with traversal path so readZip sees raw entry names.
        const placeholder = 'x'.repeat(evilPath.length);
        const rawZip = zipOf([{ path: 'plugin.json', data: manifest('trav-pkg') }, { path: placeholder, data: 'owned' }]);
        const zip = replaceZipEntryName(rawZip, placeholder, evilPath);
        const res = await upload(env.app, zip);
        assert.equal(res.status, 400, evilPath);
        const body = (await res.json()) as { code: string };
        assert.equal(body.code, 'invalid_plugin_package');
      }
      assert.equal(fs.existsSync(path.join(env.root, 'evil.txt')), false);
      assert.equal(fs.existsSync(path.join(os.tmpdir(), 'evil2.txt')), false);
      assert.equal(fs.existsSync('/tmp/evil-abs.txt'), false);
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'trav-pkg')), false);
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects symlink entries inside zip', async () => {
    const env = makeEnv();
    try {
      const base = zipOf([
        { path: 'plugin.json', data: manifest('sym-pkg') },
        { path: 'link.ts', data: 'hello' },
      ]);
      // Flip external attributes of second entry to S_IFLNK (0o120777 << 16) with host OS = Unix (3).
      const eocd = base.length - 22;
      const cdOffset = base.readUInt32LE(eocd + 16);
      const nameLen1 = base.readUInt16LE(cdOffset + 28);
      const extraLen1 = base.readUInt16LE(cdOffset + 30);
      const commentLen1 = base.readUInt16LE(cdOffset + 32);
      const cd2 = cdOffset + 46 + nameLen1 + extraLen1 + commentLen1;
      assert.equal(base.readUInt32LE(cd2), 0x02014b50);
      base.writeUInt16LE(3 << 8 | 20, cd2 + 4);
      base.writeUInt32LE((0o120777 << 16) >>> 0, cd2 + 38);
      const res = await upload(env.app, base);
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { code: string }).code, 'invalid_plugin_package');
    } finally {
      await env.kernel.stop();
    }
  });

  it('rejects builtin plugin id with builtin_protected on import and export without touching builtin files', async () => {
    const env = makeEnv({ withBuiltin: true });
    try {
      await env.kernel.start();
      const bDir = path.join(env.builtinPluginsDir, 'builtin-pkg');
      const origContent = fs.readFileSync(path.join(bDir, 'index.ts'), 'utf8');
      const res = await upload(env.app, zipOf([
        { path: 'plugin.json', data: manifest('builtin-pkg', '9.9.9') },
        { path: 'index.ts', data: 'export default { apply() { throw new Error("hijack"); } };' },
      ]));
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code: string; error: string };
      assert.equal(body.code, 'builtin_protected');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'builtin-pkg')), false);
      assert.equal(fs.existsSync(path.join(env.pluginsDir, 'builtin-pkg')), false);
      assert.equal(fs.readFileSync(path.join(bDir, 'index.ts'), 'utf8'), origContent);

      const exp = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/builtin-pkg/export');
      assert.equal(exp.status, 400);
      assert.equal(((await exp.json()) as { code: string }).code, 'builtin_protected');
    } finally {
      await env.kernel.stop();
    }
  });

  it('enforces draft count (64), single file (256 KiB), total (2 MiB), zip (4 MiB), and multipart frame limits', async () => {
    const env = makeEnv();
    try {
      // 1. >64 files (66 files + plugin.json = 67, within readZip's 512 entry budget)
      const many = [{ path: 'plugin.json', data: manifest('too-many') }];
      for (let i = 0; i < MAX_DRAFT_FILES + 2; i += 1) many.push({ path: `f${i}.txt`, data: 'x' });
      const r1 = await upload(env.app, zipOf(many));
      assert.equal(r1.status, 400);
      assert.equal(((await r1.json()) as { code: string }).code, 'too_many_files');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'too-many')), false);

      // 2. Single file > 256 KiB (use incompressible bytes)
      const bigBuf = Buffer.alloc(MAX_FILE_BYTES + 1024, 0);
      for (let i = 0; i < bigBuf.length; i += 1) bigBuf[i] = (i * 31 + (i >>> 3)) & 0xff;
      const r2 = await upload(env.app, zipOf([
        { path: 'plugin.json', data: manifest('too-big-file') },
        { path: 'big.bin', data: bigBuf },
      ]));
      assert.equal(r2.status, 400);
      assert.equal(((await r2.json()) as { code: string }).code, 'file_too_large');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'too-big-file')), false);

      // 3. Total source > 2 MiB (9 files, each < 256 KiB, sum > MAX_TOTAL_DRAFT_BYTES and well under 8 MiB)
      const chunkBytes = Math.ceil((MAX_TOTAL_DRAFT_BYTES + 4096) / 9);
      const totalFiles: Array<{ path: string; data: string | Buffer }> = [{ path: 'plugin.json', data: manifest('too-big-total') }];
      for (let n = 0; n < 9; n += 1) {
        const b = Buffer.alloc(chunkBytes);
        for (let i = 0; i < b.length; i += 1) b[i] = (i * 131 + n * 17 + (i >>> 5)) & 0xff;
        totalFiles.push({ path: `chunk${n}.bin`, data: b });
      }
      const r3 = await upload(env.app, zipOf(totalFiles));
      assert.equal(r3.status, 400);
      assert.equal(((await r3.json()) as { code: string }).code, 'package_too_large');
      assert.equal(fs.existsSync(path.join(env.draftsDir, 'too-big-total')), false);

      // 4. Content-Length over 4 MiB + 64 KiB slack -> 413 without reading multipart
      const r4 = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=xx', 'content-length': String(MAX_PLUGIN_ZIP_BYTES + 128 * 1024) },
        body: '--xx--\r\n',
      });
      assert.equal(r4.status, 413);
      assert.equal(((await r4.json()) as { code: string }).code, 'zip_too_large');

      // 5. Multipart body with file > 4 MiB -> 413
      const huge = new Uint8Array(MAX_PLUGIN_ZIP_BYTES + 1024);
      const fd = new FormData();
      fd.append('file', new Blob([huge], { type: 'application/zip' }), 'huge.zip');
      const r5 = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', { method: 'POST', body: fd });
      assert.equal(r5.status, 413);

      // 6. Missing `file` field -> 400 bad_request
      const r6 = await upload(env.app, Buffer.from('x'), { field: 'other' });
      assert.equal(r6.status, 400);
      assert.equal(((await r6.json()) as { code: string }).code, 'bad_request');

      // 7. Non-zip bytes in file -> 400 JSON, never 500 HTML
      const r7 = await upload(env.app, Buffer.from('this is not a zip file at all'));
      assert.equal(r7.status, 400);
      assert.equal(r7.headers.get('content-type')?.includes('application/json'), true);
      assert.equal(((await r7.json()) as { ok: boolean }).ok, false);
    } finally {
      await env.kernel.stop();
    }
  });

  it('saves invalid syntax draft with HTTP 200 ok:false draftSaved:true, and applyDraft refuses without replacing live', async () => {
    const env = makeEnv();
    try {
      await env.kernel.start();
      // Install v1 valid live first.
      const v1 = await upload(env.app, zipOf([
        { path: 'plugin.json', data: manifest('syntax-live', '1.0.0') },
        { path: 'index.ts', data: 'export default { apply() {} }; // good v1' },
      ]));
      assert.equal(v1.status, 200);
      const apply1 = await env.creator.applyDraft({ id: 'syntax-live', enable: true });
      assert.equal(apply1.ok, true);

      // Upload broken v2
      const bad = await upload(env.app, zipOf([
        { path: 'plugin.json', data: manifest('syntax-live', '2.0.0') },
        { path: 'index.ts', data: 'export default { apply( { broken' },
      ]));
      assert.equal(bad.status, 200);
      const badBody = (await bad.json()) as { ok: boolean; draftSaved: boolean; errors: string[]; alreadyInstalled: boolean };
      assert.equal(badBody.ok, false);
      assert.equal(badBody.draftSaved, true);
      assert.equal(badBody.alreadyInstalled, true);
      assert.ok(badBody.errors.length > 0);

      // creator/apply route returns HTTP 400 with errors array and does not replace live.
      const applyRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/creator/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'syntax-live', enable: true, discardDraft: true }),
      });
      assert.equal(applyRes.status, 400);
      const applyBody = (await applyRes.json()) as { ok: boolean; errors?: string[] };
      assert.equal(applyBody.ok, false);
      assert.ok((applyBody.errors ?? []).length > 0);

      const liveCode = fs.readFileSync(path.join(env.pluginsDir, 'syntax-live', 'index.ts'), 'utf8');
      assert.match(liveCode, /good v1/);
      assert.equal(fs.readFileSync(path.join(env.draftsDir, 'syntax-live', 'index.ts'), 'utf8'), 'export default { apply( { broken');
    } finally {
      await env.kernel.stop();
    }
  });

  it('export handles 404 unknown id, 400 invalid id, skips node_modules/.git, and refuses symlinks', async () => {
    const env = makeEnv();
    try {
      const nf = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/does-not-exist/export');
      assert.equal(nf.status, 404);
      assert.equal(((await nf.json()) as { code: string }).code, 'not_found');

      const badId = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/BAD_ID/export');
      assert.equal(badId.status, 400);
      assert.equal(((await badId.json()) as { code: string }).code, 'invalid_id');

      const liveDir = path.join(env.pluginsDir, 'exp-pkg');
      fs.mkdirSync(path.join(liveDir, 'node_modules', 'foo'), { recursive: true });
      fs.mkdirSync(path.join(liveDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'plugin.json'), manifest('exp-pkg', '2.1.0"evil\r\nname'));
      fs.writeFileSync(path.join(liveDir, 'index.ts'), 'export default { apply() {} };');
      fs.writeFileSync(path.join(liveDir, 'node_modules', 'foo', 'index.js'), 'nm');
      fs.writeFileSync(path.join(liveDir, '.git', 'HEAD'), 'ref');

      const ok = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/exp-pkg/export');
      assert.equal(ok.status, 200);
      const cd = ok.headers.get('content-disposition') ?? '';
      assert.match(cd, /^attachment; filename="exp-pkg-[A-Za-z0-9._-]+\.zip"$/);
      const names = readZip(Buffer.from(await ok.arrayBuffer())).map((e) => e.path).sort();
      assert.deepEqual(names, ['index.ts', 'plugin.json']);

      // Symlink inside plugin dir -> refuse export rather than dereference host files.
      const secret = path.join(env.root, 'secret.txt');
      fs.writeFileSync(secret, 'SECRET-HOST-CONTENT');
      fs.symlinkSync(secret, path.join(liveDir, 'leak.txt'));
      const sym = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/exp-pkg/export');
      assert.equal(sym.status, 400);
      assert.equal(((await sym.json()) as { code: string }).code, 'symlink_forbidden');
    } finally {
      await env.kernel.stop();
    }
  });

  it('write-guard integration: multipart only on POST /api/kernel-plugins/import, cross-origin 403, other routes 415', async () => {
    const env = makeEnv();
    try {
      const form = new FormData();
      form.append('file', new Blob([zipOf([
        { path: 'plugin.json', data: manifest('wg-pkg') },
        { path: 'index.ts', data: 'export default { apply() {} };' },
      ])], { type: 'application/zip' }), 'plugin.zip');

      const sameOrigin = { origin: 'http://127.0.0.1:3210', host: '127.0.0.1:3210' };
      const ok = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
        method: 'POST',
        headers: sameOrigin,
        body: form,
      });
      assert.equal(ok.status, 200, `expected writeGuard to pass multipart through, got ${ok.status}`);

      // PUT on same path with multipart is still 415 (only POST registered).
      const putRes = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
        method: 'PUT',
        headers: sameOrigin,
        body: new FormData(),
      });
      assert.equal(putRes.status, 415);

      // Other routes still reject multipart with 415.
      const creatorSaveMp = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/creator/save', {
        method: 'POST',
        headers: sameOrigin,
        body: new FormData(),
      });
      assert.equal(creatorSaveMp.status, 415);

      // Subpath or lookalike path is NOT matched by exact regex.
      const subPath = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import/extra', {
        method: 'POST',
        headers: sameOrigin,
        body: new FormData(),
      });
      assert.equal(subPath.status, 415);

      // Cross-origin multipart on the import route is still 403 before route handling.
      const evil = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', {
        method: 'POST',
        headers: { ...sameOrigin, origin: 'https://evil.example' },
        body: new FormData(),
      });
      assert.equal(evil.status, 403);
      assert.equal(((await evil.json()) as { code: string }).code, 'forbidden_origin');
    } finally {
      await env.kernel.stop();
    }
  });
});
