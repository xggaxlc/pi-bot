import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { Hono } from 'hono';
import { registerProviders } from '../src/routes/providers.js';
import { readModelsJson, writeModelsJson } from '../src/domain/providers.js';
import { refreshProviderCatalog } from '../src/domain/provider-refresh.js';
import type { Platform } from '../src/runtime/platform.js';

// Local fake endpoint only: no account, real key, broker, or external request.
test('provider refresh: real discovery, additive persistence, safe failures and credential isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-'));
  const file = path.join(dir, 'models.json');
  const priorPath = process.env.PI_MODELS_PATH;
  const priorAllow = process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
  process.env.PI_MODELS_PATH = file;
  process.env.PI_BOT_ALLOW_PRIVATE_FETCH = '1';
  let mode = 'ok';
  let calls = 0;
  let auth = '';
  const secret = 'fake-refresh-secret';
  const server = http.createServer((req, res) => {
    calls++;
    auth = String(req.headers.authorization);
    assert.equal(req.url, '/v1/models');
    if (mode === 'edit') {
      const latest = readModelsJson(file);
      (latest.providers!.fixture.models as any[])[0].name = 'Edited during discovery';
      writeModelsJson(latest, file);
    }
    if (mode === 'connection') {
      const changed = readModelsJson(file);
      changed.providers!.fixture.apiKey = 'changed-fake-key';
      writeModelsJson(changed, file);
    }
    if (mode === 'delete') writeModelsJson({ providers: {} }, file);
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://127.0.0.1:1/steal' }); res.end(); return; }
    if (mode === 'error') { res.writeHead(401); res.end(secret); return; }
    res.setHeader('content-type', 'application/json');
    res.end(mode === 'malformed' ? '{' : JSON.stringify(mode === 'empty' ? { data: [] } : { data: [
      { id: 'old', reasoning_levels: ['low'] },
      { id: 'future-unlisted-model' },
      { id: 'future-unlisted-model' },
      { id: 'declared-levels', reasoning_levels: ['low', 'high'] },
      { id: 'with-output-limit', context_window: 1000000, max_output_tokens: 384000, reasoning_levels: ['low', 'high', 'max'] },
    ] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const seed = () => writeModelsJson({ providers: { fixture: {
    api: 'openai-completions', apiKey: secret, baseUrl: `http://127.0.0.1:${port}/v1`,
    models: [
      { id: 'old', name: 'User label', reasoning: true, thinkingLevels: ['max'], compat: { supportsStore: false }, cost: { input: 7, output: 8, cacheRead: 1, cacheWrite: 2 } },
      { id: 'absent-remotely', contextWindow: 123456 },
    ],
  }, other: { api: 'openai-completions', baseUrl: 'https://example.invalid/v1', apiKey: 'other-fake-secret', models: [{ id: 'untouched' }] } }, visibility: ['fixture/old'] }, file);
  let reloads = 0;
  const app = new Hono();
  registerProviders(app, { reloadModels: async () => { reloads++; } } as unknown as Platform);
  const refresh = () => app.request('/api/providers/fixture/refresh-models', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  try {
    seed();
    const before = readModelsJson(file);
    const res = await refresh();
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(secret));
    assert.equal(calls, 1); // Negative control: merely re-reading cached config cannot pass.
    assert.equal(auth, `Bearer ${secret}`);
    assert.equal(reloads, 1);
    const response = JSON.parse(text);
    assert.equal(response.added, 3);
    assert.deepEqual(Object.keys(response).sort(), ['added', 'discovered', 'unknown']);
    // Exercise the actual runtime parser/catalog too, not just a fake reload hook.
    const { ModelManager } = await import('../src/runtime/models.js');
    const manager = new ModelManager();
    await manager.init();
    assert.equal(manager.models.getError(), undefined);
    assert.ok(manager.list().some((m) => m.id === 'future-unlisted-model'));
    assert.ok(manager.list().some((m) => m.id === 'absent-remotely'));
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'fixture', modelId: 'declared-levels' }), ['off', 'low', 'high']);
    const after = readModelsJson(file);
    assert.deepEqual(after.providers!.other, before.providers!.other);
    assert.deepEqual(after.visibility, before.visibility);
    const models = after.providers!.fixture.models as any[];
    assert.deepEqual(models.slice(0, 2), before.providers!.fixture.models);
    const unknown = models.find((m) => m.id === 'future-unlisted-model');
    assert.deepEqual(unknown, {
      id: 'future-unlisted-model',
      name: 'future-unlisted-model',
      catalogMetadata: 'unknown',
      // Bookkeeping for the startup heal (issue #494): the values this writer itself put there.
      catalogBaseline: { name: 'future-unlisted-model' },
    });
    const known = models.find((m) => m.id === 'declared-levels');
    assert.deepEqual(known.thinkingLevels, ['low', 'high']);
    assert.equal(known.thinkingLevelMap.max, null);
    const withOutput = models.find((m) => m.id === 'with-output-limit');
    assert.equal(withOutput.contextWindow, 1000000);
    assert.equal(withOutput.maxTokens, 384000);
    assert.deepEqual(withOutput.catalogBaseline, {
      name: 'with-output-limit',
      contextWindow: 1000000,
      maxTokens: 384000,
    });
    assert.equal(manager.models.getModel('fixture', 'with-output-limit')?.maxTokens, 384000);
    const again = await refresh();
    assert.equal((await again.json() as any).added, 0);
    assert.equal(calls, 2);
    for (const failure of ['error', 'malformed', 'empty', 'redirect']) {
      mode = failure;
      const snapshot = fs.readFileSync(file, 'utf8');
      const failed = await refresh();
      assert.equal(failed.status, 502);
      assert.ok(!(await failed.text()).includes(secret));
      assert.equal(fs.readFileSync(file, 'utf8'), snapshot);
    }
    seed(); mode = 'edit'; await refresh();
    assert.equal((readModelsJson(file).providers!.fixture.models as any[])[0].name, 'Edited during discovery');
    seed(); mode = 'connection'; assert.equal((await refresh()).status, 502);
    assert.equal((readModelsJson(file).providers!.fixture.models as any[]).length, 2);
    assert.equal(readModelsJson(file).providers!.fixture.apiKey, 'changed-fake-key');
    seed(); mode = 'ok';
    const parallel = await Promise.all([refresh(), refresh()]);
    assert.deepEqual((await Promise.all(parallel.map(async (r) => (await r.json() as any).added))).sort(), [0, 3]);
    seed(); mode = 'delete'; assert.equal((await refresh()).status, 502);
    assert.deepEqual(readModelsJson(file), { providers: {} });
    assert.equal((await refresh()).status, 404);
    seed(); mode = 'ok';
    delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
    const requests = calls;
    await assert.rejects(refreshProviderCatalog('fixture', file));
    assert.equal(calls, requests, 'SSRF rejects loopback before sending credentialed request');

    process.env.PI_BOT_ALLOW_PRIVATE_FETCH = '1';
    writeModelsJson({ providers: { openai: {
      api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: secret,
    } } }, file);
    await refreshProviderCatalog('openai', file);
    const official = readModelsJson(file).providers!.openai.models as any[];
    assert.ok(official.length > 4, 'implicit built-in models are preserved');
    assert.ok(official.every((m) => !m.baseUrl && !m.api && !m.provider), 'catalog seeding must not bypass saved proxy routing');
    await manager.reload();
    assert.equal(manager.models.getError(), undefined);
    const first = manager.models.getModel('openai', official[0].id);
    assert.equal(first?.baseUrl, `http://127.0.0.1:${port}/v1`);
    assert.equal(first?.api, 'openai-completions');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
    if (priorPath === undefined) delete process.env.PI_MODELS_PATH; else process.env.PI_MODELS_PATH = priorPath;
    if (priorAllow === undefined) delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH; else process.env.PI_BOT_ALLOW_PRIVATE_FETCH = priorAllow;
  }
});
