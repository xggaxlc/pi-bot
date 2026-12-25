import type { Hono } from 'hono';
import { arr, bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/extensions.js';
import { EXTENSION_ID_RE } from '../domain/extensions-manifest.js';
import type { PluginKernel } from '../kernel/index.js';
import { parseJsonBody } from './http.js';

const scopeSchema = obj(
  {
    scope: oneOf(['global', 'selected', 'off'] as const),
    bots: opt(arr(str())),
    deny: opt(arr(str())),
  },
  { open: false },
);

const updateStateSchema = obj(
  {
    enabled: opt(bool()),
    scope: opt(scopeSchema),
    config: opt(obj({}, { open: true })),
    botId: opt(str()),
    botConfig: opt(obj({}, { open: true })),
  },
  { open: false },
);

/**
 * Management API and dynamic HTTP / Webhook proxy routes for Cordis Kernel Plugins.
 *
 * - Management API: `/api/kernel-plugins*` (authGuard + writeGuard + hostGuard protected)
 * - Plugin API proxy: `/api/p/:pluginId` and `/api/p/:pluginId/*` (protected)
 * - Plugin webhook proxy: `/api/webhooks/p/:pluginId` and `/api/webhooks/p/:pluginId/*` (public ingress; plugin verifies signatures)
 */
export function registerKernelPlugins(app: Hono, hostProvider: { readonly kernel: PluginKernel }): void {
  const kernel = hostProvider.kernel;

  app.get('/api/kernel-plugins', (c) => c.json(kernel.snapshot()));

  app.get('/api/kernel-plugins/clients', async (c) => c.json(await kernel.listClientEntries()));

  app.post('/api/kernel-plugins/reload', async (c) => {
    await kernel.reload();
    return c.json({ ok: true, ...kernel.snapshot() });
  });

  app.get('/api/kernel-plugins/:id/client.js', async (c) => {
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    try {
      const bundle = await kernel.getClientBundle(id);
      if (!bundle) {
        return c.json({ error: `内核插件客户端入口不存在或未启用: ${id}`, code: 'not_found' }, 404);
      }
      return c.body(bundle.code, 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: `客户端插件打包失败: ${message}`, code: 'bundle_error' }, 500);
    }
  });

  app.post('/api/kernel-plugins/:id/reload', async (c) => {
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    const plugin = await kernel.reloadPlugin(id);
    if (!plugin) {
      return c.json({ error: `内核插件不存在: ${id}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, plugin, services: kernel.listServices() });
  });

  app.put('/api/kernel-plugins/:id/state', async (c) => {
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    const body = await parseJsonBody(c, updateStateSchema);
    const updated = await kernel.updatePluginState(id, {
      enabled: body.enabled,
      scope: body.scope as ExtensionScope | undefined,
      config: body.config as Record<string, unknown> | undefined,
      botId: body.botId,
      botConfig: body.botConfig as Record<string, unknown> | undefined,
    });
    if (!updated) {
      return c.json({ error: `内核插件不存在或清单无效: ${id}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, plugin: updated, services: kernel.listServices() });
  });

  // Dynamic authenticated plugin API mount: /api/p/:pluginId/*
  app.all('/api/p/:pluginId', async (c) => {
    const pluginId = c.req.param('pluginId');
    return await kernel.http.handleApiRequest(pluginId, c);
  });
  app.all('/api/p/:pluginId/*', async (c) => {
    const pluginId = c.req.param('pluginId');
    return await kernel.http.handleApiRequest(pluginId, c);
  });

  // Dynamic external webhook mount: /api/webhooks/p/:pluginId/*
  app.all('/api/webhooks/p/:pluginId', async (c) => {
    const pluginId = c.req.param('pluginId');
    return await kernel.http.handleWebhookRequest(pluginId, c);
  });
  app.all('/api/webhooks/p/:pluginId/*', async (c) => {
    const pluginId = c.req.param('pluginId');
    return await kernel.http.handleWebhookRequest(pluginId, c);
  });
}
