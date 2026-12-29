/**
 * Regression tests for GitHub issue #1220:
 * String model references in `ModelManager.resolve()` and `ModelManager.findModel()`
 * must match the full `${provider}/${id}` key first, and only fall back to the bare `id`
 * (and `findModel()` suffix match) when no full key matches.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-model-ref-resolve-data-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-model-ref-resolve-home-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_OFFLINE = '1';
process.env.HOME = home;
process.env.PI_MODELS_PATH = path.join(home, 'models.json');

interface RecordedRequest {
  url: string;
  model: string;
}

const requests: RecordedRequest[] = [];

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let model = '';
    try {
      model = String((JSON.parse(raw) as { model?: unknown }).model ?? '');
    } catch {
      // Non-JSON or empty body still records the endpoint hit.
    }
    requests.push({ url: req.url ?? '', model });
    // Fast switchable failure without pi-ai's 2+4+8s retry loop (same convention as fallback-model.test.ts).
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('ENETUNREACH');
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as { port: number }).port;

function buildModelsConfig(aaaaModelId: string) {
  const base = (prefix: string) => `http://127.0.0.1:${providerPort}/${prefix}/v1`;
  return {
    providers: {
      aaaa: {
        name: 'AAAA',
        baseUrl: base('aaaa'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [
          {
            id: aaaaModelId,
            name: 'AAAA Colliding Spare',
            contextWindow: 32_000,
            reasoning: false,
          },
        ],
      },
      fake: {
        name: 'Fake',
        baseUrl: base('fake'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [
          {
            id: 'fb-main',
            name: 'FB Main',
            contextWindow: 32_000,
            reasoning: true,
            thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'fb-spare',
            name: 'FB Spare',
            contextWindow: 32_000,
            reasoning: true,
            thinkingLevels: ['off', 'low', 'medium'],
          },
        ],
      },
      other: {
        name: 'Other',
        baseUrl: base('other'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [{ id: 'providerX/org/model', name: 'Other Slash Collision', contextWindow: 32_000 }],
      },
      providerX: {
        name: 'ProviderX',
        baseUrl: base('providerX'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [{ id: 'org/model', name: 'ProviderX Slash Model', contextWindow: 32_000 }],
      },
      'aaa-sfx': {
        name: 'Suffix Provider',
        baseUrl: base('aaa-sfx'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [
          { id: 'vendor/shared-leaf', name: 'Suffix Shared Leaf', contextWindow: 32_000 },
          { id: 'vendor/suffix-only', name: 'Suffix Only', contextWindow: 32_000 },
        ],
      },
      'zzz-bare': {
        name: 'Bare Provider',
        baseUrl: base('zzz-bare'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [{ id: 'shared-leaf', name: 'Exact Bare Leaf', contextWindow: 32_000 }],
      },
      dup1: {
        name: 'Dup 1',
        baseUrl: base('dup1'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [{ id: 'dup-id', name: 'Dup 1 Model', contextWindow: 32_000 }],
      },
      dup2: {
        name: 'Dup 2',
        baseUrl: base('dup2'),
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [{ id: 'dup-id', name: 'Dup 2 Model', contextWindow: 32_000 }],
      },
    },
  };
}

const MODELS_PATH = process.env.PI_MODELS_PATH;
fs.writeFileSync(MODELS_PATH, JSON.stringify(buildModelsConfig('fake/fb-spare')), { mode: 0o600 });

const { app, platform } = await import('../src/server.js');
const { AgentDoc } = await import('@earendil-works/pi-durable');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { createPlatformPlugin } = await import('../src/plugins/platform.js');
const ctx = BACKGROUND_CONTEXT;

const MAIN = { provider: 'fake', modelId: 'fb-main' };
const SPARE = { provider: 'fake', modelId: 'fb-spare' };

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

async function waitFor(predicate: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function errorTurns(conversationId: string): Promise<number> {
  const { entries } = await platform.transcriptWindow(conversationId);
  return entries.filter((entry) => entry.role === 'assistant' && Boolean(entry.error)).length;
}

async function notesOf(conversationId: string): Promise<string[]> {
  const { entries } = await platform.transcriptWindow(conversationId);
  return entries.filter((entry) => entry.role === 'note').map((entry) => entry.text);
}

const agentOf = (conversationId: string) =>
  platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), ctx);

async function send(botId: string, text: string): Promise<void> {
  const res = await app.request(`http://localhost/api/bots/${botId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
}

async function runFallbackSwitch(botId: string, label: string): Promise<void> {
  const dm = String((await platform.ensureDmThread(botId)).id);
  const start = requests.length;

  const firstFailed = await errorTurns(dm);
  await send(botId, `${label}: first attempt`);
  await waitFor(async () => (await errorTurns(dm)) > firstFailed, `${label} first turn failure`);

  const firstTurnReqs = requests.slice(start);
  assert.ok(firstTurnReqs.length > 0, `${label}: first turn must issue a request`);
  assert.deepEqual(
    firstTurnReqs.every((r) => r.url === '/fake/v1/chat/completions' && r.model === 'fb-main'),
    true,
    `${label}: first turn must hit fake/fb-main, got ${JSON.stringify(firstTurnReqs)}`,
  );

  const beforeSecond = requests.length;
  const secondFailed = await errorTurns(dm);
  await send(botId, `${label}: retry after primary failure`);
  await waitFor(async () => (await errorTurns(dm)) > secondFailed, `${label} second turn failure`);

  const secondTurnReqs = requests.slice(beforeSecond);
  assert.ok(secondTurnReqs.length > 0, `${label}: second turn must issue a request`);
  assert.deepEqual(
    secondTurnReqs.every((r) => r.url === '/fake/v1/chat/completions' && r.model === 'fb-spare'),
    true,
    `${label}: fallback must hit /fake/v1/chat/completions with model fb-spare, got ${JSON.stringify(secondTurnReqs)}`,
  );
  assert.deepEqual((await agentOf(dm))?.model, SPARE, `${label}: pi.agent.model must point to fake/fb-spare`);
  assert.deepEqual(await notesOf(dm), ['主模型不可用，这个会话用 fake/fb-spare。']);
}

test('fixture ordering places colliding bare ids before full provider/id matches', () => {
  const all = platform.models.models.getAllModels();
  const chat = platform.models.models.getModels();
  const idx = (list: ReadonlyArray<{ provider: string; id: string }>, p: string, id: string) =>
    list.findIndex((m) => m.provider === p && m.id === id);

  assert.ok(idx(all, 'aaaa', 'fake/fb-spare') >= 0);
  assert.ok(idx(all, 'fake', 'fb-spare') > idx(all, 'aaaa', 'fake/fb-spare'));
  assert.ok(idx(chat, 'aaaa', 'fake/fb-spare') >= 0);
  assert.ok(idx(chat, 'fake', 'fb-spare') > idx(chat, 'aaaa', 'fake/fb-spare'));
  assert.ok(idx(all, 'other', 'providerX/org/model') < idx(all, 'providerX', 'org/model'));
  assert.ok(idx(chat, 'aaa-sfx', 'vendor/shared-leaf') < idx(chat, 'zzz-bare', 'shared-leaf'));
});

test('resolve() prefers full provider/id before bare id and preserves existing fallbacks', () => {
  assert.deepEqual(platform.models.resolve('fake/fb-spare'), { provider: 'fake', modelId: 'fb-spare' });
  assert.deepEqual(platform.models.resolve('  fake/fb-spare  '), { provider: 'fake', modelId: 'fb-spare' });
  assert.deepEqual(platform.models.resolve('aaaa/fake/fb-spare'), { provider: 'aaaa', modelId: 'fake/fb-spare' });
  assert.deepEqual(platform.models.resolve('fb-spare'), { provider: 'fake', modelId: 'fb-spare' });

  // Model id containing '/'
  assert.deepEqual(platform.models.resolve('providerX/org/model'), { provider: 'providerX', modelId: 'org/model' });
  assert.deepEqual(
    platform.models.resolve('other/providerX/org/model'),
    { provider: 'other', modelId: 'providerX/org/model' },
  );
  assert.deepEqual(platform.models.resolve('org/model'), { provider: 'providerX', modelId: 'org/model' });

  // Bare id matching multiple providers keeps first catalog match (existing behavior)
  assert.deepEqual(platform.models.resolve('dup-id'), { provider: 'dup1', modelId: 'dup-id' });

  // Object form and empty input remain unchanged
  assert.deepEqual(platform.models.resolve({ provider: 'fake', modelId: 'fb-spare' }), SPARE);
  assert.deepEqual(
    platform.models.resolve({ provider: 'aaaa', modelId: 'fake/fb-spare' }),
    { provider: 'aaaa', modelId: 'fake/fb-spare' },
  );
  assert.equal(platform.models.resolve('   '), undefined);
  assert.equal(platform.models.resolve(undefined), undefined);

  // defaultModelRef() reads model.default string through resolve()
  writeGlobalSettings({ 'model.default': 'fake/fb-spare' });
  try {
    assert.deepEqual(platform.models.defaultModelRef(), SPARE);
  } finally {
    writeGlobalSettings({ 'model.default': null });
  }
});

test('findModel() prefers full provider/id, then bare id, then suffix fallback', () => {
  const full = platform.models.findModel('fake/fb-spare');
  assert.equal(full?.provider, 'fake');
  assert.equal(full?.id, 'fb-spare');

  const colliding = platform.models.findModel('aaaa/fake/fb-spare');
  assert.equal(colliding?.provider, 'aaaa');
  assert.equal(colliding?.id, 'fake/fb-spare');

  const bare = platform.models.findModel('fb-spare');
  assert.equal(bare?.provider, 'fake');
  assert.equal(bare?.id, 'fb-spare');

  // Model id containing '/'
  const slash = platform.models.findModel('providerX/org/model');
  assert.equal(slash?.provider, 'providerX');
  assert.equal(slash?.id, 'org/model');

  // Bare id beats suffix match even when suffix entry appears earlier
  const bareOverSuffix = platform.models.findModel('shared-leaf');
  assert.equal(bareOverSuffix?.provider, 'zzz-bare');
  assert.equal(bareOverSuffix?.id, 'shared-leaf');

  // Suffix-only fallback still works
  const suffixOnly = platform.models.findModel('suffix-only');
  assert.equal(suffixOnly?.provider, 'aaa-sfx');
  assert.equal(suffixOnly?.id, 'vendor/suffix-only');

  // Thinking level helpers delegate to findModel()
  assert.deepEqual(platform.models.supportedThinkingLevels('fake/fb-spare'), ['off', 'low', 'medium']);
  assert.equal(platform.models.clampThinkingLevel('fake/fb-spare', 'xhigh'), 'medium');

  // Object form, ACP guard, and empty input remain unchanged
  assert.equal(platform.models.findModel(SPARE)?.provider, 'fake');
  assert.equal(platform.models.findModel('acp:fake/fb-spare'), undefined);
  assert.equal(platform.models.findModel('   '), undefined);
});

test('POST /api/bots object primary/fallback routes switch request to fake/fb-spare', async () => {
  const res = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'POST Collision Bot', model: MAIN, fallbackModel: SPARE }),
  });
  const body = (await res.json()) as { id: string; model?: unknown; fallbackModel?: string };
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body.model, MAIN);
  assert.equal(body.fallbackModel, 'fake/fb-spare');

  await runFallbackSwitch(body.id, 'POST');
});

test('PATCH /api/bots/:id object primary/fallback routes switch request to fake/fb-spare', async () => {
  const created = await app.request('http://localhost/api/bots', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'PATCH Collision Bot', model: MAIN }),
  });
  const bot = (await created.json()) as { id: string };
  assert.equal(created.status, 200);

  const patched = await app.request(`http://localhost/api/bots/${bot.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MAIN, fallbackModel: SPARE }),
  });
  const body = (await patched.json()) as { id: string; model?: unknown; fallbackModel?: string };
  assert.equal(patched.status, 200, JSON.stringify(body));
  assert.deepEqual(body.model, MAIN);
  assert.equal(body.fallbackModel, 'fake/fb-spare');

  await runFallbackSwitch(bot.id, 'PATCH');
});

test('platform tool bots.create / bots.update prefer full provider/id over a colliding bare id', async () => {
  const tool = createPlatformPlugin((platform as any).services).tools?.[0];
  assert.ok(tool);
  const run = (args: Record<string, unknown>) => (tool.execute as any)(args);

  const created = await run({
    action: 'bots.create',
    name: 'Tool Collision Bot',
    id: 'tool-collision-bot',
    model: 'fake/fb-spare',
    fallbackModel: 'fake/fb-spare',
  });
  assert.ok(!created.isError, created.output[0]?.text);
  const afterCreate = platform.store.getBot('tool-collision-bot')!;
  assert.deepEqual(afterCreate.model, SPARE);
  assert.equal(afterCreate.fallbackModel, 'fake/fb-spare');

  // The colliding model stays reachable by its own full key.
  const toColliding = await run({
    action: 'bots.update',
    id: 'tool-collision-bot',
    model: 'aaaa/fake/fb-spare',
    fallbackModel: 'aaaa/fake/fb-spare',
  });
  assert.ok(!toColliding.isError, toColliding.output[0]?.text);
  const afterColliding = platform.store.getBot('tool-collision-bot')!;
  assert.deepEqual(afterColliding.model, { provider: 'aaaa', modelId: 'fake/fb-spare' });
  assert.equal(afterColliding.fallbackModel, 'aaaa/fake/fb-spare');

  const back = await run({
    action: 'bots.update',
    id: 'tool-collision-bot',
    model: 'fake/fb-spare',
    fallbackModel: 'fake/fb-spare',
  });
  assert.ok(!back.isError, back.output[0]?.text);
  const afterBack = platform.store.getBot('tool-collision-bot')!;
  assert.deepEqual(afterBack.model, SPARE);
  assert.equal(afterBack.fallbackModel, 'fake/fb-spare');

  // Bare id fallback still works, including ids shared by several providers (first match wins).
  const bare = await run({ action: 'bots.update', id: 'tool-collision-bot', model: 'fb-main', fallbackModel: 'dup-id' });
  assert.ok(!bare.isError, bare.output[0]?.text);
  const afterBare = platform.store.getBot('tool-collision-bot')!;
  assert.deepEqual(afterBare.model, MAIN);
  assert.equal(afterBare.fallbackModel, 'dup1/dup-id');
});

test('control: renaming the colliding aaaa model keeps fallback routing on fake/fb-spare', async () => {
  fs.writeFileSync(MODELS_PATH, JSON.stringify(buildModelsConfig('other-spare')), { mode: 0o600 });
  await platform.models.reload();
  try {
    const res = await app.request('http://localhost/api/bots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Control Bot', model: MAIN, fallbackModel: SPARE }),
    });
    const body = (await res.json()) as { id: string; fallbackModel?: string };
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.fallbackModel, 'fake/fb-spare');

    await runFallbackSwitch(body.id, 'control');
  } finally {
    fs.writeFileSync(MODELS_PATH, JSON.stringify(buildModelsConfig('fake/fb-spare')), { mode: 0o600 });
    await platform.models.reload();
  }
});
