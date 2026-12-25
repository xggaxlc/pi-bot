import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createRegistry, type Harness } from '@earendil-works/pi-durable';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-auth-home-'));
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-auth-data-'));
process.env.HOME = tmpHome;
process.env.PI_BOT_DATA = tmpData;
process.env.PI_BOT_TEST = '1';

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
const { pruneExtensionTrash } = await import('../src/domain/trash.js');
const { REPO_BUILTIN_SKILLS_DIR, discoverSkills, skillFileListing, readSkillHelper } = await import(
  '../src/domain/skills.js'
);

const extensionsDir = path.join(tmpData, 'extensions');
const draftsDir = path.join(tmpData, 'extension-drafts');
const backupsDir = path.join(tmpData, 'extension-backups');
const trashDir = path.join(tmpData, 'trash', 'extensions');

const events = new EventBus();
const host = new ExtensionHostService({
  extensionsDir,
  dbFile: path.join(tmpData, 'extensions.db'),
  events,
  startupTimeoutMs: 5000,
  callTimeoutMs: 10000,
  shutdownTimeoutMs: 2000,
  safeMode: false,
});

const submittedReplies: string[] = [];
const fakeHarness = {
  conversation: async () => ({
    appendEntry: async () => {},
    submit: async (payload: { type?: string; content?: string }) => {
      if (payload?.type === 'input') submittedReplies.push(String(payload.content ?? ''));
    },
  }),
} as unknown as Harness;

await host.start({
  registry: createRegistry(),
  harness: () => fakeHarness,
  botIdOf: () => 'bot-alpha',
  whoIs: async () => ({ bot: { id: 'bot-alpha', name: 'Alpha' } as never }),
});

let clockNow = Date.parse('2026-11-18T00:00:00.000Z');
const authoring = new ExtensionAuthoringService({
  host,
  extensionsDir,
  draftsDir,
  backupsDir,
  trashDir,
  now: () => {
    clockNow += 1_000;
    return clockNow;
  },
});

const mgmtPlugin = createExtensionsMgmtPlugin({
  extensionAuthoring: authoring,
} as never);
const toolByName = new Map((mgmtPlugin.tools ?? []).map((t) => [t.name, t]));

after(async () => {
  await host.stop();
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('ext_save + ext_test (runtime: none) validates manifest and dry-renders footer badges', async () => {
  const manifest = {
    id: 'demo-metrics',
    name: 'Demo Metrics',
    version: '1.0.0',
    description: 'Declarative footer metrics',
    runtime: 'none',
    ui: {
      messageFooter: {
        items: [
          {
            label: '缓存',
            when: 'telemetry.cacheReadTokens > 0',
            template: '{{ pct(telemetry.cacheReadTokens / (telemetry.inputTokens + telemetry.cacheReadTokens)) }}',
            tone: 'success',
          },
          {
            label: '首字',
            when: 'telemetry.ttftMs > 0',
            template: '{{ ms(telemetry.ttftMs) }}',
            tone: 'info',
          },
          {
            label: '缺省',
            template: '{{ telemetry.nonExistentField }}',
          },
        ],
      },
    },
  };

  const saved = await authoring.saveDraft({
    id: 'demo-metrics',
    files: { 'manifest.json': JSON.stringify(manifest, null, 2) },
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.errors, []);

  const tested = await authoring.testDraft({
    id: 'demo-metrics',
    sampleTelemetry: { inputTokens: 2000, cacheReadTokens: 8000, ttftMs: 450 },
  });
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(tested.runtime, 'none');
  assert.equal(tested.renderedFooter?.[0]?.text, '80%');
  assert.equal(tested.renderedFooter?.[1]?.text, '450ms');
  assert.equal(tested.renderedFooter?.[2]?.skipped, true);
});

test('ext_save rejects invalid paths, id mismatches, and JS syntax errors', async () => {
  await assert.rejects(
    () => authoring.saveDraft({ id: 'bad-path', files: { '../escape.txt': 'nope' } }),
    /\.\./,
  );
  await assert.rejects(
    () => authoring.saveDraft({ id: 'bad-nm', files: { 'node_modules/pkg/index.js': 'nope' } }),
    /node_modules/,
  );

  const badId = await authoring.saveDraft({
    id: 'mismatch-ext',
    files: {
      'manifest.json': JSON.stringify({
        id: 'other-id',
        name: 'Mismatch',
        version: '1.0.0',
        description: 'Mismatch id',
        runtime: 'none',
      }),
    },
  });
  assert.equal(badId.ok, false);
  assert.ok(badId.errors.some((e) => e.includes('other-id')));

  const badSyntax = await authoring.saveDraft({
    id: 'syntax-broken',
    files: {
      'manifest.json': JSON.stringify({
        id: 'syntax-broken',
        name: 'Syntax Broken',
        version: '1.0.0',
        description: 'Broken JS',
        runtime: 'node',
        entry: 'index.mjs',
      }),
      'index.mjs': 'export const broken = ((;',
    },
  });
  assert.equal(badSyntax.ok, false);
  assert.ok(badSyntax.errors.some((e) => e.includes('语法错误')));
});

test('ext_save -> ext_test -> ext_apply -> backup/rollback -> ext_manage full lifecycle for node extension', async () => {
  const nodeManifestV1 = {
    id: 'demo-node',
    name: 'Demo Node V1',
    version: '1.0.0',
    description: 'Node test plugin',
    runtime: 'node',
    entry: 'index.mjs',
    tools: [
      {
        name: 'open_choice',
        description: 'Open choice card and write state + reminder',
        risk: 'write',
        parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
      },
    ],
  };

  const nodeEntryV1 = `
import http from 'node:http';
const PORT = Number(process.env.PI_BOT_EXT_PORT);
const EXT_TOKEN = process.env.PI_BOT_EXT_TOKEN;
const HOST_URL = process.env.PI_BOT_HOST_URL;
const HOST_TOKEN = process.env.PI_BOT_HOST_TOKEN;

async function hostApi(method, p, body) {
  const res = await fetch(HOST_URL + p, {
    method,
    headers: { authorization: 'Bearer ' + HOST_TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return await res.json();
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}));
  });
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers.authorization !== 'Bearer ' + EXT_TOKEN) return send(401, { error: 'unauthorized' });
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, nonce: process.env.PI_BOT_EXT_NONCE });
  const body = await readJson(req);
  if (req.method === 'POST' && url.pathname === '/tool/open_choice') {
    const convId = body.context.conversationId;
    await hostApi('POST', '/host/state', {
      scopeType: 'conversation',
      scopeId: convId,
      key: 'panel',
      value: { blocks: [{ type: 'markdown', content: 'v1' }] },
    });
    await hostApi('POST', '/host/reminder', {
      conversationId: convId,
      text: '待确认选择',
    });
    const created = await hostApi('POST', '/host/cards', {
      conversationId: convId,
      title: '环境选择',
      closeOnUserMessage: true,
      blocks: [
        {
          type: 'choice',
          id: 'pick_env',
          prompt: body.args?.prompt || '请选择',
          options: [
            { id: 'staging', label: '预发' },
            { id: 'prod', label: '生产' },
          ],
        },
      ],
    });
    return send(200, { text: 'opened:' + created.card.cardId });
  }
  if (req.method === 'POST' && url.pathname === '/action') {
    const picked = (body.selectedIds || []).join(',');
    await hostApi('POST', '/host/reply', {
      conversationId: body.context.conversationId,
      text: '用户选择：' + picked,
    });
    await hostApi('POST', '/host/reminder', {
      conversationId: body.context.conversationId,
      text: null,
    });
    return send(200, { ok: true, card: { status: 'resolved', resolvedText: '已选：' + picked } });
  }
  return send(404, { error: 'not found' });
});
server.listen(PORT, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

  // Save draft via ext_save tool
  const extSaveTool = toolByName.get('ext_save')!;
  const saveRes = await extSaveTool.execute(
    {
      id: 'demo-node',
      files: {
        'manifest.json': JSON.stringify(nodeManifestV1, null, 2),
        'index.mjs': nodeEntryV1,
      },
    },
    {} as never,
  );
  assert.notEqual(saveRes.isError, true);

  // Isolated test via ext_test tool (tool call + card action)
  const extTestTool = toolByName.get('ext_test')!;
  const testRes = await extTestTool.execute(
    {
      id: 'demo-node',
      toolCalls: [{ tool: 'open_choice', args: { prompt: '选哪个？' } }],
      cardActions: [{ cardIndex: 0, actionId: 'pick_env', selectedIds: ['staging'] }],
    },
    {} as never,
  );
  assert.notEqual(testRes.isError, true);
  const testDetails = testRes.details as {
    health: string;
    toolResults: Array<{ text: string; isError: boolean }>;
    actionResults: Array<{ ok: boolean; status: string }>;
    replies: Array<{ text: string }>;
    reminder: string | null;
    state: Record<string, unknown>;
  };
  assert.equal(testDetails.health, 'ok');
  assert.equal(testDetails.toolResults[0]?.isError, false);
  assert.equal(testDetails.actionResults[0]?.ok, true);
  assert.equal(testDetails.actionResults[0]?.status, 'resolved');
  assert.equal(testDetails.replies[0]?.text, '用户选择：staging');
  assert.equal(testDetails.reminder, null);
  assert.ok(testDetails.state.panel);

  // Apply V1 via ext_apply
  const extApplyTool = toolByName.get('ext_apply')!;
  const applyV1 = await extApplyTool.execute({ id: 'demo-node' }, {} as never);
  assert.notEqual(applyV1.isError, true);
  assert.equal(host.getExtension('demo-node')?.version, '1.0.0');

  // Inspect live extension & read file via ext_inspect
  const extInspectTool = toolByName.get('ext_inspect')!;
  const inspectFile = await extInspectTool.execute(
    { id: 'demo-node', file: 'manifest.json', source: 'live' },
    {} as never,
  );
  assert.notEqual(inspectFile.isError, true);
  assert.ok(String((inspectFile.details as { content: string }).content).includes('"1.0.0"'));

  // Clone V1 into draft, bump to V2, apply -> creates backup of V1
  await authoring.saveDraft({
    id: 'demo-node',
    cloneFrom: 'demo-node',
    files: {
      'manifest.json': JSON.stringify({ ...nodeManifestV1, version: '2.0.0', name: 'Demo Node V2' }, null, 2),
    },
  });
  const applyV2 = await authoring.applyDraft({ id: 'demo-node' });
  assert.equal(applyV2.ok, true);
  assert.ok(applyV2.backupId);
  assert.equal(host.getExtension('demo-node')?.version, '2.0.0');

  // Rollback via ext_apply({ rollbackTo: 'latest' })
  const rollbackRes = await extApplyTool.execute({ id: 'demo-node', rollbackTo: 'latest' }, {} as never);
  assert.notEqual(rollbackRes.isError, true);
  assert.equal(host.getExtension('demo-node')?.version, '1.0.0');

  // Manage scope & uninstall via ext_manage
  const extManageTool = toolByName.get('ext_manage')!;
  const scopeRes = await extManageTool.execute(
    { id: 'demo-node', scope: { scope: 'selected', bots: ['bot-alpha'] } },
    {} as never,
  );
  assert.notEqual(scopeRes.isError, true);
  assert.deepEqual(host.getExtension('demo-node')?.scope, { scope: 'selected', bots: ['bot-alpha'] });

  const uninstallRes = await extManageTool.execute({ id: 'demo-node', uninstall: true }, {} as never);
  assert.notEqual(uninstallRes.isError, true);
  assert.equal(host.getExtension('demo-node'), undefined);
  const dateDirs = fs.readdirSync(trashDir);
  assert.equal(dateDirs.length, 1);
  assert.ok(fs.existsSync(path.join(trashDir, dateDirs[0]!, 'demo-node', 'manifest.json')));
});

test('builtin skill and helper reference files discovery works on helper tree, and repo plugin-author ships its helpers', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-skill-helpers-'));
  try {
    const demoDir = path.join(fixtureRoot, 'demo-author', 'references');
    fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, 'demo-author', 'SKILL.md'), '---\nname: demo-author\ndescription: demo\n---\n# demo\n');
    fs.writeFileSync(path.join(demoDir, 'host-protocol.md'), 'POST /host/secrets/save\n');
    const [demo] = discoverSkills([{ source: 'builtin', dir: fixtureRoot }]);
    assert.ok(demo);
    assert.deepEqual(skillFileListing(demo).files.map((f) => f.path), ['references/host-protocol.md']);
    const demoRef = readSkillHelper(demo, 'references/host-protocol.md');
    assert.equal(demoRef.ok, true);
    if (demoRef.ok) assert.ok(demoRef.text.includes('/host/secrets/save'));
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  // 上面用的是 fixture 目录，只能证明「解析逻辑」对；这里钉住仓库真的还带着 plugin-author 与它的附属文件，
  // 否则整份技能被删掉（ce7abd71 就是这样干的）上面那条依然全绿。
  const skills = discoverSkills([{ source: 'builtin', dir: REPO_BUILTIN_SKILLS_DIR }]);
  const authorSkill = skills.find((s) => s.name === 'plugin-author');
  assert.ok(authorSkill, '仓库 skills/ 里必须有 plugin-author（扩展作者指南的唯一入口）');
  assert.equal(authorSkill.hidden, false);
  assert.deepEqual(
    skillFileListing(authorSkill).files.map((f) => f.path),
    ['references/examples.md', 'references/host-protocol.md', 'references/kernel-plugins.md'],
    'plugin-author 的附属文件必须能被列出；SKILL.md 正文引用了这三个路径',
  );
});

test('ExtensionAuthoringService: validateDirectory warns on deferred: false and testDraft exposes terminate, conversationContextOf, sorted listBotSecrets, and botExists', async () => {
  const manifest = {
    id: 'resident-test',
    name: 'Resident Test',
    version: '1.0.0',
    description: 'Verifies authoring draft validation and testDraft host capabilities',
    runtime: 'node',
    entry: 'index.mjs',
    tools: [
      {
        name: 'ask_secret',
        description: 'Open secret card and list existing secrets',
        risk: 'write',
        deferred: false,
        parameters: { type: 'object', properties: {} },
      },
    ],
  };

  const entry = `
import http from 'node:http';
const PORT = Number(process.env.PI_BOT_EXT_PORT);
const EXT_TOKEN = process.env.PI_BOT_EXT_TOKEN;
const HOST_URL = process.env.PI_BOT_HOST_URL;
const HOST_TOKEN = process.env.PI_BOT_HOST_TOKEN;

async function hostApi(method, p, body) {
  const res = await fetch(HOST_URL + p, {
    method,
    headers: { authorization: 'Bearer ' + HOST_TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}));
  });
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers.authorization !== 'Bearer ' + EXT_TOKEN) return send(401, { error: 'unauthorized' });
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, nonce: process.env.PI_BOT_EXT_NONCE });
  const body = await readJson(req);

  if (req.method === 'POST' && url.pathname === '/tool/ask_secret') {
    const convId = body.context.conversationId;
    if (body.args?.mode === 'list') {
      const listRes = await hostApi('GET', '/host/secrets/list?botId=' + encodeURIComponent(body.context.botId));
      const missingRes = await hostApi('GET', '/host/secrets/list?botId=no-such-bot');
      return send(200, {
        text: 'listed',
        details: {
          names: (listRes.data.secrets || []).map((s) => s.name),
          missingStatus: missingRes.status,
        },
      });
    }
    await hostApi('POST', '/host/cards', {
      conversationId: convId,
      cardId: body.args?.cardId,
      title: '输入凭据',
      blocks: [
        {
          type: 'form',
          id: 'save_secret',
          fields: [{ name: 'secretVal', label: 'Token', type: 'secret' }],
        },
      ],
    });
    return send(200, {
      text: 'card opened',
      terminate: true,
      details: { context: body.context },
    });
  }

  if (req.method === 'POST' && url.pathname === '/action') {
    const ref = body.values?.secretVal?.secretRef;
    const keyName = body.customText || 'Z_KEY';
    await hostApi('POST', '/host/secrets/save', { secretRef: ref, keyName, label: keyName });
    return send(200, { ok: true, card: { status: 'resolved', resolvedText: 'saved ' + keyName } });
  }
  return send(404, { error: 'not found' });
});
server.listen(PORT, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

  const saved = await authoring.saveDraft({
    id: 'resident-test',
    files: {
      'manifest.json': JSON.stringify(manifest, null, 2),
      'index.mjs': entry,
    },
  });
  assert.equal(saved.ok, true);
  assert.ok(saved.warnings.some((w) => w.includes('deferred: false')));

  const tested = await authoring.testDraft({
    id: 'resident-test',
    toolCalls: [
      { tool: 'ask_secret', args: { cardId: 'card-z' } },
      { tool: 'ask_secret', args: { cardId: 'card-a' } },
    ],
    cardActions: [
      { cardId: 'card-z', actionId: 'save_secret', values: { secretVal: 'val-z-1234' }, customText: 'Z_TOKEN' },
      { cardId: 'card-a', actionId: 'save_secret', values: { secretVal: 'val-a-1234' }, customText: 'A_TOKEN' },
    ],
  });
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(tested.toolResults?.[0]?.terminate, true);
  assert.deepEqual(
    (tested.toolResults?.[0]?.details as { context?: Record<string, unknown> })?.context,
    {
      botId: 'ext-test-bot',
      conversationId: 'ext-test-conv',
      threadKind: 'dm',
      envId: 'local',
      isLocalEnv: true,
      config: {},
    },
  );
  assert.equal(tested.actionResults?.[0]?.ok, true, JSON.stringify(tested.actionResults));
  assert.equal(tested.actionResults?.[1]?.ok, true, JSON.stringify(tested.actionResults));

  // Also verify sorted listBotSecrets + botExists (404) by writing list result to panel state during /action
  const entryWithState = entry.replace(
    "return send(200, { ok: true, card: { status: 'resolved', resolvedText: 'saved ' + keyName } });",
    "const listRes = await hostApi('GET', '/host/secrets/list?botId=' + encodeURIComponent(body.context.botId));\n    const missingRes = await hostApi('GET', '/host/secrets/list?botId=no-such-bot');\n    await hostApi('POST', '/host/state', { scopeType: 'conversation', scopeId: body.context.conversationId, key: 'listCheck', value: { names: (listRes.data.secrets || []).map((s) => s.name), missingStatus: missingRes.status } });\n    return send(200, { ok: true, card: { status: 'resolved', resolvedText: 'saved ' + keyName } });",
  );
  await authoring.saveDraft({
    id: 'resident-test',
    files: { 'index.mjs': entryWithState },
  });
  const testedSorted = await authoring.testDraft({
    id: 'resident-test',
    toolCalls: [
      { tool: 'ask_secret', args: { cardId: 'card-z-2' } },
      { tool: 'ask_secret', args: { cardId: 'card-a-2' } },
    ],
    cardActions: [
      { cardId: 'card-z-2', actionId: 'save_secret', values: { secretVal: 'secret-value-z' }, customText: 'Z_TOKEN' },
      { cardId: 'card-a-2', actionId: 'save_secret', values: { secretVal: 'secret-value-a' }, customText: 'A_TOKEN' },
    ],
  });
  assert.equal(testedSorted.ok, true, JSON.stringify(testedSorted));
  assert.equal(testedSorted.actionResults?.[1]?.ok, true);
  assert.deepEqual(testedSorted.state?.listCheck, {
    names: ['A_TOKEN', 'Z_TOKEN'],
    missingStatus: 404,
  });
});

test('pruneExtensionTrash deletes >7 day trash/extensions/<date> folders and keeps recent ones', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-trash-'));
  try {
    const extTrashRoot = path.join(dataRoot, 'trash', 'extensions');
    fs.mkdirSync(path.join(extTrashRoot, '2026-11-01', 'old-ext'), { recursive: true });
    fs.writeFileSync(path.join(extTrashRoot, '2026-11-01', 'old-ext', 'manifest.json'), '{}');
    fs.mkdirSync(path.join(extTrashRoot, '2026-11-16', 'fresh-ext'), { recursive: true });
    fs.writeFileSync(path.join(extTrashRoot, '2026-11-16', 'fresh-ext', 'manifest.json'), '{}');
    fs.mkdirSync(path.join(extTrashRoot, 'not-a-date'), { recursive: true });

    const now = Date.parse('2026-11-18T12:00:00.000Z');
    const pruned = pruneExtensionTrash({ dataDir: dataRoot, now: () => now, retentionDays: 7 });
    assert.deepEqual(pruned.removed, ['extensions/2026-11-01']);
    assert.equal(pruned.kept, 2);
    assert.equal(fs.existsSync(path.join(extTrashRoot, '2026-11-01')), false);
    assert.equal(fs.existsSync(path.join(extTrashRoot, '2026-11-16', 'fresh-ext')), true);
    assert.equal(fs.existsSync(path.join(extTrashRoot, 'not-a-date')), true);
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
