import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-harden-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
const { validateExtensionManifest, MAX_TOOL_PARAMETERS_BYTES } = await import(
  '../src/domain/extensions-manifest.js'
);
const { registerExtensions } = await import('../src/routes/extensions.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface CaseDirs {
  dir: string;
  extensionsDir: string;
  draftsDir: string;
  backupsDir: string;
  trashDir: string;
  dbFile: string;
}

function makeCase(name: string): CaseDirs {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `case-${name}-`));
  const extensionsDir = path.join(dir, 'extensions');
  fs.mkdirSync(extensionsDir, { recursive: true });
  return {
    dir,
    extensionsDir,
    draftsDir: path.join(dir, 'drafts'),
    backupsDir: path.join(dir, 'backups'),
    trashDir: path.join(dir, 'trash'),
    dbFile: path.join(dir, 'extensions.db'),
  };
}

function writeNodeExtension(dirs: CaseDirs, extId: string, entryCode: string, extra: Record<string, unknown> = {}): string {
  const extDir = path.join(dirs.extensionsDir, extId);
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, 'manifest.json'),
    JSON.stringify(
      {
        manifestVersion: 1,
        id: extId,
        name: `${extId} fixture`,
        version: '1.0.0',
        description: `${extId} fixture`,
        runtime: 'node',
        entry: 'index.mjs',
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(extDir, 'index.mjs'), entryCode, 'utf8');
  return extDir;
}

function writeDeclarativeExtension(dirs: CaseDirs, extId: string): string {
  const extDir = path.join(dirs.extensionsDir, extId);
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, 'manifest.json'),
    JSON.stringify(
      {
        manifestVersion: 1,
        id: extId,
        name: `${extId} fixture`,
        version: '1.0.0',
        description: `${extId} fixture`,
        runtime: 'none',
      },
      null,
      2,
    ),
    'utf8',
  );
  return extDir;
}

const bindings = (botId = 'bot-a') => ({
  registry: createRegistry(),
  harness: () => undefined,
  botIdOf: (conversationId: string) => (conversationId.startsWith('conv-') ? botId : undefined),
  whoIs: async () => ({ bot: { id: botId, name: 'Bot A' } as never }),
});

/** A child that answers `/health` with whatever `nonceExpr` evaluates to. */
function healthExtension(nonceExpr: string): string {
  return `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const extToken = process.env.PI_BOT_EXT_TOKEN;
const nonce = ${nonceExpr};

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce }));
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + extToken) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;
}

/**
 * #446 m6：端口是 bind-close-reopen 拿到的，同机进程可以抢先监听；只认 `/health` 的 200 就会把 `extToken`
 * 发给抢占者。子进程必须回显 `PI_BOT_EXT_NONCE`。
 */
test('扩展必须回显启动 nonce：抢占端口的 200 不会被当成自己的子进程（#446 m6）', async () => {
  const dirs = makeCase('nonce');
  writeNodeExtension(dirs, 'nonce-ok', healthExtension('process.env.PI_BOT_EXT_NONCE'));
  writeNodeExtension(dirs, 'nonce-impostor', healthExtension("'not-the-one'"));
  writeNodeExtension(dirs, 'nonce-legacy', healthExtension('undefined'));

  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    startupTimeoutMs: 2_000,
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  try {
    // 正常的扩展：回显了 nonce，照常起来。
    assert.deepEqual(await host.probeExtension('nonce-ok'), { ok: true });

    // 端口被别人抢到：回显的是别人的 nonce，父进程必须换端口重试，最后放弃。
    const impostor = await host.probeExtension('nonce-impostor');
    assert.equal(impostor.ok, false);
    assert.match(impostor.error ?? '', /抢占/, `unexpected error: ${impostor.error}`);
    assert.equal(host.getExtension('nonce-impostor')?.status, 'crashed');

    // 老式扩展（`{ ok: true }`）：没法证明这个 200 来自我们的子进程，直接失败并给出改法。
    const legacy = await host.probeExtension('nonce-legacy');
    assert.equal(legacy.ok, false);
    assert.match(legacy.error ?? '', /未回显启动 nonce/);
    assert.match(legacy.error ?? '', /PI_BOT_EXT_NONCE/);
  } finally {
    await host.stop();
  }
});

/**
 * #446 m7：子进程是 `detached: true` 起的（自成进程组），停止时必须 `process.kill(-pid)` 整组收掉，
 * 否则扩展自己拉起的孙进程会留在后台。
 */
test('停止扩展会一起杀掉它的孙进程（#446 m7）', async () => {
  const dirs = makeCase('tree');
  const extDir = writeNodeExtension(
    dirs,
    'tree-ext',
    `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.env.PI_BOT_EXT_PORT);
const nonce = process.env.PI_BOT_EXT_NONCE;

// A grandchild the host never sees: it must still die with the extension process group.
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(path.join(process.env.PI_BOT_EXT_DIR, 'grandchild.pid'), String(grandchild.pid));

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
  );

  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    startupTimeoutMs: 5_000,
    shutdownTimeoutMs: 2_000,
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    assert.deepEqual(await host.probeExtension('tree-ext'), { ok: true });
    const pidFile = path.join(extDir, 'grandchild.pid');
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(grandchildPid > 0 && isAlive(grandchildPid), 'grandchild must be running before the stop');

    await host.updateExtensionState('tree-ext', { enabled: false });

    for (let i = 0; i < 75 && isAlive(grandchildPid); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(isAlive(grandchildPid), false, 'stopping the extension must kill its whole process group');
  } finally {
    await host.stop();
  }
});

/** #453：`parameters` 会整份进模型上下文，逐条与常驻总量都要有上限。 */
test('工具 parameters 有体积上限，常驻工具总量另有上限（#453）', () => {
  const bulky = (bytes: number): Record<string, unknown> => ({
    type: 'object',
    description: 'x'.repeat(bytes),
    properties: {},
  });
  const manifestWith = (tools: Array<Record<string, unknown>>): Record<string, unknown> => ({
    manifestVersion: 1,
    id: 'bulk-tools',
    name: 'Bulk Tools',
    version: '1.0.0',
    description: 'bulk',
    runtime: 'node',
    entry: 'index.mjs',
    tools,
  });

  const tooBig = validateExtensionManifest(
    manifestWith([{ name: 'one', description: 'one', parameters: bulky(MAX_TOOL_PARAMETERS_BYTES + 512) }]),
  );
  assert.equal(tooBig.ok, false);
  assert.ok(
    !tooBig.ok && tooBig.errors.some((e) => /parameters is \d+ bytes; the limit is/.test(e)),
    `unexpected errors: ${!tooBig.ok ? tooBig.errors.join('; ') : 'ok'}`,
  );

  // 每一条都在逐条上限内，叠起来越过常驻总量：deferred 缺省为 true，所以不占常驻预算。
  const residentTools = Array.from({ length: 4 }, (_, i) => ({
    name: `t${i}`,
    description: `t${i}`,
    deferred: false,
    parameters: bulky(MAX_TOOL_PARAMETERS_BYTES - 1024),
  }));
  const tooMuchResident = validateExtensionManifest(manifestWith(residentTools));
  assert.equal(tooMuchResident.ok, false);
  assert.ok(
    !tooMuchResident.ok && tooMuchResident.errors.some((e) => /resident tools .* bytes of parameters in total/.test(e)),
    `unexpected errors: ${!tooMuchResident.ok ? tooMuchResident.errors.join('; ') : 'ok'}`,
  );

  // 同样四张表，但不常驻：逐条过关即通过。
  const deferredTools = residentTools.map((tool) => ({ ...tool, deferred: true }));
  assert.equal(validateExtensionManifest(manifestWith(deferredTools)).ok, true);
});

/** #453：`GET /host/secrets/list` 以前一次返回全量，200 条以上要截断并说明。 */
test('GET /host/secrets/list 截断到 200 条并标注 truncated（#453）', async () => {
  const dirs = makeCase('secrets');
  writeNodeExtension(
    dirs,
    'secret-lister',
    `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const nonce = process.env.PI_BOT_EXT_NONCE;
const hostUrl = process.env.PI_BOT_HOST_URL;
const hostToken = process.env.PI_BOT_HOST_TOKEN;

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce }));
    return;
  }
  if (req.url === '/tool/count_secrets') {
    const r = await fetch(hostUrl + '/host/secrets/list?botId=bot-a', {
      headers: { authorization: 'Bearer ' + hostToken },
    });
    const data = await r.json();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: JSON.stringify({ n: data.secrets.length, truncated: data.truncated, total: data.total }) }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    { tools: [{ name: 'count_secrets', description: 'count secrets', risk: 'read', parameters: { type: 'object', properties: {} } }] },
  );

  const stubSecrets = Array.from({ length: 250 }, (_, i) => ({
    name: `secret_${i}`,
    createdAt: 1,
    updatedAt: 1,
  }));
  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    startupTimeoutMs: 5_000,
    callTimeoutMs: 10_000,
    idleCheckIntervalMs: 60_000,
    listBotSecrets: () => stubSecrets,
  });
  await host.start(bindings());
  try {
    const result = await host.invokeTool('secret-lister', 'count_secrets', {}, {
      botId: 'bot-a',
      conversationId: 'conv-a',
    });
    const text = result.output.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    const match = text.match(/\{[^}]*"n":\s*\d+[^}]*\}/);
    assert.ok(match, `tool text must carry the payload: ${text.slice(0, 300)}`);
    const payload = JSON.parse(match[0]) as { n: number; truncated?: boolean; total?: number };
    assert.equal(payload.n, 200, 'at most 200 secrets may cross into the extension');
    assert.equal(payload.truncated, true);
    assert.equal(payload.total, 250);
  } finally {
    await host.stop();
  }
});

/** #446 m5：`GET /api/ext/:extId/state` 以前只查「扩展存在」，换个 botId 就能读别人的状态。 */
test('GET /api/ext/:extId/state 复用作用域校验（#446 m5）', async () => {
  const dirs = makeCase('state-route');
  writeDeclarativeExtension(dirs, 'state-ext');

  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  try {
    // 只对 bot-b 生效：bot-a 的会话状态不再可读。
    host.db.upsertRegistry({
      extId: 'state-ext',
      enabled: true,
      scope: { scope: 'selected', bots: ['bot-b'] },
    });
    host.db.setState('state-ext', 'bot', 'bot-b', 'cursor', { at: 7 });

    const app = new Hono();
    registerExtensions(app, { extensionHost: host });

    const denied = await app.request('/api/ext/state-ext/state?scopeType=bot&scopeId=bot-a');
    assert.equal(denied.status, 403);
    const deniedBody = (await denied.json()) as { code?: string; error?: string };
    assert.equal(deniedBody.code, 'scope_denied');

    const allowed = await app.request('/api/ext/state-ext/state?scopeType=bot&scopeId=bot-b');
    assert.equal(allowed.status, 200);
    const allowedBody = (await allowed.json()) as { states: Record<string, { value: unknown }> };
    assert.deepEqual(allowedBody.states.cursor?.value, { at: 7 });

    // 会话作用域同样先解析 botId：解析出来的 bot 没开这个扩展就拒绝。
    const convDenied = await app.request('/api/ext/state-ext/state?scopeType=conversation&scopeId=conv-a');
    assert.equal(convDenied.status, 403);

    // global 作用域不属于任何 Bot，保持可读。
    const globalRes = await app.request('/api/ext/state-ext/state?scopeType=global');
    assert.equal(globalRes.status, 200);
  } finally {
    await host.stop();
  }
});

/** #446 m9：`formData()` 之前先看 `content-length`，别先把整包读进内存再判 5 MB。 */
test('zip 导入先按 content-length 拒绝超大请求（#446 m9）', async () => {
  const dirs = makeCase('zip-length');
  writeDeclarativeExtension(dirs, 'zip-ext');
  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    idleCheckIntervalMs: 60_000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir: dirs.extensionsDir,
    draftsDir: dirs.draftsDir,
    backupsDir: dirs.backupsDir,
    trashDir: dirs.trashDir,
  });
  await host.start(bindings());
  try {
    const app = new Hono();
    registerExtensions(app, { extensionHost: host, extensionAuthoring: authoring });

    const res = await app.request('/api/extensions/import', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=----pi-bot-test',
        'content-length': String(64 * 1024 * 1024),
      },
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { ok: boolean; code?: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'file_too_large');
  } finally {
    await host.stop();
  }
});
