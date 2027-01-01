// 模型厂商路由（D129 Step 3）：原 src/server.ts 的 `// ---- providers` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, map, nullable, obj, opt, str, unknown, type Static } from '@earendil-works/pi-schema';
import {
  deleteProvider,
  fetchProviderModels,
  KNOWN_APIS,
  KNOWN_PROVIDERS,
  listBuiltinProviderPresets,
  listProviders,
  probeProvider,
  readModelsJson,
  saveProvider,
  toProviderSummary,
  type ProviderModelInput,
  type ProviderProbeInput,
} from '../domain/providers.js';
import { createLogger } from '../log.js';
import type { ModelManager } from '../runtime/models.js';
import { parseJsonBody } from './http.js';
import { refreshProviderCatalog } from '../domain/provider-refresh.js';

export interface ProvidersRouteDeps {
  readonly models: ModelManager;
  reloadModels(): Promise<unknown>;
}

const log = createLogger('providers-route');

const saveProviderSchema = obj(
  {
    name: opt(str()),
    api: opt(str()),
    baseUrl: opt(str()),
    apiKey: opt(nullable(str())),
    headers: opt(map(str())),
    compat: opt(obj({}, { open: true })),
    models: opt(arr(unknown())),
  },
  { open: true },
);

const providerConnectionSchema = obj(
  {
    providerId: opt(str()),
    baseUrl: opt(str()),
    apiKey: opt(nullable(str())),
    api: opt(str()),
    headers: opt(map(str())),
  },
  { open: true },
);

function isProviderModelInput(m: unknown): m is ProviderModelInput {
  return Boolean(m && typeof m === 'object' && 'id' in m && typeof m.id === 'string' && m.id.trim());
}

function toConnectionInput(body: Static<typeof providerConnectionSchema>): ProviderProbeInput {
  return {
    baseUrl: body.baseUrl,
    apiKey: body.apiKey ?? undefined,
    api: body.api,
    headers: body.headers,
  };
}

export function registerProviders(app: Hono, platform: ProvidersRouteDeps): void {
  app.get('/api/providers', (c) => {
    const providers = listProviders(undefined, platform.models);
    return c.json(providers);
  });

  app.get('/api/providers/presets', (c) => {
    return c.json(listBuiltinProviderPresets());
  });

  app.post('/api/providers/sync-catalog', async (c) => {
    await parseJsonBody(c, obj({}), { fallback: {} });
    try {
      const result = await platform.models.syncRemoteCatalogs();
      return c.json({ ok: true, ...result });
    } catch (error) {
      log.error('同步模型目录失败', error);
      return c.json({ error: '同步模型目录失败，请稍后重试' }, 502);
    }
  });

  app.put('/api/providers/:id', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return c.json({ error: '无效的厂商 ID，只允许英文字母、数字、下划线与连字符' }, 400);
    }

    const body = await parseJsonBody(c, saveProviderSchema);

    if (body.api && !KNOWN_APIS.has(body.api)) {
      return c.json(
        { error: `不支持的 API 协议类型: ${body.api}。可选类型: ${Array.from(KNOWN_APIS).join(', ')}` },
        400,
      );
    }

    if (!KNOWN_PROVIDERS.has(id)) {
      if (!Array.isArray(body.models) || body.models.length === 0) {
        return c.json(
          { error: '自定义模型厂商必须提供至少一个模型配置（models 列表不能为空）' },
          400,
        );
      }
      for (const m of body.models) {
        if (!isProviderModelInput(m)) {
          return c.json({ error: '每个模型配置必须包含有效的 id' }, 400);
        }
      }
    }

    try {
      const models = body.models?.filter(isProviderModelInput);
      saveProvider(id, { ...body, models });
      await platform.reloadModels();
      const summary = toProviderSummary(id, readModelsJson().providers?.[id] || {}, platform.models);
      return c.json(summary);
    } catch (error) {
      log.error(`保存模型厂商 ${id} 失败`, error);
      return c.json({ error: '保存模型厂商失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/providers/:id/refresh-models', async (c) => {
    const id = c.req.param('id');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) return c.json({ error: '无效的厂商 ID' }, 400);
    // JSON body intentionally empty: only server-owned saved credentials are used.
    await parseJsonBody(c, obj({}));
    if (!readModelsJson().providers?.[id]) return c.json({ error: '厂商不存在' }, 404);
    try {
      const counts = await refreshProviderCatalog(id);
      await platform.reloadModels();
      // Return counts only. Provider summaries may include user-defined auth headers;
      // discovery must never echo saved credentials back to the browser.
      return c.json(counts);
    } catch {
      // Do not return upstream bodies, config, bearer headers, or reload exceptions.
      return c.json({ error: '刷新模型失败，原有模型不会因远端缺失而删除；请检查连接后重试' }, 502);
    }
  });

  app.delete('/api/providers/:id', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id) return c.json({ error: '厂商 ID 不能为空' }, 400);

    try {
      deleteProvider(id);
      await platform.reloadModels();
      return c.json({ ok: true, id });
    } catch (error) {
      log.error(`删除模型厂商 ${id} 失败`, error);
      return c.json({ error: '删除模型厂商失败，请稍后重试' }, 500);
    }
  });

  app.post('/api/providers/:id/probe', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id) return c.json({ ok: false, status: 400, error: '厂商 ID 不能为空' }, 400);

    const body = await parseJsonBody(c, providerConnectionSchema, { fallback: {} });
    const result = await probeProvider(id, toConnectionInput(body));
    return c.json(result);
  });

  app.post('/api/providers/fetch-models', async (c) => {
    const body = await parseJsonBody(c, providerConnectionSchema, { fallback: {} });
    const result = await fetchProviderModels({
      ...toConnectionInput(body),
      providerId: body.providerId,
    });
    return c.json(result);
  });

  app.post('/api/providers/:id/fetch-models', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    const body = await parseJsonBody(c, providerConnectionSchema, { fallback: {} });
    const result = await fetchProviderModels({
      ...toConnectionInput(body),
      providerId: id || undefined,
    });
    return c.json(result);
  });
}
