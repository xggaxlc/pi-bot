import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 1. Strictly isolated test directories
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-providers-test-'));
const data = path.join(testDir, 'data');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });

const modelsJsonPath = path.join(testDir, 'models.json');
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsJsonPath;

// Seed initial models.json with team-gateway configuration
const initialMagpieConfig = {
  $schema: 'https://pi.agent/models.json',
  providers: {
    'team-gateway': {
      name: 'Team Gateway',
      api: 'openai-completions',
      apiKey: 'team-gateway-secret-test-key-9999',
      baseUrl: 'http://127.0.0.1:3425/v1',
      compat: {
        sendSessionAffinityHeaders: true,
      },
      models: [
        {
          id: 'remote-gateway/opencode-go/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash · Remote team-gateway',
          contextWindow: 1000000,
          reasoning: true,
        },
      ],
    },
  },
};
fs.writeFileSync(modelsJsonPath, JSON.stringify(initialMagpieConfig, null, 2), { mode: 0o600 });

// 2. Mock HTTP server for probe endpoint testing
let mockProbeStatus = 200;
let lastProbeRequestHeaders: Record<string, string | string[] | undefined> = {};
let lastProbeUrl = '';

const mockServer = http.createServer((req, res) => {
  lastProbeUrl = req.url || '';
  lastProbeRequestHeaders = req.headers;
  res.writeHead(mockProbeStatus, { 'content-type': 'application/json' });
  if (mockProbeStatus === 200) {
    res.end(
      JSON.stringify({
        object: 'list',
        data: [
          {
            id: 'mock-model',
            display_name: 'Mock Model Display',
            context_window: 1000000,
            max_output_tokens: 384000,
            reasoning: true,
            reasoning_levels: ['low', 'high', 'max'],
          },
          {
            id: 'mock-simple',
            name: 'Mock Simple',
            context_length: 32768,
            reasoning: false,
          },
        ],
      }),
    );
  } else {
    res.end(JSON.stringify({ error: { message: 'Invalid API Key' } }));
  }
});

await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const mockServerAddress = mockServer.address() as { port: number };
const mockBaseUrl = `http://127.0.0.1:${mockServerAddress.port}/v1`;

const { app, platform } = await import('../src/server.js');
const { readModelsJson } = await import('../src/domain/providers.js');

after(async () => {
  await platform.stop();
  mockServer.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('GET /api/providers returns configured providers without leaking raw apiKey', async () => {
  const res = await app.request('/api/providers');
  assert.equal(res.status, 200);

  const providers = (await res.json()) as any[];
  assert.ok(Array.isArray(providers));
  assert.equal(providers.length, 1);

  const gateway = providers.find((p) => p.id === 'team-gateway');
  assert.ok(gateway);
  assert.equal(gateway.name, 'Team Gateway');
  assert.equal(gateway.api, 'openai-completions');
  assert.equal(gateway.baseUrl, 'http://127.0.0.1:3425/v1');
  assert.equal(gateway.hasKey, true);

  // CRITICAL: Raw apiKey MUST NOT be leaked in the response
  assert.equal(gateway.apiKey, undefined);
  assert.ok(gateway.apiKeyMask);
  assert.ok(gateway.apiKeyMask.includes('...') || gateway.apiKeyMask.includes('•'));
  assert.equal(gateway.apiKeyEnv, undefined);

  // Models summary
  assert.ok(Array.isArray(gateway.models));
  assert.equal(gateway.models.length, 1);
  assert.equal(gateway.models[0].id, 'remote-gateway/opencode-go/deepseek-v4.1-flash');
  assert.equal(gateway.models[0].contextWindow, 1000000);
  assert.equal(gateway.models[0].reasoning, true);
});

test('PUT /api/providers/:id validates parameters properly', async () => {
  // 1. Invalid provider id
  const resInvalidId = await app.request('/api/providers/invalid%2Fid', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'test' }),
  });
  assert.equal(resInvalidId.status, 400);

  // 2. Unsupported API protocol
  const resInvalidApi = await app.request('/api/providers/test-bad-api', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api: 'unsupported-proto', models: [{ id: 'm1' }] }),
  });
  assert.equal(resInvalidApi.status, 400);
  const errJson = (await resInvalidApi.json()) as { error: string };
  assert.match(errJson.error, /不支持的 API 协议类型/);

  // 3. Custom provider with empty models array is rejected
  const resEmptyModels = await app.request('/api/providers/custom-unregistered', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Custom',
      api: 'openai-completions',
      models: [],
    }),
  });
  assert.equal(resEmptyModels.status, 400);
  const errModelsJson = (await resEmptyModels.json()) as { error: string };
  assert.match(errModelsJson.error, /自定义模型厂商必须提供至少一个模型配置/);
});

test('PUT /api/providers/:id adds a known provider with $ENV_VAR key, preserving existing providers and hot-reloads', async () => {
  // Add deepseek (a known built-in provider in pi-ai) with $ENV_NAME
  const res = await app.request('/api/providers/deepseek', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'DeepSeek Official',
      apiKey: '$DEEPSEEK_API_KEY',
    }),
  });

  assert.equal(res.status, 200);
  const updated = (await res.json()) as any;
  assert.equal(updated.id, 'deepseek');
  assert.equal(updated.name, 'DeepSeek Official');
  assert.equal(updated.hasKey, true);
  assert.equal(updated.apiKeyEnv, '$DEEPSEEK_API_KEY');
  assert.equal(updated.apiKeyMask, '$DEEPSEEK_API_KEY');
  assert.equal(updated.apiKey, undefined);

  // Verify atomic persistence in models.json on disk: team-gateway MUST still be intact!
  const onDisk = readModelsJson(modelsJsonPath);
  assert.ok(onDisk.providers?.['team-gateway'], 'existing team-gateway provider must be preserved intact');
  assert.ok(
    (onDisk.providers?.['team-gateway'] as any)?.apiKey,
    'team-gateway apiKey must not be corrupted or lost',
  );
  assert.ok(onDisk.providers?.deepseek);
  assert.equal((onDisk.providers?.deepseek as any)?.apiKey, '$DEEPSEEK_API_KEY');

  // Verify file mode on disk is restricted (0o600)
  const stat = fs.statSync(modelsJsonPath);
  assert.equal(stat.mode & 0o777, 0o600, 'models.json must have secure 0o600 permissions');

  // Verify hot-reload: platform.models.list() now includes deepseek models immediately
  const models = platform.models.list();
  const deepseekModels = models.filter((m) => m.provider === 'deepseek');
  assert.ok(deepseekModels.length > 0, 'hot-reloaded models must include deepseek built-in models');
  assert.ok(deepseekModels.some((m) => m.id === 'deepseek-flash' || m.id.includes('deepseek')));
});

test('PUT /api/providers/:id creates a custom provider with models, and preserves key on subsequent update', async () => {
  // 1. Create custom provider with custom models
  const resCreate = await app.request('/api/providers/custom-company-llm', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Company Internal LLM',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'sk-internal-secret-token-abcdef',
      models: [
        {
          id: 'company-fast-v1',
          name: 'Company Fast V1',
          contextWindow: 64000,
          reasoning: true,
        },
      ],
    }),
  });
  assert.equal(resCreate.status, 200);
  const created = (await resCreate.json()) as any;
  assert.equal(created.id, 'custom-company-llm');
  assert.equal(created.hasKey, true);
  assert.equal(created.apiKeyMask, 'sk-...cdef');
  assert.equal(created.apiKey, undefined);

  // Verify hot-reload includes custom-fast-v1
  const modelsAfterAdd = platform.models.list();
  assert.ok(modelsAfterAdd.some((m) => m.provider === 'custom-company-llm' && m.id === 'company-fast-v1'));

  // 2. Update provider without sending apiKey (or sending the mask string)
  const resUpdate = await app.request('/api/providers/custom-company-llm', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Company Internal LLM (Renamed)',
      apiKey: created.apiKeyMask, // User didn't change the masked key
      models: [
        {
          id: 'company-fast-v1',
          name: 'Company Fast V1 Updated',
          contextWindow: 128000,
          reasoning: true,
        },
      ],
    }),
  });
  assert.equal(resUpdate.status, 200);

  // Check on disk: the real secret key was NOT overwritten with the mask string!
  const onDisk = readModelsJson(modelsJsonPath);
  assert.equal(
    (onDisk.providers?.['custom-company-llm'] as any)?.apiKey,
    'sk-internal-secret-token-abcdef',
    'omitted/masked key submission must preserve existing raw secret',
  );
  assert.equal((onDisk.providers?.['custom-company-llm'] as any)?.name, 'Company Internal LLM (Renamed)');
});

test('POST /api/providers/:id/probe verifies connectivity without mutating configuration', async () => {
  // 1. Success probe against mock server
  mockProbeStatus = 200;
  const resOk = await app.request('/api/providers/custom-company-llm/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: mockBaseUrl,
      apiKey: 'test-key-123',
    }),
  });
  assert.equal(resOk.status, 200);
  const jsonOk = (await resOk.json()) as any;
  assert.equal(jsonOk.ok, true);
  assert.equal(jsonOk.status, 200);
  assert.equal(lastProbeUrl, '/v1/models');
  assert.ok(String(lastProbeRequestHeaders['authorization']).startsWith('Bearer '));

  // 2. Auth error probe
  mockProbeStatus = 401;
  const resAuthErr = await app.request('/api/providers/custom-company-llm/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: mockBaseUrl,
      apiKey: 'bad-key',
    }),
  });
  assert.equal(resAuthErr.status, 200);
  const jsonAuthErr = (await resAuthErr.json()) as any;
  assert.equal(jsonAuthErr.ok, false);
  assert.equal(jsonAuthErr.status, 401);
  assert.match(jsonAuthErr.error, /HTTP 401/);

  // 3. Network connection refused probe (non-existent port)
  const resNetErr = await app.request('/api/providers/custom-company-llm/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: 'http://127.0.0.1:49999/v1',
    }),
  });
  assert.equal(resNetErr.status, 200);
  const jsonNetErr = (await resNetErr.json()) as any;
  assert.equal(jsonNetErr.ok, false);
  assert.equal(jsonNetErr.status, 0);
  assert.ok(jsonNetErr.error);

  // Ensure probe never changed models.json on disk
  const onDisk = readModelsJson(modelsJsonPath);
  assert.equal((onDisk.providers?.['custom-company-llm'] as any)?.baseUrl, 'http://127.0.0.1:8080/v1');
});

test('DELETE /api/providers/:id removes provider and hot-reloads catalog', async () => {
  const res = await app.request('/api/providers/custom-company-llm', {
    method: 'DELETE',
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.ok, true);
  assert.equal(json.id, 'custom-company-llm');

  // Verify removed from models.json on disk
  const onDisk = readModelsJson(modelsJsonPath);
  assert.equal(onDisk.providers?.['custom-company-llm'], undefined);
  assert.ok(onDisk.providers?.['team-gateway'], 'team-gateway must still remain');
  assert.ok(onDisk.providers?.deepseek, 'deepseek must still remain');

  // Verify hot-reload removes models from platform.models.list()
  const models = platform.models.list();
  assert.equal(
    models.some((m) => m.provider === 'custom-company-llm'),
    false,
    'deleted provider models must no longer appear in catalog',
  );
});

test('POST /api/providers/fetch-models pulls models and metadata correctly', async () => {
  mockProbeStatus = 200;
  const res = await app.request('/api/providers/fetch-models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: mockBaseUrl,
      apiKey: 'test-key',
    }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.ok, true);
  assert.equal(json.models.length, 2);
  assert.equal(json.models[0].id, 'mock-model');
  assert.equal(json.models[0].name, 'Mock Model Display');
  assert.equal(json.models[0].contextWindow, 1000000);
  assert.equal(json.models[0].maxTokens, 384000);
  assert.equal(json.models[0].reasoning, true);
  assert.deepEqual(json.models[0].thinkingLevels, ['low', 'high', 'max']);
  assert.deepEqual(json.models[0].thinkingLevelMap, {
    minimal: null,
    low: 'low',
    medium: null,
    high: 'high',
    xhigh: null,
    max: 'max',
  });

  assert.equal(json.models[1].id, 'mock-simple');
  assert.equal(json.models[1].name, 'Mock Simple');
  assert.equal(json.models[1].contextWindow, 32768);
  assert.equal(json.models[1].maxTokens, undefined);
  assert.equal(json.models[1].reasoning, false);
});

test('GET /api/providers/presets exposes all pi-ai built-in providers and supports openai-responses', async () => {
  const res = await app.request('/api/providers/presets');
  assert.equal(res.status, 200);
  const presets = (await res.json()) as Array<{
    id: string;
    apiProtocol: string;
    defaultBaseUrl?: string;
    envKeyHint?: string;
    modelCount: number;
  }>;
  assert.ok(Array.isArray(presets));
  assert.ok(presets.length >= 35, `expected all pi-ai built-in chat providers, got ${presets.length}`);

  const byId = new Map(presets.map((p) => [p.id, p]));
  assert.equal(byId.get('openai')?.apiProtocol, 'openai-responses');
  assert.equal(byId.get('openai')?.supportsApiKey, true);
  assert.equal(byId.get('openai')?.supportsOAuth, true);
  assert.equal(byId.get('openai-codex')?.supportsApiKey, false);
  assert.equal(byId.get('openai-codex')?.supportsOAuth, true);
  assert.equal(byId.get('openai-codex')?.isSubscription, true);
  assert.equal(byId.get('xai')?.apiProtocol, 'openai-responses');
  assert.ok(byId.has('opencode-go'));
  assert.ok(byId.has('kimi-coding'));
  assert.ok(byId.has('zai-coding-cn'));
  assert.equal(byId.has('typesafe'), false, 'zero-model classifier provider should not be listed');

  // Built-in provider from pi-ai (e.g. opencode-go) can be saved without explicit models
  const putPresetRes = await app.request('/api/providers/opencode-go', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'OpenCode Go',
      api: 'openai-completions',
      apiKey: '$OPENCODE_API_KEY',
    }),
  });
  assert.equal(putPresetRes.status, 200);
  const models = platform.models.list();
  assert.ok(models.some((m) => m.provider === 'opencode-go' && m.id === 'deepseek-v4.1-flash'));

  // Custom provider using openai-responses protocol is accepted
  const putResponsesRes = await app.request('/api/providers/custom-responses', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Custom Responses',
      api: 'openai-responses',
      baseUrl: 'http://127.0.0.1:8080/v1',
      models: [{ id: 'gpt-5.4' }],
    }),
  });
  assert.equal(putResponsesRes.status, 200);
});

test('provider-probe resolves google v1beta and opencode-go protocol-specific URLs without duplication', async () => {
  const { defaultBaseUrl, resolveProviderModelsRequest } = await import('../src/domain/provider-probe.js');

  assert.equal(
    defaultBaseUrl('opencode-go', 'openai-completions'),
    'https://opencode.ai/inference/go/openai/v1',
  );
  assert.equal(
    defaultBaseUrl('opencode-go', 'anthropic-messages'),
    'https://opencode.ai/inference/go/anthropic',
  );

  const opencodeReq = resolveProviderModelsRequest({
    providerId: 'opencode-go',
    saved: { apiKey: 'test-key' },
    draft: { api: 'openai-completions' },
  });
  assert.equal(opencodeReq.url, 'https://opencode.ai/inference/go/openai/v1/models');

  const googleReq = resolveProviderModelsRequest({
    providerId: 'google',
    saved: { apiKey: 'gem-key' },
  });
  assert.equal(googleReq.url, 'https://generativelanguage.googleapis.com/v1beta/models');
});

test('POST /api/providers/sync-catalog returns model count safely without network in test mode', async () => {
  const res = await app.request('/api/providers/sync-catalog', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as { ok: boolean; modelCount: number };
  assert.equal(data.ok, true);
  assert.equal(typeof data.modelCount, 'number');
});

test('PUT /api/providers/:id clears the unknown-capability marker only when catalogMetadata is sent as null', async () => {
  const readModels = () =>
    JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).providers['meta-probe'].models as Record<string, unknown>[];
  const save = (models: unknown[]) => app.request('/api/providers/meta-probe', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Meta Probe', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', models }),
  });

  // 1) 未核实的型号：持久化成 catalogMetadata: 'unknown'（此时在 UI 里不可选）
  assert.equal((await save([{ id: 'gpt-6-astra', catalogMetadata: 'unknown' }])).status, 200);
  assert.equal(readModels()[0].catalogMetadata, 'unknown');

  // 2) 不带这个字段 = 不改状态：保存别的字段不能顺手把「待核实」洗成可选
  assert.equal((await save([{ id: 'gpt-6-astra' }])).status, 200);
  assert.equal(readModels()[0].catalogMetadata, 'unknown');

  // 3) 显式 null = 用户已在编辑弹窗里核实过，删掉标记后模型才可选
  assert.equal((await save([{ id: 'gpt-6-astra', catalogMetadata: null }])).status, 200);
  assert.equal('catalogMetadata' in readModels()[0], false);
});


test('PUT/GET /api/providers round-trips maxTokens, preserves/clears safely, and feeds streamSimple payload', async () => {
  const createRes = await app.request('/api/providers/max-tokens-probe', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Max Tokens Probe',
      api: 'openai-responses',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'dummy',
      models: [
        {
          id: 'openkodo/deepseek-v4.1-flash-1017',
          contextWindow: 1000000,
          maxTokens: 384000,
          reasoning: true,
        },
        {
          id: 'default-cap-model',
          contextWindow: 1000000,
          reasoning: true,
        },
      ],
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as any;
  assert.equal(created.models[0].maxTokens, 384000);
  assert.equal(created.models[1].maxTokens, undefined);

  // Partial update omitting maxTokens must keep the saved 384000 intact.
  const partialRes = await app.request('/api/providers/max-tokens-probe', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      models: [
        { id: 'openkodo/deepseek-v4.1-flash-1017', name: 'DeepSeek OpenKodo' },
        { id: 'default-cap-model' },
      ],
    }),
  });
  assert.equal(partialRes.status, 200);
  const partial = (await partialRes.json()) as any;
  assert.equal(partial.models[0].maxTokens, 384000);

  // Runtime streamSimple reads model.maxTokens (384000 vs default 16384) and emits max_output_tokens.
  const captureMaxOutputTokens = async (modelId: string): Promise<unknown> => {
    const model = platform.models.models.getModel('max-tokens-probe', modelId);
    assert.ok(model, `missing model ${modelId}`);
    let captured: unknown;
    const stream = platform.models.models.streamSimple(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      {
        reasoning: 'max',
        onPayload: (payload) => {
          captured = (payload as Record<string, unknown>).max_output_tokens;
          throw new Error('ABORT_BEFORE_NETWORK');
        },
      },
    );
    await stream.result().catch(() => {});
    return captured;
  };
  assert.equal(await captureMaxOutputTokens('openkodo/deepseek-v4.1-flash-1017'), 384000);
  assert.equal(await captureMaxOutputTokens('default-cap-model'), 16384);

  // Invalid maxTokens fails without overwriting existing models.json.
  const invalidRes = await app.request('/api/providers/max-tokens-probe', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      models: [{ id: 'openkodo/deepseek-v4.1-flash-1017', maxTokens: 0 }],
    }),
  });
  assert.equal(invalidRes.status, 500);
  assert.equal((readModelsJson(modelsJsonPath).providers?.['max-tokens-probe'] as any).models[0].maxTokens, 384000);

  // Explicit null clears maxTokens from models.json.
  const clearRes = await app.request('/api/providers/max-tokens-probe', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      models: [{ id: 'openkodo/deepseek-v4.1-flash-1017', maxTokens: null }],
    }),
  });
  assert.equal(clearRes.status, 200);
  const cleared = (await clearRes.json()) as any;
  assert.equal(cleared.models[0].maxTokens, undefined);
  assert.equal('maxTokens' in (readModelsJson(modelsJsonPath).providers?.['max-tokens-probe'] as any).models[0], false);
});

// The extractor must survive a broken upstream: a field that is present but unusable (`""`, `0`, `-1`) used
// to win the old `??` chain and then parse to `undefined`, hiding the valid value behind it — and, when that
// field was a context window, letting `max_tokens` (the window) be persisted as the output budget.
test('extractModelsFromResponse validates every candidate instead of trusting the first non-null one', async () => {
  const { extractModelsFromResponse } = await import('../src/domain/providers.js');
  const extract = (entry: Record<string, unknown>): { contextWindow: number | undefined; maxTokens: number | undefined } => {
    const [model] = extractModelsFromResponse([{ id: 'probe-model', ...entry }]);
    assert.ok(model, `entry ${JSON.stringify(entry)} must still produce a model`);
    return { contextWindow: model.contextWindow, maxTokens: model.maxTokens };
  };

  // Empty / zero / negative explicit window: skipped, the legacy `max_tokens` answers for the window and
  // must NOT also become the output limit.
  assert.deepEqual(extract({ context_window: '', max_tokens: 200_000 }), { contextWindow: 200_000, maxTokens: undefined });
  assert.deepEqual(extract({ context_window: 0, max_tokens: 200_000 }), { contextWindow: 200_000, maxTokens: undefined });
  assert.deepEqual(extract({ context_window: -1, max_tokens: 200_000 }), { contextWindow: 200_000, maxTokens: undefined });
  // Legacy endpoint: `max_tokens` is the window and there is no output limit to report.
  assert.deepEqual(extract({ max_tokens: 200_000 }), { contextWindow: 200_000, maxTokens: undefined });
  // A bad output candidate no longer shadows a good one, and a fractional value is floored, not rounded.
  assert.deepEqual(extract({ max_output_tokens: 0, max_completion_tokens: 32_000 }), { contextWindow: undefined, maxTokens: 32_000 });
  assert.deepEqual(extract({ max_output_tokens: 0, max_completion_tokens: 32_000.9 }), { contextWindow: undefined, maxTokens: 32_000 });
  // Real explicit window plus a legacy `max_tokens` that is really the output limit.
  assert.deepEqual(extract({ context_window: 1_000_000, max_tokens: 384_000 }), { contextWindow: 1_000_000, maxTokens: 384_000 });
  assert.deepEqual(extract({ context_window: 1_000_000, max_output_tokens: 384_000 }), { contextWindow: 1_000_000, maxTokens: 384_000 });
});
