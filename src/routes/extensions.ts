import type { Hono } from 'hono';
import { arr, bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/extensions.js';
import type { ExtensionHostService } from '../runtime/extension-host.js';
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

export function registerExtensions(app: Hono, hostProvider: { readonly extensionHost: ExtensionHostService }): void {
  const host = hostProvider.extensionHost;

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

  app.put('/api/extensions/:extId/state', async (c) => {
    const extId = c.req.param('extId');
    const body = await parseJsonBody(c, updateStateSchema);
    const updated = await host.updateExtensionState(extId, {
      enabled: body.enabled,
      scope: body.scope as ExtensionScope | undefined,
      config: body.config as Record<string, unknown> | undefined,
    });
    if (!updated) {
      return c.json({ error: `扩展不存在或配置无效: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, extension: updated });
  });

  app.delete('/api/extensions/:extId', async (c) => {
    const extId = c.req.param('extId');
    const removed = await host.uninstallExtension(extId);
    if (!removed) {
      return c.json({ error: `扩展不存在: ${extId}`, code: 'not_found' }, 404);
    }
    return c.json({ ok: true, extId });
  });

  // ── Runtime Interaction API (/api/ext/:extId/*) ──────────────────────────

  app.get('/api/ext/:extId/state', (c) => {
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
}
