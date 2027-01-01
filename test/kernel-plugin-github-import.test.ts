import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import {
  MAX_GITHUB_ARCHIVE_BYTES,
  fetchGitHubPluginArchive,
  parseGitHubPluginUrl,
  parseGitUploadPackRefs,
  resolveGitHubTarget,
} from '../src/kernel/creator/creator-github.js';
import { MAX_FILE_BYTES } from '../src/kernel/creator/creator-package.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { createZip, readZip } from '../src/util/zip.js';

const tempDirs: string[] = [];

const SHA_MAIN = '1111111111111111111111111111111111111111';
const SHA_FEAT = '2222222222222222222222222222222222222222';
const SHA_TAG_OBJ = '3333333333333333333333333333333333333333';
const SHA_TAG_COMMIT = '4444444444444444444444444444444444444444';
const SHA_PINNED = '5555555555555555555555555555555555555555';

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

function buildRefsAdvertisement(options: {
  defaultBranch?: string;
  headSha?: string;
  branches?: Record<string, string>;
  tags?: Array<{ name: string; sha: string; peeledSha?: string }>;
} = {}): Buffer {
  const defaultBranch = options.defaultBranch ?? 'main';
  const headSha = options.headSha ?? options.branches?.[defaultBranch] ?? SHA_MAIN;
  const branches = options.branches ?? { main: SHA_MAIN };
  const parts: Buffer[] = [
    pkt('# service=git-upload-pack\n'),
    Buffer.from('0000', 'ascii'),
    pkt(`${headSha} HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/${defaultBranch} agent=git/test\n`),
  ];
  for (const [name, sha] of Object.entries(branches)) {
    parts.push(pkt(`${sha} refs/heads/${name}\n`));
  }
  for (const tag of options.tags ?? []) {
    parts.push(pkt(`${tag.sha} refs/tags/${tag.name}\n`));
    if (tag.peeledSha) {
      parts.push(pkt(`${tag.peeledSha} refs/tags/${tag.name}^{}\n`));
    }
  }
  parts.push(Buffer.from('0000', 'ascii'));
  return Buffer.concat(parts);
}

function manifest(id: string, version = '1.0.0'): string {
  return JSON.stringify({
    id,
    name: `Name ${id}`,
    version,
    description: `Description for ${id}`,
    entry: 'index.ts',
  });
}

function pluginZip(wrapper: string, entries: Array<{ path: string; data: string | Buffer }>): Buffer {
  return createZip(entries.map((entry) => ({ path: `${wrapper}/${entry.path}`, data: entry.data })));
}

function markEntrySymlink(zip: Buffer, targetPath: string): Buffer {
  const out = Buffer.from(zip);
  const eocd = out.length - 22;
  let cursor = out.readUInt32LE(eocd + 16);
  const end = cursor + out.readUInt32LE(eocd + 12);
  while (cursor < end) {
    assert.equal(out.readUInt32LE(cursor), 0x02014b50);
    const nameLen = out.readUInt16LE(cursor + 28);
    const extraLen = out.readUInt16LE(cursor + 30);
    const commentLen = out.readUInt16LE(cursor + 32);
    const name = out.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (name === targetPath) {
      out.writeUInt16LE((3 << 8) | 20, cursor + 4);
      out.writeUInt32LE((0o120777 << 16) >>> 0, cursor + 38);
      return out;
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`entry ${targetPath} not found`);
}

function makeEnv(options: {
  githubFetch: typeof fetch;
  githubTimeoutMs?: number;
  withBuiltin?: boolean;
}) {
  const root = makeTempDir('pi-bot-gh-');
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
    fs.writeFileSync(path.join(bDir, 'plugin.json'), manifest('builtin-pkg', '1.0.0'));
    fs.writeFileSync(path.join(bDir, 'index.ts'), 'export default { apply() {} };');
  }

  let tick = Date.UTC(2026, 11, 30, 8, 0, 0);
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir,
    dataDir,
    dbFile,
    safeMode: false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    githubFetch: options.githubFetch,
    githubTimeoutMs: options.githubTimeoutMs,
    now: () => (tick += 1000),
  });
  const app = new Hono();
  app.use('*', writeGuard());
  registerKernelPlugins(app, { kernel, kernelCreator: creator });
  return { root, pluginsDir, draftsDir, kernel, creator, app };
}

async function postImportGitHub(
  app: Hono,
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await app.request('http://127.0.0.1:3210/api/kernel-plugins/import-github', {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:3210',
      host: '127.0.0.1:3210',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ url }),
  });
}

describe('GitHub URL parsing and ref resolution', () => {
  it('accepts supported GitHub URL shapes and strips .git and trailing slashes', () => {
    assert.deepEqual(parseGitHubPluginUrl('https://github.com/acme/demo'), { owner: 'acme', repo: 'demo' });
    assert.deepEqual(parseGitHubPluginUrl('https://github.com/acme/demo/'), { owner: 'acme', repo: 'demo' });
    assert.deepEqual(parseGitHubPluginUrl('https://github.com/acme/demo.git'), { owner: 'acme', repo: 'demo' });
    assert.deepEqual(parseGitHubPluginUrl('https://github.com/acme/demo.git/'), { owner: 'acme', repo: 'demo' });
    assert.deepEqual(parseGitHubPluginUrl('https://github.com/acme/demo/tree/feat/v2/plugins/my-ext/'), {
      owner: 'acme',
      repo: 'demo',
      treeSegments: ['feat', 'v2', 'plugins', 'my-ext'],
    });
    assert.deepEqual(parseGitHubPluginUrl(`https://github.com/acme/demo/tree/${SHA_PINNED}`), {
      owner: 'acme',
      repo: 'demo',
      treeSegments: [SHA_PINNED],
    });
  });

  it('rejects non-GitHub hosts, http, credentials, query strings, traversal, and unsupported page types', () => {
    const invalidUrls = [
      '',
      'not a url',
      'http://github.com/acme/demo',
      'https://gitlab.com/acme/demo',
      'https://github.com.evil.example/acme/demo',
      'https://user:pass@github.com/acme/demo',
      'https://github.com:8443/acme/demo',
      'https://github.com/acme/demo?tab=readme',
      'https://github.com/acme',
      'https://github.com/acme/demo/blob/main/plugin.json',
      'https://github.com/acme/demo/releases/tag/v1.0.0',
      'https://github.com/acme/demo/archive/main.zip',
      'https://github.com/acme/demo/tree',
      'https://github.com/acme/demo/tree/',
      'https://github.com/acme/demo/tree/main/../other',
      'https://github.com/acme/demo/tree/main/plugin%2Fsub',
      'https://github.com/acme/demo/tree/main//sub',
    ];
    for (const url of invalidUrls) {
      assert.throws(
        () => parseGitHubPluginUrl(url),
        (err: unknown) => {
          assert.equal((err as { status?: number }).status, 400, url);
          assert.equal((err as { code?: string }).code, 'invalid_github_url', url);
          return true;
        },
        `should reject ${url}`,
      );
    }
  });

  it('parses pkt-line refs, prefers peeled ^{} for annotated tags, and matches slash branches by longest prefix', () => {
    const refs = parseGitUploadPackRefs(
      buildRefsAdvertisement({
        defaultBranch: 'trunk',
        branches: {
          trunk: SHA_MAIN,
          feat: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          'feat/v2': SHA_FEAT,
        },
        tags: [{ name: 'v1.0.0', sha: SHA_TAG_OBJ, peeledSha: SHA_TAG_COMMIT }],
      }),
    );

    assert.deepEqual(resolveGitHubTarget(undefined, refs), { ref: 'trunk', commit: SHA_MAIN });
    assert.deepEqual(resolveGitHubTarget(['feat', 'v2', 'plugins', 'demo'], refs), {
      ref: 'feat/v2',
      commit: SHA_FEAT,
      subdir: 'plugins/demo',
    });
    assert.deepEqual(resolveGitHubTarget(['v1.0.0', 'sub'], refs), {
      ref: 'v1.0.0',
      commit: SHA_TAG_COMMIT,
      subdir: 'sub',
    });
    assert.deepEqual(resolveGitHubTarget([SHA_PINNED.toUpperCase(), 'pkg'], refs), {
      ref: SHA_PINNED,
      commit: SHA_PINNED,
      subdir: 'pkg',
    });
    assert.throws(
      () => resolveGitHubTarget(['no-such-branch'], refs),
      (err: unknown) => (err as { code?: string }).code === 'github_ref_not_found',
    );
  });
});

describe('readZip entryFilter compatibility', () => {
  it('preserves default behavior when entryFilter is omitted and skips filtered entries before symlink/size checks', () => {
    const base = createZip([
      { path: 'wrap/other/link.ts', data: 'target' },
      { path: 'wrap/other/big.bin', data: Buffer.alloc(1024, 0x41) },
      { path: 'wrap/plugin/plugin.json', data: manifest('filter-ok') },
    ]);
    const withOutsideSymlink = markEntrySymlink(base, 'wrap/other/link.ts');

    assert.throws(() => readZip(withOutsideSymlink, { maxEntryBytes: 256 }), /符号链接/);

    const filtered = readZip(withOutsideSymlink, {
      maxEntryBytes: 256,
      maxEntries: 1,
      entryFilter: (p) => p.startsWith('wrap/plugin/'),
    });
    assert.deepEqual(filtered.map((e) => e.path), ['wrap/plugin/plugin.json']);
  });
});

describe('POST /api/kernel-plugins/import-github', () => {
  it('imports root and subdir plugins using reconstructed URLs with no credentials and returns source metadata', async () => {
    const seenRequests: Array<{ url: string; init?: RequestInit }> = [];
    const rootZip = pluginZip(`demo-${SHA_MAIN}`, [
      { path: 'plugin.json', data: manifest('gh-root', '1.2.0') },
      { path: 'index.ts', data: 'export default { apply() {} };\n' },
    ]);
    const subdirEntries: Array<{ path: string; data: string | Buffer }> = [
      { path: 'plugins/gh-sub/plugin.json', data: manifest('gh-sub', '2.0.0') },
      { path: 'plugins/gh-sub/index.ts', data: 'export default { apply() {} };\n' },
      // Large file + symlink + >512 files outside the target subdirectory must NOT cause failure.
      { path: 'assets/huge-outside.bin', data: Buffer.alloc(MAX_FILE_BYTES * 2, 0x7a) },
      { path: 'outside-link.ts', data: '/etc/passwd' },
    ];
    for (let i = 0; i < 530; i += 1) {
      subdirEntries.push({ path: `docs/page-${i}.md`, data: `doc ${i}` });
    }
    const subZip = markEntrySymlink(pluginZip(`mono-${SHA_FEAT}`, subdirEntries), `mono-${SHA_FEAT}/outside-link.ts`);

    const refsBytes = buildRefsAdvertisement({
      defaultBranch: 'main',
      branches: { main: SHA_MAIN, 'feat/sub': SHA_FEAT },
      tags: [{ name: 'v1.0.0', sha: SHA_TAG_OBJ, peeledSha: SHA_TAG_COMMIT }],
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenRequests.push({ url, init });
      if (url === 'https://github.com/acme/demo/info/refs?service=git-upload-pack') {
        return new Response(new Uint8Array(refsBytes), { status: 200 });
      }
      if (url === `https://codeload.github.com/acme/demo/zip/${SHA_MAIN}`) {
        return new Response(new Uint8Array(rootZip), { status: 200 });
      }
      if (url === `https://codeload.github.com/acme/demo/zip/${SHA_FEAT}`) {
        return new Response(new Uint8Array(subZip), { status: 200 });
      }
      if (url === `https://codeload.github.com/acme/demo/zip/${SHA_TAG_COMMIT}`) {
        return new Response(new Uint8Array(rootZip), { status: 200 });
      }
      if (url === `https://codeload.github.com/acme/demo/zip/${SHA_PINNED}`) {
        return new Response(new Uint8Array(rootZip), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const env = makeEnv({ githubFetch: mockFetch });
    try {
      await env.kernel.start();

      // 1. Root plugin via .git URL -> default branch
      const r1 = await postImportGitHub(env.app, 'https://github.com/acme/demo.git/');
      assert.equal(r1.status, 200);
      const b1 = (await r1.json()) as {
        ok: boolean;
        id: string;
        draftSaved: boolean;
        source: { repo: string; ref: string; commit: string; subdir?: string };
      };
      assert.equal(b1.ok, true);
      assert.equal(b1.id, 'gh-root');
      assert.equal(b1.draftSaved, true);
      assert.deepEqual(b1.source, { repo: 'acme/demo', ref: 'main', commit: SHA_MAIN });

      // 2. Subdirectory plugin on slash branch with huge/symlink/many files outside subdir
      const r2 = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/feat/sub/plugins/gh-sub');
      assert.equal(r2.status, 200);
      const b2 = (await r2.json()) as {
        ok: boolean;
        id: string;
        files: string[];
        source: { repo: string; ref: string; commit: string; subdir?: string };
      };
      assert.equal(b2.ok, true);
      assert.equal(b2.id, 'gh-sub');
      assert.deepEqual(b2.files, ['index.ts', 'plugin.json']);
      assert.deepEqual(b2.source, {
        repo: 'acme/demo',
        ref: 'feat/sub',
        commit: SHA_FEAT,
        subdir: 'plugins/gh-sub',
      });

      // 3. Annotated tag downloads peeled commit SHA
      const r3 = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/v1.0.0');
      assert.equal(r3.status, 200);
      assert.deepEqual(((await r3.json()) as { source: unknown }).source, {
        repo: 'acme/demo',
        ref: 'v1.0.0',
        commit: SHA_TAG_COMMIT,
      });

      // 4. Full commit SHA
      const r4 = await postImportGitHub(env.app, `https://github.com/acme/demo/tree/${SHA_PINNED}`);
      assert.equal(r4.status, 200);
      assert.deepEqual(((await r4.json()) as { source: unknown }).source, {
        repo: 'acme/demo',
        ref: SHA_PINNED,
        commit: SHA_PINNED,
      });

      // Verify zero Authorization/Cookie headers and credentials: 'omit' on every outbound fetch
      for (const req of seenRequests) {
        assert.equal(req.init?.credentials, 'omit');
        const hdrs = new Headers(req.init?.headers);
        assert.equal(hdrs.get('authorization'), null);
        assert.equal(hdrs.get('cookie'), null);
      }
    } finally {
      await env.kernel.stop();
    }
  });

  it('still rejects symlink or oversize file inside target subdirectory and keeps previous draft intact', async () => {
    const goodZip = pluginZip(`demo-${SHA_MAIN}`, [
      { path: 'plugins/keep-me/plugin.json', data: manifest('keep-me', '1.0.0') },
      { path: 'plugins/keep-me/index.ts', data: 'export default { apply() {} };\n' },
    ]);
    const badSymZip = markEntrySymlink(
      pluginZip(`demo-${SHA_FEAT}`, [
        { path: 'plugins/keep-me/plugin.json', data: manifest('keep-me', '2.0.0') },
        { path: 'plugins/keep-me/link.ts', data: 'evil' },
      ]),
      `demo-${SHA_FEAT}/plugins/keep-me/link.ts`,
    );
    const badBigZip = pluginZip(`demo-${SHA_TAG_COMMIT}`, [
      { path: 'plugins/keep-me/plugin.json', data: manifest('keep-me', '3.0.0') },
      { path: 'plugins/keep-me/huge.ts', data: Buffer.alloc(MAX_FILE_BYTES + 1, 0x61) },
    ]);
    const refsBytes = buildRefsAdvertisement({
      branches: { main: SHA_MAIN, sym: SHA_FEAT, big: SHA_TAG_COMMIT },
    });

    const env = makeEnv({
      githubFetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/info/refs')) return new Response(new Uint8Array(refsBytes), { status: 200 });
        if (url.endsWith(SHA_MAIN)) return new Response(new Uint8Array(goodZip), { status: 200 });
        if (url.endsWith(SHA_FEAT)) return new Response(new Uint8Array(badSymZip), { status: 200 });
        if (url.endsWith(SHA_TAG_COMMIT)) return new Response(new Uint8Array(badBigZip), { status: 200 });
        return new Response('missing', { status: 404 });
      },
    });
    try {
      await env.kernel.start();
      const okRes = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/main/plugins/keep-me');
      assert.equal(okRes.status, 200);
      const before = fs.readFileSync(path.join(env.draftsDir, 'keep-me', 'plugin.json'), 'utf8');

      const symRes = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/sym/plugins/keep-me');
      assert.equal(symRes.status, 400);
      assert.equal(fs.readFileSync(path.join(env.draftsDir, 'keep-me', 'plugin.json'), 'utf8'), before);

      const bigRes = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/big/plugins/keep-me');
      assert.equal(bigRes.status, 400);
      assert.equal(((await bigRes.json()) as { code: string }).code, 'file_too_large');
      assert.equal(fs.readFileSync(path.join(env.draftsDir, 'keep-me', 'plugin.json'), 'utf8'), before);

      const missingSubRes = await postImportGitHub(env.app, 'https://github.com/acme/demo/tree/main/no-such-dir');
      assert.equal(missingSubRes.status, 404);
      assert.equal(((await missingSubRes.json()) as { code: string }).code, 'subdir_not_found');
      assert.equal(fs.readFileSync(path.join(env.draftsDir, 'keep-me', 'plugin.json'), 'utf8'), before);
    } finally {
      await env.kernel.stop();
    }
  });

  it('distinguishes repo 401/404, ref not found, missing plugin.json, builtin protection, timeout, and streaming cap', async () => {
    const refsBytes = buildRefsAdvertisement({ branches: { main: SHA_MAIN } });
    const noManifestZip = pluginZip(`demo-${SHA_MAIN}`, [{ path: 'README.md', data: 'hello' }]);
    const builtinZip = pluginZip(`builtin-${SHA_MAIN}`, [
      { path: 'plugin.json', data: manifest('builtin-pkg', '9.9.9') },
      { path: 'index.ts', data: 'export default { apply() {} };\n' },
    ]);

    const env = makeEnv({
      withBuiltin: true,
      githubTimeoutMs: 40,
      githubFetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/missing/repo/info/refs')) return new Response('not found', { status: 404 });
        if (url.includes('/private/repo/info/refs')) return new Response('auth required', { status: 401 });
        if (url.includes('/slow/repo/info/refs')) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          });
        }
        if (url.includes('/nomanifest/repo/info/refs')) return new Response(new Uint8Array(refsBytes), { status: 200 });
        if (url.includes('codeload.github.com/nomanifest/repo/zip/')) return new Response(new Uint8Array(noManifestZip), { status: 200 });
        if (url.includes('/builtin/repo/info/refs')) return new Response(new Uint8Array(refsBytes), { status: 200 });
        if (url.includes('codeload.github.com/builtin/repo/zip/')) return new Response(new Uint8Array(builtinZip), { status: 200 });
        return new Response('unexpected', { status: 500 });
      },
    });
    try {
      await env.kernel.start();

      const r404 = await postImportGitHub(env.app, 'https://github.com/missing/repo');
      assert.equal(r404.status, 404);
      const b404 = (await r404.json()) as { code: string; error: string };
      assert.equal(b404.code, 'github_repo_not_found');
      assert.match(b404.error, /不存在或非公开/);

      const r401 = await postImportGitHub(env.app, 'https://github.com/private/repo');
      assert.equal(r401.status, 404);
      assert.equal(((await r401.json()) as { code: string }).code, 'github_repo_not_found');

      const rRef = await postImportGitHub(env.app, 'https://github.com/nomanifest/repo/tree/missing-ref');
      assert.equal(rRef.status, 404);
      assert.equal(((await rRef.json()) as { code: string }).code, 'github_ref_not_found');

      const rNoManifest = await postImportGitHub(env.app, 'https://github.com/nomanifest/repo');
      assert.equal(rNoManifest.status, 400);
      assert.equal(((await rNoManifest.json()) as { code: string }).code, 'missing_plugin_json');

      const rBuiltin = await postImportGitHub(env.app, 'https://github.com/builtin/repo');
      assert.equal(rBuiltin.status, 400);
      assert.equal(((await rBuiltin.json()) as { code: string }).code, 'builtin_protected');

      const rTimeout = await postImportGitHub(env.app, 'https://github.com/slow/repo');
      assert.equal(rTimeout.status, 504);
      assert.equal(((await rTimeout.json()) as { code: string }).code, 'github_timeout');

      // Cross-origin write request rejected by writeGuard.
      const crossOrigin = await postImportGitHub(env.app, 'https://github.com/nomanifest/repo', {
        origin: 'https://evil.example',
      });
      assert.equal(crossOrigin.status, 403);
    } finally {
      await env.kernel.stop();
    }
  });

  it('aborts streaming archive download when bytes exceed cap even if Content-Length lies', async () => {
    const refsBytes = buildRefsAdvertisement({ branches: { main: SHA_MAIN } });
    let cancelled = false;
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/info/refs')) return new Response(new Uint8Array(refsBytes), { status: 200 });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': '16' },
      });
    };

    await assert.rejects(
      () => fetchGitHubPluginArchive('https://github.com/acme/huge', { fetch: mockFetch, maxArchiveBytes: 4096 }),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 413);
        assert.equal((err as { code?: string }).code, 'zip_too_large');
        return true;
      },
    );
    assert.equal(cancelled, true, 'response stream must be cancelled once streaming cap is exceeded');
    assert.equal(MAX_GITHUB_ARCHIVE_BYTES, 64 * 1024 * 1024);
  });
});
