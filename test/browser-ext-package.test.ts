import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { Hono } from 'hono';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-package-'));
process.env.PI_BOT_DATA = dataDir;

const { BrowserExtRelay } = await import('../src/runtime/browser-ext/relay.js');
const { BrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');
const { registerBrowserExt, BROWSER_EXT_ID } = await import('../src/routes/browser-ext.js');
const { AUTH_COOKIE_NAME, authGuard, createSessionToken } = await import('../src/routes/auth.js');
const {
  browserExtBuiltinVersion,
  browserExtensionPackageRoot,
  buildBrowserExtPackage,
  extensionIdFromManifestKey,
  isBrowserExtRuntimePath,
} = await import('../src/runtime/browser-ext/package.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const PASSWORD = 'test-only-password';
const SECRET = 'test-only-secret';
const EXT_DIR = browserExtensionPackageRoot();
/** 读真 manifest 的版本：升版本是常态，测试不该每次跟着改字面量。 */
const MANIFEST_VERSION = (JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')) as { version: string })
  .version;

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'zip 缺少 EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, 'central directory 签名不对');
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `${name} local header 签名不对`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}


function buildApp(sessions?: InstanceType<typeof BrowserSessions>): Hono {
  const app = new Hono();
  app.use('*', authGuard({ password: PASSWORD, secret: SECRET, sessions }));
  const relay = new BrowserExtRelay({ tokensFile: path.join(dataDir, `tokens-${Math.random().toString(36).slice(2)}.json`) });
  registerBrowserExt(app, { relay, extensionDir: EXT_DIR });
  return app;
}

test('download: authGuard blocks anonymous and wrong credentials, authenticated download returns zip', async () => {
  const app = buildApp();
  const anonymous = await app.request('http://localhost/api/ext/extension/download');
  assert.equal(anonymous.status, 401);
  assert.equal(((await anonymous.json()) as { code: string }).code, 'unauthorized');

  const wrong = await app.request('http://localhost/api/ext/extension/download', {
    headers: { authorization: 'Bearer wrong-password' },
  });
  assert.equal(wrong.status, 401);

  const infoAnonymous = await app.request('http://localhost/api/ext/extension/info');
  assert.equal(infoAnonymous.status, 401);

  const info = await app.request('http://localhost/api/ext/extension/info', {
    headers: { authorization: `Bearer ${PASSWORD}` },
  });
  assert.equal(info.status, 200);
  const infoBody = (await info.json()) as {
    ok: boolean;
    version: string;
    extId: string;
    filename: string;
    localPath: string;
    downloadUrl: string;
  };
  assert.equal(infoBody.ok, true);
  assert.equal(infoBody.version, MANIFEST_VERSION);
  assert.equal(infoBody.extId, BROWSER_EXT_ID);
  assert.match(infoBody.filename, new RegExp(`^pi-bot-browser-extension-${MANIFEST_VERSION.replace(/\./g, '\\.')}\\.zip$`));
  assert.equal(infoBody.localPath, EXT_DIR);
  assert.equal(infoBody.downloadUrl, '/api/ext/extension/download');

  const res = await app.request('http://localhost/api/ext/extension/download', {
    headers: { authorization: `Bearer ${PASSWORD}` },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^application\/zip/);
  assert.match(res.headers.get('content-disposition') ?? '', new RegExp(`filename="pi-bot-browser-extension-${MANIFEST_VERSION.replace(/\./g, '\\.')}\\.zip"`));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const zip = Buffer.from(await res.arrayBuffer());
  assert.ok(zip.length > 100_000);
  assert.equal(zip.subarray(0, 4).toString('hex'), '504b0304');

  // 浏览器 Cookie 登录态同样放行（现有 authGuard 口径）。
  const sessions = new BrowserSessions(path.join(dataDir, 'auth-sessions.db'));
  try {
    const sessionId = 'a'.repeat(43);
    const nowSec = Math.floor(Date.now() / 1000);
    sessions.register(sessionId, nowSec + 3600, nowSec);
    const cookie = createSessionToken({ password: PASSWORD, secret: SECRET, sessionId });
    const cookieRes = await buildApp(sessions).request('http://localhost/api/ext/extension/download', {
      headers: { cookie: `${AUTH_COOKIE_NAME}=${cookie}` },
    });
    assert.equal(cookieRes.status, 200);
  } finally {
    sessions.close();
  }
});

test('zip: manifest key/id, version, icons and runtime files match; no README/test/secret files', () => {
  const pkg = buildBrowserExtPackage(EXT_DIR);
  const entries = readZipEntries(pkg.buffer);
  assert.equal(pkg.extId, BROWSER_EXT_ID);
  assert.equal(extensionIdFromManifestKey(JSON.parse(entries.get('manifest.json')!.toString('utf8')).key), BROWSER_EXT_ID);

  const sourceManifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')) as {
    version: string;
    key: string;
    icons: Record<string, string>;
  };
  const zippedManifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as {
    version: string;
    key: string;
    icons: Record<string, string>;
  };
  assert.equal(zippedManifest.version, sourceManifest.version);
  assert.equal(zippedManifest.key, sourceManifest.key);
  assert.deepEqual(zippedManifest.icons, sourceManifest.icons);

  for (const icon of Object.values(sourceManifest.icons)) {
    assert.ok(entries.has(icon), `zip 缺少图标 ${icon}`);
    assert.deepEqual(entries.get(icon), fs.readFileSync(path.join(EXT_DIR, icon)), `图标字节不一致：${icon}`);
  }
  for (const runtimeFile of ['manifest.json', 'popup.html', 'popup.js', 'popup.css', 'sw.js', 'content.js']) {
    assert.ok(entries.has(runtimeFile), `zip 缺少运行文件 ${runtimeFile}`);
  }
  for (const name of entries.keys()) {
    assert.equal(isBrowserExtRuntimePath(name), true, `zip 出现非运行文件：${name}`);
    assert.equal(/README|test|secret|token|\.pem$|\.key$|\.env$|\.map$/i.test(name), false, `zip 出现敏感/测试文件：${name}`);
  }
  assert.ok(!entries.has('README.md'), 'README 不应进安装包');
});

test('zip: planted test/secret files in a copied directory are filtered out', () => {
  const fixture = fs.mkdtempSync(path.join(dataDir, 'fixture-'));
  fs.cpSync(EXT_DIR, fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'README.md'), 'readme\n');
  fs.writeFileSync(path.join(fixture, 'secret.pem'), 'not a real key\n');
  fs.writeFileSync(path.join(fixture, 'token.txt'), 'not a real token\n');
  fs.mkdirSync(path.join(fixture, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'tests', 'unit.test.js'), 'throw new Error("should not ship");\n');
  const pkg = buildBrowserExtPackage(fixture);
  const names = [...readZipEntries(pkg.buffer).keys()];
  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('icons/icon-128.png'));
  assert.ok(!names.includes('README.md'));
  assert.ok(!names.includes('secret.pem'));
  assert.ok(!names.includes('token.txt'));
  assert.ok(!names.some((name) => name.startsWith('tests/')));
  fs.rmSync(fixture, { recursive: true, force: true });
});

test('builtin version: 平台内置版本读 manifest.json，状态接口带出来（设置页「最新版本」的来源）', async () => {
  assert.equal(browserExtBuiltinVersion(EXT_DIR), MANIFEST_VERSION);
  // 目录不在 / manifest 坏了：返回 undefined 而不是抛，状态接口不能因此 500。
  assert.equal(browserExtBuiltinVersion(path.join(dataDir, 'missing-extension-dir')), undefined);

  const app = buildApp();
  const res = await app.request('http://localhost/api/ext/status', {
    headers: { authorization: `Bearer ${PASSWORD}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; builtinVersion: string; assets: unknown[] };
  assert.equal(body.ok, true);
  assert.equal(body.builtinVersion, MANIFEST_VERSION);
  assert.deepEqual(body.assets, []);
});

test('zip readers reject S_IFLNK symlink entries for hostOs 3 (Unix), 19 (Darwin), and 0 (spoofed DOS)', async () => {
  const { createZip, readZip } = await import('../src/util/zip.js');
  const { readBundleZip } = await import('../src/util/zip-read.js');
  const baseZip = createZip([{ path: 'link.txt', data: Buffer.from('/etc/passwd', 'utf8') }]);

  const patchSymlinkAttrs = (zip: Buffer, hostOs: number): Buffer => {
    const copy = Buffer.from(zip);
    const cdOffset = copy.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdOffset >= 0, 'central directory header missing');
    copy.writeUInt16LE((hostOs << 8) | 20, cdOffset + 4);
    copy.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
    return copy;
  };

  for (const hostOs of [3, 19, 0]) {
    const crafted = patchSymlinkAttrs(baseZip, hostOs);
    assert.throws(() => readZip(crafted), /符号链接/, `readZip must reject hostOs=${hostOs} symlink`);
    assert.throws(() => readBundleZip(crafted), /符号链接/, `readBundleZip must reject hostOs=${hostOs} symlink`);
  }
});

