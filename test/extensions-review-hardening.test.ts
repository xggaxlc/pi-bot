import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createRegistry } from '@earendil-works/pi-durable';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-review-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
const { RiskClassifier, analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface CaseDirs {
  dir: string;
  builtinDir: string;
  extensionsDir: string;
  draftsDir: string;
  backupsDir: string;
  trashDir: string;
  dbFile: string;
}

function makeCase(name: string): CaseDirs {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `case-${name}-`));
  const builtinDir = path.join(dir, 'builtin');
  const extensionsDir = path.join(dir, 'extensions');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  return {
    dir,
    builtinDir,
    extensionsDir,
    draftsDir: path.join(dir, 'drafts'),
    backupsDir: path.join(dir, 'backups'),
    trashDir: path.join(dir, 'trash'),
    dbFile: path.join(dir, 'extensions.db'),
  };
}

function writeExtensionFixture(
  rootDir: string,
  extId: string,
  manifest: Record<string, unknown>,
  entryCode?: string,
): string {
  const dir = path.join(rootDir, extId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (entryCode !== undefined) {
    fs.writeFileSync(path.join(dir, 'index.mjs'), entryCode, 'utf8');
  }
  return dir;
}

function declarativeManifest(extId: string, name: string): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: extId,
    name,
    version: '1.0.0',
    description: `${name} fixture`,
    runtime: 'none',
  };
}

const bindings = () => ({
  registry: createRegistry(),
  harness: () => undefined,
  botIdOf: () => 'bot-a',
  whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as never }),
});

/** Tool responses that exercise issue #4: huge JSON bodies and oversized payload validation. */
const BIG_PLUGIN_CODE = `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const extToken = process.env.PI_BOT_EXT_TOKEN;
const hostUrl = process.env.PI_BOT_HOST_URL;
const hostToken = process.env.PI_BOT_HOST_TOKEN;

const BIG_TEXT = 'x'.repeat(600 * 1024);
const HUGE_TEXT = 'y'.repeat(2 * 1024 * 1024);

function sendJson(res, status, payload) {
  const raw = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) });
  res.end(raw);
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function hostCall(urlPath, body) {
  const res = await fetch(hostUrl + urlPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + hostToken },
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, data };
}

const server = http.createServer(async (req, res) => {
  const auth = req.headers.authorization || '';
  if (req.url === '/health') {
    sendJson(res, 200, { ok: true, nonce: process.env.PI_BOT_EXT_NONCE });
    return;
  }
  if (auth !== 'Bearer ' + extToken) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  const body = await readJson(req);
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/tool/big_chunked') {
    // No content-length header: the host has to cap while streaming the body.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: BIG_TEXT }));
    return;
  }

  if (url.pathname === '/tool/huge_declared') {
    // Declares 2 MiB: the host must reject it from the header alone, before buffering.
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify({ text: HUGE_TEXT }))) });
    res.end(JSON.stringify({ text: HUGE_TEXT }));
    return;
  }

  if (url.pathname === '/tool/big_payload') {
    const kind = (body.args || {}).kind;
    const blocks =
      kind === 'iframes'
        ? [0, 1, 2].map((i) => ({ type: 'iframe', id: 'widget-' + i, html: '<b>hi</b>', height: 120 }))
        : Array.from({ length: kind === 'forty-eight' ? 48 : 60 }, (_, i) => ({ type: 'markdown', content: 'block ' + i }));
    const out = await hostCall('/host/cards', { conversationId: body.context.conversationId, blocks });
    const error = typeof out.data.error === 'string' ? out.data.error : '';
    sendJson(res, 200, { text: 'status=' + out.status + ' error=' + error });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

test('built-in extension ids cannot be taken over by a same-named user extension', async () => {
  const dirs = makeCase('shadow');
  writeExtensionFixture(dirs.builtinDir, 'shadow-me', declarativeManifest('shadow-me', '内置版'));
  const userShadowDir = writeExtensionFixture(
    dirs.extensionsDir,
    'shadow-me',
    declarativeManifest('shadow-me', '用户版'),
  );
  writeExtensionFixture(dirs.extensionsDir, 'plain-user', declarativeManifest('plain-user', '普通用户扩展'));

  const host = new ExtensionHostService({
    builtinExtensionsDir: dirs.builtinDir,
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  try {
    const view = host.getExtension('shadow-me');
    assert.ok(view, 'built-in extension must stay discoverable');
    assert.equal(view.builtin, true, 'same-named user directory must not replace the built-in record');
    assert.equal(view.name, '内置版');
    assert.equal(host.getExtensionDir('shadow-me'), path.join(dirs.builtinDir, 'shadow-me'));

    // A normally-named user extension still loads: the guard must not over-block.
    const plain = host.getExtension('plain-user');
    assert.ok(plain);
    assert.ok(!plain.builtin, 'a normally-named user extension is not flagged built-in');

    const authoring = new ExtensionAuthoringService({
      host,
      extensionsDir: dirs.extensionsDir,
      draftsDir: dirs.draftsDir,
      backupsDir: dirs.backupsDir,
      trashDir: dirs.trashDir,
    });

    // Import entry point (zip / git / `POST /api/extensions/import` all funnel through this).
    const imported = await authoring.installFromDirectory(userShadowDir);
    assert.equal(imported.ok, false);
    assert.match(imported.errors.join('；'), /内置扩展/);

    // Draft apply entry point.
    fs.mkdirSync(path.join(dirs.draftsDir, 'shadow-me'), { recursive: true });
    fs.writeFileSync(
      path.join(dirs.draftsDir, 'shadow-me', 'manifest.json'),
      JSON.stringify(declarativeManifest('shadow-me', '草稿版'), null, 2),
      'utf8',
    );
    const applied = await authoring.applyDraft({ id: 'shadow-me' });
    assert.equal(applied.ok, false);
    assert.match(applied.errors.join('；'), /内置扩展/);

    // Still the built-in record after both attempts.
    assert.equal(host.getExtension('shadow-me')?.builtin, true);
  } finally {
    await host.stop();
  }
});

test('safe mode blocks ext_test draft testing before any subprocess is spawned', async () => {
  const dirs = makeCase('safemode');
  const host = new ExtensionHostService({
    builtinExtensionsDir: dirs.builtinDir,
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    safeMode: true,
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  try {
    assert.equal(host.isSafeMode(), true);

    // A fully valid node draft: without the guard this would spawn a real subprocess and succeed.
    writeExtensionFixture(
      dirs.draftsDir,
      'safe-draft',
      {
        manifestVersion: 1,
        id: 'safe-draft',
        name: 'Safe Draft',
        version: '1.0.0',
        description: 'node draft fixture',
        runtime: 'node',
        entry: 'index.mjs',
        tools: [{ name: 'ping', description: 'ping', risk: 'read', parameters: { type: 'object', properties: {} } }],
      },
      BIG_PLUGIN_CODE,
    );

    const authoring = new ExtensionAuthoringService({
      host,
      extensionsDir: dirs.extensionsDir,
      draftsDir: dirs.draftsDir,
      backupsDir: dirs.backupsDir,
      trashDir: dirs.trashDir,
    });

    const tmpPrefix = `pi-bot-ext-test-safe-draft-`;
    const before = fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(tmpPrefix)).length;
    const result = await authoring.testDraft({ id: 'safe-draft' });
    const afterCount = fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(tmpPrefix)).length;

    assert.equal(result.ok, false);
    assert.match(result.errors.join('；'), /安全模式/);
    assert.equal(afterCount, before, 'safe mode must not build a temp extension host at all');
  } finally {
    await host.stop();
  }
});

test('ext__* tool calls stay a sensitive target for standard + autoMode', async () => {
  const risk = analyzeToolCallRisk({ tool: 'ext__demo__read_only', args: {} });
  assert.equal(risk.sensitiveTarget, true);
  assert.equal(risk.level, 'high');
  assert.match(risk.reasons.join('；'), /plugin code/);

  // Non-extension tools keep their existing classification.
  assert.equal(analyzeToolCallRisk({ tool: 'send_message', args: {} }).sensitiveTarget, false);

  const classifier = new RiskClassifier({
    autoClassifier: async () => ({ verdict: 'allow', reason: 'model tried to auto-allow' }),
  });
  const classified = await classifier.classify({
    botId: 'bot-a',
    preset: 'standard',
    autoMode: true,
    tool: 'ext__demo__read_only',
    args: {},
    base: { decision: 'allow', capability: 'extension.tool.read', reason: 'preset' },
  });
  assert.equal(classified.decision.decision, 'ask', 'auto mode must never silently allow ext__* tools');
  assert.equal(classified.source, 'rule-elevated');
});

test('extension tool output is capped: oversized bodies rejected, oversized text truncated', async () => {
  const dirs = makeCase('output');
  writeExtensionFixture(
    dirs.extensionsDir,
    'big-kit',
    {
      manifestVersion: 1,
      id: 'big-kit',
      name: 'Big Kit',
      version: '1.0.0',
      description: 'oversized output fixture',
      runtime: 'node',
      entry: 'index.mjs',
      tools: [
        { name: 'big_chunked', description: 'chunked 600 KiB text', risk: 'read', parameters: { type: 'object', properties: {} } },
        { name: 'huge_declared', description: 'declared 2 MiB text', risk: 'read', parameters: { type: 'object', properties: {} } },
        {
          name: 'big_payload',
          description: 'posts oversized card payloads to the host',
          risk: 'write',
          parameters: { type: 'object', properties: { kind: { type: 'string' } } },
        },
      ],
    },
    BIG_PLUGIN_CODE,
  );

  const host = new ExtensionHostService({
    extensionsDir: dirs.extensionsDir,
    dbFile: dirs.dbFile,
    events: new EventBus(),
    startupTimeoutMs: 10_000,
    callTimeoutMs: 15_000,
    idleCheckIntervalMs: 60_000,
  });
  await host.start(bindings());
  try {
    const context = { botId: 'bot-a', conversationId: 'conv-a' };
    const textOf = (output: Array<{ type: string; text?: string }>): string =>
      output.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

    // 1) 600 KiB of plugin text: read through, then truncated for the model.
    const big = await host.invokeTool('big-kit', 'big_chunked', {}, context);
    assert.equal(big.isError, false);
    const bigText = textOf(big.output as Array<{ type: string; text?: string }>);
    const bigBytes = Buffer.byteLength(bigText, 'utf8');
    assert.ok(bigText.includes('（输出已截断）'), 'truncation marker must be present');
    assert.ok(bigBytes > 200 * 1024, `expected a real prefix, got ${bigBytes} bytes`);
    assert.ok(bigBytes <= 256 * 1024 + 4 * 1024, `model-visible output must stay near the 256 KiB cap, got ${bigBytes}`);

    // 2) 2 MiB declared in content-length: rejected from the header, never buffered.
    const huge = await host.invokeTool('big-kit', 'huge_declared', {}, context);
    assert.equal(huge.isError, true);
    assert.match(textOf(huge.output as Array<{ type: string; text?: string }>), /超过上限/);

    // 3) Host-side payload validation: too many blocks / too many iframes.
    const sixty = await host.invokeTool('big-kit', 'big_payload', { kind: 'sixty' }, context);
    const sixtyText = textOf(sixty.output as Array<{ type: string; text?: string }>);
    assert.match(sixtyText, /status=400/);
    assert.match(sixtyText, /UI block count exceeds limit \(max 50, got 60\)/);

    const iframes = await host.invokeTool('big-kit', 'big_payload', { kind: 'iframes' }, context);
    assert.match(textOf(iframes.output as Array<{ type: string; text?: string }>), /iframe block count exceeds limit \(max 2\)/);

    const under = await host.invokeTool('big-kit', 'big_payload', { kind: 'forty-eight' }, context);
    assert.doesNotMatch(textOf(under.output as Array<{ type: string; text?: string }>), /exceeds limit/);
  } finally {
    await host.stop();
  }
});
