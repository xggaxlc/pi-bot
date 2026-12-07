import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { Hono } from 'hono';
import { registerProviders } from '../src/routes/providers.js';
import { readModelsJson, writeModelsJson } from '../src/domain/providers.js';
import { backfillMissingProviderCosts, refreshProviderCatalog } from '../src/domain/provider-refresh.js';
import { guardedFetch } from '../src/security/net-guard.js';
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
    if (mode === 'huge') { res.setHeader('content-type', 'application/json'); res.end(Buffer.alloc(5 * 1024 * 1024, 0x61)); return; }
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
    // 重定向一律不跟：只发 1 次请求，凭据不会跟着跳转走。
    seed(); mode = 'redirect';
    let beforeRedirect = calls;
    assert.equal((await refresh()).status, 502);
    assert.equal(calls - beforeRedirect, 1, '重定向必须一次都不跟（maxHops: 0）');
    // 超过 4 MB 的目录响应被中止，原文件不动。
    seed(); mode = 'huge';
    const snapshotHuge = fs.readFileSync(file, 'utf8');
    assert.equal((await refresh()).status, 502);
    assert.equal(fs.readFileSync(file, 'utf8'), snapshotHuge);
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
    // 用户自己保存的局域网端点（Ollama / vLLM / magpie 这类）必须能刷新，不再要求打开
    // PI_BOT_ALLOW_PRIVATE_FETCH —— 那是 web_fetch 的口子，不该变成「刷新模型」的前提。
    seed(); mode = 'ok';
    delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH;
    const requests = calls;
    const loopback = await refreshProviderCatalog('fixture', file);
    assert.ok(loopback.discovered > 0, '局域网模型目录端点必须能直连发现');
    assert.ok(calls > requests, '局域网端点没有真的发出请求');
    // allowPrivate 只对这次调用生效：同一个进程里别的路径（web_fetch / 订阅目录）仍然拒绝私网。
    const guardedCalls = calls;
    const stillGuarded = await guardedFetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(stillGuarded.ok, false);
    assert.equal(stillGuarded.ok ? '' : stillGuarded.kind, 'private', '默认路径的私网判定必须还在');
    assert.equal(calls, guardedCalls, '被拦下的请求不应发出去');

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
    // Pricing extraction & backfill: parse `/v1/models` `pricing` (USD/token -> $/1M) without overwriting user cost.
    let pricingMode = 'initial';
    const pricingServer = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        data: pricingMode === 'initial'
          ? [
              { id: 'priced-existing', context_window: 128000, pricing: { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003' } },
              { id: 'user-priced', pricing: { prompt: '0.000009', completion: '0.000018' } },
              { id: 'new-with-pricing', context_window: 256000, pricing: { prompt: '0.000002', completion: '0.000006', input_cache_read: '0.0000005', input_cache_write: '-1' } },
            ]
          : [],
      }));
    });
    await new Promise<void>((resolve) => pricingServer.listen(0, '127.0.0.1', resolve));
    try {
      const pricingPort = (pricingServer.address() as { port: number }).port;
      writeModelsJson({
        providers: {
          'magpie-like': {
            api: 'openai-responses',
            baseUrl: `http://127.0.0.1:${pricingPort}/v1`,
            apiKey: 'dummy',
            models: [
              { id: 'priced-existing', contextWindow: 128000 },
              { id: 'user-priced', cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
            ],
          },
        },
      }, file);
      const filled = await backfillMissingProviderCosts(file);
      assert.equal(filled, 1, 'backfill fills missing cost only');
      const afterBackfill = readModelsJson(file).providers!['magpie-like'].models as any[];
      assert.deepEqual(afterBackfill[0].cost, { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
      assert.deepEqual(afterBackfill[1].cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, 'existing user cost untouched');
      assert.equal(afterBackfill.length, 2, 'backfill does not add unconfigured models');

      const refreshed = await refreshProviderCatalog('magpie-like', file);
      assert.equal(refreshed.added, 1);
      const afterRefresh = readModelsJson(file).providers!['magpie-like'].models as any[];
      const addedModel = afterRefresh.find((m) => m.id === 'new-with-pricing');
      assert.deepEqual(addedModel?.cost, { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 });
    } finally {
      await new Promise<void>((resolve) => pricingServer.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
    if (priorPath === undefined) delete process.env.PI_MODELS_PATH; else process.env.PI_MODELS_PATH = priorPath;
    if (priorAllow === undefined) delete process.env.PI_BOT_ALLOW_PRIVATE_FETCH; else process.env.PI_BOT_ALLOW_PRIVATE_FETCH = priorAllow;
  }
});
