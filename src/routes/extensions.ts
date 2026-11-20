import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import { arr, bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/extensions.js';
import { EXTENSION_ID_RE } from '../domain/extensions-manifest.js';
import type { ExtensionAuthoringService } from '../runtime/extension-authoring.js';
import type { ExtensionHostService } from '../runtime/extension-host.js';
import { createZip, readZip, type ZipEntry } from '../util/zip.js';
import { parseJsonBody } from './http.js';

const MAX_IMPORT_ZIP_BYTES = 5 * 1024 * 1024;
/** multipart 外壳（边界、`enable` 字段）留的余量：`content-length` 比压缩包本身大一点点是正常的。 */
const MAX_IMPORT_REQUEST_BYTES = MAX_IMPORT_ZIP_BYTES + 64 * 1024;
const EXPORT_EXCLUDE_TOP_DIRS = new Set(['node_modules', '.git']);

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
  },
  { open: false },
);

const rollbackSchema = obj(
  {
    stamp: opt(str()),
  },
  { open: false },
);

const importGitSchema = obj(
  {
    url: str(),
    ref: opt(str()),
    subpath: opt(str()),
    enable: opt(bool()),
  },
  { open: false },
);

const cardActionSchema = obj(
  {
    actionId: str(),
    values: opt(obj({}, { open: true })),
    selectedIds: opt(arr(str())),
    customText: opt(str()),
  },
  { open: false },
);

const panelActionSchema = obj(
  {
    conversationId: str(),
    actionId: str(),
    values: opt(obj({}, { open: true })),
    selectedIds: opt(arr(str())),
    customText: opt(str()),
  },
  { open: false },
);

const commandActionSchema = obj(
  {
    conversationId: str(),
    commandName: str(),
    args: opt(str()),
  },
  { open: false },
);

function collectExportEntries(rootDir: string, extId: string): ZipEntry[] {
  const entries: ZipEntry[] = [];
  const walk = (dir: string, relPrefix: string) => {
    const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      if (!relPrefix && EXPORT_EXCLUDE_TOP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        walk(full, rel);
      } else if (item.isFile()) {
        entries.push({ path: `${extId}/${rel}`, data: fs.readFileSync(full) });
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

function stripSingleWrapperDir(
  entries: Array<{ path: string; data: Buffer }>,
): Array<{ path: string; data: Buffer }> {
  if (entries.some((e) => e.path === 'manifest.json')) return entries;
  if (entries.length === 0) return entries;
  const firstSlash = entries[0].path.indexOf('/');
  if (firstSlash <= 0) return entries;
  const prefix = entries[0].path.slice(0, firstSlash + 1);
  if (!entries.every((e) => e.path.startsWith(prefix))) return entries;
  const stripped = entries.map((e) => ({ path: e.path.slice(prefix.length), data: e.data }));
  if (stripped.some((e) => e.path === 'manifest.json')) return stripped;
  return entries;
}

export function registerExtensions(
  app: Hono,
  hostProvider: {
    readonly extensionHost: ExtensionHostService;
    readonly extensionAuthoring?: ExtensionAuthoringService;
  },
): void {
  const host = hostProvider.extensionHost;
  const authoring = hostProvider.extensionAuthoring;

  // ── Management API (/api/extensions) ─────────────────────────────────────

  app.get('/api/extensions', (c) =>
    c.json({
      extensions: host.listExtensions(),
      safeMode: host.isSafeMode(),
    }),
  );

  app.post('/api/extensions/reload', async (c) => {
    await host.reload();
    return c.json({
      ok: true,
      extensions: host.listExtensions(),
    });
  });

  app.post('/api/extensions/import', async (c) => {
    if (!authoring) {
      return c.json({ ok: false, error: '当前运行模式未启用扩展导入服务', code: 'unavailable' }, 501);
    }
    // 先看声明的体积再读 body（#446 m9）：`formData()` 会把整个请求读进内存，等解析完再判 5 MB 已经付过代价了。
    const declaredBytes = Number(c.req.header('content-length') ?? '');
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_IMPORT_REQUEST_BYTES) {
      return c.json(
        {
          ok: false,
          error: `上传体积超过上限（最大 ${Math.round(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB）`,
          code: 'file_too_large',
        },
        413,
      );
    }
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json({ ok: false, error: '无效的 multipart 表单数据', code: 'invalid_multipart' }, 400);
    }
    const uploaded = formData.get('file');
    if (!uploaded || typeof uploaded === 'string') {
      return c.json({ ok: false, error: '缺少上传文件字段 file（需为 .zip 压缩包）', code: 'missing_file' }, 400);
    }
    if (uploaded.size <= 0) {
      return c.json({ ok: false, error: '上传的压缩包为空', code: 'empty_file' }, 400);
    }
    if (uploaded.size > MAX_IMPORT_ZIP_BYTES) {
      return c.json(
        { ok: false, error: `压缩包体积超过上限（最大 ${Math.round(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB）`, code: 'file_too_large' },
        400,
      );
    }

    const enableRaw = formData.get('enable');
    const enable = enableRaw === 'true' ? true : enableRaw === 'false' ? false : undefined;

    const rawBuffer = Buffer.from(await uploaded.arrayBuffer());
    let entries: Array<{ path: string; data: Buffer }>;
    try {
      entries = readZip(rawBuffer, {
        maxEntries: 64,
        maxEntryBytes: 1024 * 1024,
        maxTotalBytes: 4 * 1024 * 1024,
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err), code: 'invalid_zip' },
        400,
      );
    }

    const normalized = stripSingleWrapperDir(entries);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-import-'));
    try {
      const realTmp = fs.realpathSync(tmpDir);
      for (const entry of normalized) {
        const target = path.resolve(realTmp, entry.path);
        if (!target.startsWith(`${realTmp}${path.sep}`)) {
          return c.json({ ok: false, error: `非法文件路径：${entry.path}`, code: 'invalid_path' }, 400);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.data);
      }

      const result = await authoring.installFromDirectory(realTmp, { enable, source: { kind: 'zip' } });
      if (!result.ok) {
        return c.json(
          {
            ok: false,
            error: result.errors?.join('；') || '扩展包校验失败',
            errors: result.errors ?? [],
            code: 'validation_failed',
          },
          400,
        );
      }
      return c.json({
        ok: true,
        id: result.id,
        backupId: result.backupId,
        extension: result.extension,
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err), code: 'import_failed' },
        400,
      );
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup error */
      }
    }
  });

  app.post('/api/extensions/import-git', async (c) => {
    if (!authoring) {
      return c.json({ ok: false, error: '当前运行模式未启用扩展导入服务', code: 'unavailable' }, 501);
    }
    const body = await parseJsonBody(c, importGitSchema);
    try {
      const result = await authoring.installFromGit({
        url: body.url,
        ref: body.ref,
        subpath: body.subpath,
        enable: body.enable,
      });
      if (!result.ok) {
        return c.json(
          {
            ok: false,
            error: result.errors?.join('；') || 'Git 扩展导入失败',
            errors: result.errors ?? [],
            code: 'git_import_failed',
          },
          400,
        );
      }
      return c.json({
        ok: true,
        id: result.id,
        backupId: result.backupId,
        extension: result.extension,
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err), code: 'git_import_failed' },
        400,
      );
    }
  });

  app.get('/api/extensions/:extId/logs', (c) => {
    const extId = c.req.param('extId');
    if (!host.getExtension(extId)) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({
      extId,
      logs: host.getLogs(extId),
    });
  });

  app.get('/api/extensions/:extId/backups', (c) => {
    const extId = c.req.param('extId');
    if (!EXTENSION_ID_RE.test(extId)) {
      return c.json({ error: `非法扩展 ID: ${extId}`, code: 'invalid_id' }, 400);
    }
    if (!authoring) {
      return c.json({ error: '当前运行模式未启用扩展备份服务', code: 'unavailable' }, 501);
    }
    const backups = authoring.listBackups(extId);
    if (!host.getExtension(extId) && backups.length === 0) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({ extId, backups });
  });

  app.post('/api/extensions/:extId/rollback', async (c) => {
    const extId = c.req.param('extId');
    if (!EXTENSION_ID_RE.test(extId)) {
      return c.json({ ok: false, error: `非法扩展 ID: ${extId}`, code: 'invalid_id' }, 400);
    }
    if (!authoring) {
      return c.json({ ok: false, error: '当前运行模式未启用扩展回滚服务', code: 'unavailable' }, 501);
    }
    let stamp: string | undefined;
    const contentLength = c.req.header('content-length');
    const contentType = c.req.header('content-type') ?? '';
    if (contentType.toLowerCase().includes('application/json') && contentLength !== '0') {
      const body = await parseJsonBody(c, rollbackSchema);
      stamp = body.stamp;
    }
    try {
      const result = await authoring.rollback(extId, stamp);
      if (!result.ok) {
        return c.json({ ok: false, error: result.error ?? '回滚失败', code: 'rollback_failed' }, 400);
      }
      return c.json(result);
    } catch (error) {
      return c.json(
        { ok: false, error: error instanceof Error ? error.message : '回滚失败', code: 'rollback_failed' },
        400,
      );
    }
  });

  app.get('/api/extensions/:extId/export', (c) => {
    const extId = c.req.param('extId');
    if (!EXTENSION_ID_RE.test(extId)) {
      return c.json({ error: `非法扩展 ID: ${extId}`, code: 'invalid_id' }, 400);
    }
    if (!host.getExtension(extId)) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    const dir = host.getExtensionDir(extId) ?? path.join(host.extensionsDir, extId);
    if (!fs.existsSync(dir)) {
      return c.json({ error: `扩展目录不存在: ${extId}`, code: 'not_found' }, 404);
    }
    const files = collectExportEntries(dir, extId);
    const zip = createZip(files);
    return c.body(new Uint8Array(zip), 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${extId}.zip"`,
      'Content-Length': String(zip.length),
      'Cache-Control': 'no-store',
    });
  });

  app.put('/api/extensions/:extId/state', async (c) => {
    const extId = c.req.param('extId');
    const body = await parseJsonBody(c, updateStateSchema);
    let updated: ReturnType<typeof host.getExtension>;
    try {
      updated = await host.updateExtensionState(extId, {
        enabled: body.enabled,
        scope: body.scope as ExtensionScope | undefined,
        config: body.config as Record<string, unknown> | undefined,
      });
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : '配置更新失败', code: 'invalid_config' },
        400,
      );
    }
    if (!updated) {
      return c.json({ error: `扩展不存在或配置无效: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, extension: updated });
  });

  app.delete('/api/extensions/:extId', async (c) => {
    const extId = c.req.param('extId');
    if (host.isBuiltinExtension(extId)) {
      return c.json(
        { error: `内置扩展不可移除：${extId}（可通过开关停用或调整生效智能体）`, code: 'builtin_extension' },
        400,
      );
    }
    const removed = await host.uninstallExtension(extId);
    if (!removed) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, extId });
  });

  // ── Runtime Interaction API (/api/ext/:extId/*) ──────────────────────────

  app.get('/api/ext/:extId/state', async (c) => {
    const extId = c.req.param('extId');
    if (!host.getExtension(extId)) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    const rawScopeType = c.req.query('scopeType') || 'conversation';
    if (rawScopeType !== 'global' && rawScopeType !== 'bot' && rawScopeType !== 'conversation') {
      return c.json({ error: 'scopeType 必须是 global、bot 或 conversation', code: 'invalid_scope' }, 400);
    }
    const scopeId = c.req.query('scopeId') || (rawScopeType === 'global' ? 'global' : '');
    if (!scopeId) {
      return c.json({ error: '缺少 scopeId 参数', code: 'missing_scope_id' }, 400);
    }
    // 作用域校验（#446 m5）：`/host/state` 一直有这一关，面板这条读路径却只查了「扩展存在」，换个 botId / 会话 id
    // 就能读到别的 Bot 的状态。判据共用 `assertStateScopeAccess`，别再写第二份。
    const access = await host.assertStateScopeAccess(extId, rawScopeType, scopeId);
    if (!access.ok) {
      return c.json({ error: access.error, code: 'scope_denied' }, access.status as 400 | 403 | 404);
    }
    const key = c.req.query('key');
    if (key) {
      const item = host.db.getState(extId, rawScopeType, scopeId, key);
      return c.json({
        extId,
        scopeType: rawScopeType,
        scopeId,
        key,
        value: item?.value ?? null,
        updatedAt: item?.updatedAt ?? null,
      });
    }
    return c.json({
      extId,
      scopeType: rawScopeType,
      scopeId,
      states: host.db.listState(extId, rawScopeType, scopeId),
    });
  });

  app.post('/api/ext/:extId/cards/:cardId/action', async (c) => {
    const extId = c.req.param('extId');
    const cardId = c.req.param('cardId');
    const body = await parseJsonBody(c, cardActionSchema);
    if (!body.actionId.trim()) {
      return c.json({ ok: false, error: 'actionId 不能为空' }, 400);
    }
    const { statusCode, ...payload } = await host.invokeCardAction(extId, cardId, {
      actionId: body.actionId.trim(),
      values: body.values as Record<string, unknown> | undefined,
      selectedIds: body.selectedIds,
      customText: body.customText,
    });
    if (!payload.ok) {
      return c.json(payload, (statusCode ?? 400) as 400 | 403 | 404 | 409 | 500);
    }
    return c.json(payload);
  });

  app.post('/api/ext/:extId/panel/action', async (c) => {
    const extId = c.req.param('extId');
    const body = await parseJsonBody(c, panelActionSchema);
    if (!body.conversationId.trim() || !body.actionId.trim()) {
      return c.json({ ok: false, error: 'conversationId 和 actionId 不能为空' }, 400);
    }
    const { statusCode, ...payload } = await host.invokePanelAction(extId, body.conversationId.trim(), {
      actionId: body.actionId.trim(),
      values: body.values as Record<string, unknown> | undefined,
      selectedIds: body.selectedIds,
      customText: body.customText,
    });
    if (!payload.ok) {
      return c.json(payload, (statusCode ?? 400) as 400 | 403 | 404 | 409 | 500);
    }
    return c.json(payload);
  });

  app.post('/api/ext/:extId/command', async (c) => {
    const extId = c.req.param('extId');
    const body = await parseJsonBody(c, commandActionSchema);
    if (!body.conversationId.trim() || !body.commandName.trim()) {
      return c.json({ ok: false, error: 'conversationId 和 commandName 不能为空' }, 400);
    }
    const { statusCode, ...payload } = await host.invokeCommandAction(
      extId,
      body.conversationId.trim(),
      body.commandName.trim(),
      body.args,
    );
    if (!payload.ok) {
      return c.json(payload, (statusCode ?? 400) as 400 | 403 | 404 | 409 | 500);
    }
    return c.json(payload);
  });

  app.get('/api/ext/:extId/panel/html', (c) => {
    const extId = c.req.param('extId');
    const res = host.readInspectorPanelHtml(extId);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, res.statusCode as 400 | 403 | 404 | 500);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      extId,
      html: res.html,
      ...(res.height !== undefined ? { height: res.height } : {}),
    });
  });
}
