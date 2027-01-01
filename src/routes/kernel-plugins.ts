import type { Context as HonoContext, Hono } from 'hono';
import { arr, bool, map, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { EXTENSION_ID_RE } from '../domain/plugin-scope.js';
import {
  KernelPackageError,
  MAX_PLUGIN_ZIP_BYTES,
  MULTIPART_FRAME_SLACK_BYTES,
  buildPluginExportZip,
} from '../kernel/creator/creator-package.js';
import type { KernelPluginCreatorService, PluginKernel } from '../kernel/index.js';
import { withPluginLock } from '../kernel/host/plugin-locks.js';
import { BodyTooLargeError, parseJsonBody, readMultipartFormWithLimit } from './http.js';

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

const rollbackSchema = obj(
  {
    stamp: opt(str()),
  },
  { open: false },
);

const installDepsSchema = obj(
  {
    allowScripts: opt(bool()),
  },
  { open: false },
);

const importGitHubSchema = obj(
  {
    url: str(),
  },
  { open: false },
);

const creatorSaveSchema = obj(
  {
    id: str(),
    files: opt(map(str())),
    deleteFiles: opt(arr(str())),
    cloneFrom: opt(str()),
    replaceAll: opt(bool()),
  },
  { open: false },
);

const creatorTestSchema = obj(
  {
    id: str(),
    dryRunMount: opt(bool()),
    config: opt(map(unknown())),
    draftHash: opt(str()),
  },
  { open: false },
);

const creatorApplySchema = obj(
  {
    id: str(),
    enable: opt(bool()),
    scope: opt(scopeSchema),
    config: opt(map(unknown())),
    discardDraft: opt(bool()),
    draftHash: opt(str()),
  },
  { open: false },
);

function creatorUnavailable(c: HonoContext) {
  return c.json({ error: '内核插件创作服务未启用', code: 'creator_unavailable' }, 503);
}

/**
 * Management API and dynamic HTTP / Webhook proxy routes for Cordis Kernel Plugins.
 *
 * - Management API: `/api/kernel-plugins*` (authGuard + writeGuard + hostGuard protected)
 * - `POST /api/kernel-plugins/import` accepts `multipart/form-data` (field `file`) under writeGuard's exact route allowlist
 * - Plugin API proxy: `/api/p/:pluginId` and `/api/p/:pluginId/*` (protected)
 * - Plugin webhook proxy: `/api/webhooks/p/:pluginId` and `/api/webhooks/p/:pluginId/*` (public ingress; plugin verifies signatures)
 */
export function registerKernelPlugins(
  app: Hono,
  hostProvider: { readonly kernel: PluginKernel; readonly kernelCreator?: KernelPluginCreatorService },
): void {
  const kernel = hostProvider.kernel;
  const creator = () => hostProvider.kernelCreator;

  app.get('/api/kernel-plugins', (c) => c.json(kernel.snapshot()));

  app.get('/api/kernel-plugins/catalog', (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    return c.json(svc.catalog());
  });

  app.get('/api/kernel-plugins/clients', async (c) => c.json(await kernel.listClientEntries()));

  app.post('/api/kernel-plugins/reload', async (c) => {
    await kernel.reload();
    return c.json({ ok: true, ...kernel.snapshot() });
  });

  app.post('/api/kernel-plugins/creator/save', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const body = await parseJsonBody(c, creatorSaveSchema);
    try {
      const result = await svc.saveDraft(body);
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_request' }, 400);
    }
  });

  app.post('/api/kernel-plugins/creator/test', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const body = await parseJsonBody(c, creatorTestSchema);
    try {
      const result = await svc.testDraft({
        id: body.id,
        dryRunMount: body.dryRunMount,
        config: body.config,
        draftHash: body.draftHash,
      });
      if (!result.ok && result.code === 'draft_changed') {
        return c.json(result, 409);
      }
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_request' }, 400);
    }
  });

  app.post('/api/kernel-plugins/creator/apply', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const body = await parseJsonBody(c, creatorApplySchema);
    try {
      const result = await svc.applyDraft({
        id: body.id,
        enable: body.enable,
        scope: body.scope as ExtensionScope | undefined,
        config: body.config,
        discardDraft: body.discardDraft,
        draftHash: body.draftHash,
      });
      if (!result.ok) {
        return c.json(result, result.code === 'draft_changed' ? 409 : 400);
      }
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_request' }, 400);
    }
  });

  // Upload zip → static-validate into draft (zero plugin code execution). Apply stays on creator/apply.
  app.post('/api/kernel-plugins/import', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    try {
      const form = await readMultipartFormWithLimit(c, MAX_PLUGIN_ZIP_BYTES + MULTIPART_FRAME_SLACK_BYTES);
      const uploaded = form.get('file');
      if (!uploaded || typeof uploaded === 'string') {
        return c.json({ ok: false, error: '缺少上传文件字段 file（需为 .zip 插件包）', code: 'bad_request' }, 400);
      }
      if (uploaded.size <= 0) {
        return c.json({ ok: false, error: '上传的压缩包为空', code: 'bad_request' }, 400);
      }
      if (uploaded.size > MAX_PLUGIN_ZIP_BYTES) {
        return c.json({ ok: false, error: '插件压缩包超过 4 MiB 大小上限', code: 'zip_too_large' }, 413);
      }
      const bytes = Buffer.from(await uploaded.arrayBuffer());
      const result = await svc.importPackageZip(bytes);
      return c.json(result);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return c.json({ ok: false, error: '插件上传请求超过大小上限（压缩包最大 4 MiB）', code: 'zip_too_large' }, 413);
      }
      if (error instanceof KernelPackageError) {
        return c.json({ ok: false, error: error.message, code: error.code }, error.status);
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_plugin_package' }, 400);
    }
  });

  // Fetch public GitHub archive → static-validate into draft (zero plugin code execution). Apply stays on creator/apply.
  app.post('/api/kernel-plugins/import-github', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const body = await parseJsonBody(c, importGitHubSchema);
    try {
      return c.json(await svc.importPackageFromGitHub(body.url));
    } catch (error) {
      if (error instanceof KernelPackageError) {
        return c.json({ ok: false, error: error.message, code: error.code }, error.status);
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'github_fetch_failed' }, 502);
    }
  });

  // GitHub update check for every installed plugin that was installed from a GitHub URL.
  // Registered before the dynamic `/:id/...` routes so `updates` is never treated as a plugin id.
  app.get('/api/kernel-plugins/updates', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const forceRaw = c.req.query('force');
    const force = forceRaw === '1' || forceRaw === 'true';
    try {
      const updates = await svc.checkGithubUpdates(force ? { force: true } : undefined);
      return c.json({ updates });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'update_check_failed' }, 500);
    }
  });

  app.get('/api/kernel-plugins/drafts/:id', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    try {
      const preview = await svc.previewDraft(c.req.param('id'));
      return c.json(preview);
    } catch (error) {
      if (error instanceof KernelPackageError) {
        return c.json({ ok: false, error: error.message, code: error.code }, error.status);
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_request' }, 400);
    }
  });

  // Export reads every file in the live plugin directory: hold the shared per-plugin lock so a
  // concurrent creator swap/reload/rollback cannot race the reader into a half-replaced tree.
  // HTTP status codes, JSON fields and error format are unchanged.
  app.get('/api/kernel-plugins/:id/export', async (c) => {
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ ok: false, error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    try {
      const { zip, filename } = await withPluginLock(id, async () => buildPluginExportZip(kernel, id));
      return c.body(new Uint8Array(zip), 200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': String(zip.length),
        'Cache-Control': 'no-store',
      });
    } catch (error) {
      if (error instanceof KernelPackageError) {
        return c.json({ ok: false, error: error.message, code: error.code }, error.status);
      }
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'export_failed' }, 500);
    }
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
      const requestedHash = c.req.query('h');
      const cacheControl =
        requestedHash && requestedHash === bundle.hash
          ? 'private, max-age=31536000, immutable'
          : 'no-store';
      return c.body(bundle.code, 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': cacheControl,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: `客户端插件打包失败: ${message}`, code: 'bundle_error' }, 500);
    }
  });

  app.get('/api/kernel-plugins/:id/backups', (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    return c.json({ id, backups: svc.listBackups(id) });
  });

  app.post('/api/kernel-plugins/:id/rollback', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    const body = await parseJsonBody(c, rollbackSchema, { fallback: {} });
    try {
      const result = await svc.rollback(id, body.stamp);
      if (!result.ok) {
        const status = /not found|No backups/i.test(result.error ?? '') ? 404 : 400;
        return c.json(
          {
            ...result,
            error: result.error ?? '回滚失败',
            code: status === 404 ? 'not_found' : 'rollback_failed',
            services: kernel.listServices(),
            plugins: kernel.listPlugins(),
          },
          status,
        );
      }
      return c.json({ ...result, services: kernel.listServices(), plugins: kernel.listPlugins() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isBuiltin = /built-in/i.test(message) || Boolean(kernel.getPluginLocation(id)?.builtin);
      return c.json({ ok: false, error: message, code: isBuiltin ? 'builtin_protected' : 'rollback_failed' }, 400);
    }
  });

  // One-click update from the recorded GitHub URL: import the repo's highest version tag (or the
  // recorded URL when it has no version tag) → validate → apply (backup/rollback and existing
  // enabled/scope/config state are handled by the creator apply path).
  app.post('/api/kernel-plugins/:id/update-from-github', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ ok: false, error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    try {
      const result = await svc.updateFromGithub(id);
      if (!result.ok) {
        return c.json(result, result.code === 'not_found' ? 404 : 400);
      }
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, id, updated: false, error: error instanceof Error ? error.message : String(error), code: 'update_failed' }, 400);
    }
  });

  app.post('/api/kernel-plugins/:id/install-deps', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    const body = await parseJsonBody(c, installDepsSchema, { fallback: {} });
    try {
      const result = await svc.installDeps(id, { allowScripts: body.allowScripts });
      if (!result.ok) {
        const isNotFound = result.code === 'not_found';
        return c.json(
          {
            ...result,
            error: result.error ?? '依赖安装失败',
            code: result.code ?? 'install_deps_failed',
            services: kernel.listServices(),
            plugins: kernel.listPlugins(),
          },
          isNotFound ? 404 : 400,
        );
      }
      return c.json({ ...result, services: kernel.listServices(), plugins: kernel.listPlugins() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isBuiltin = /built-in/i.test(message) || Boolean(kernel.getPluginLocation(id)?.builtin);
      return c.json(
        { ok: false, id, error: message, code: isBuiltin ? 'builtin_protected' : 'install_deps_failed' },
        400,
      );
    }
  });

  app.delete('/api/kernel-plugins/:id', async (c) => {
    const svc = creator();
    if (!svc) return creatorUnavailable(c);
    const id = c.req.param('id');
    if (!EXTENSION_ID_RE.test(id)) {
      return c.json({ error: `非法插件 ID: ${id}`, code: 'invalid_id' }, 400);
    }
    if (kernel.getPluginLocation(id)?.builtin) {
      return c.json({ ok: false, error: `内置内核插件 '${id}' 不允许卸载`, code: 'builtin_protected' }, 400);
    }
    try {
      const result = await svc.manage({ id, uninstall: true });
      if (!result.ok) {
        return c.json({ ...result, error: result.error ?? `内核插件不存在: ${id}`, code: 'not_found' }, 404);
      }
      return c.json({ ...result, services: kernel.listServices(), plugins: kernel.listPlugins() });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error), code: 'invalid_request' }, 400);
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
    return c.json({ ok: true, plugin, services: kernel.listServices(), plugins: kernel.listPlugins() });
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
    return c.json({ ok: true, plugin: updated, services: kernel.listServices(), plugins: kernel.listPlugins() });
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
