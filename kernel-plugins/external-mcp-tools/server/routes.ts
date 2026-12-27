import { Hono } from 'pi-bot/kernel';
import { EXTERNAL_MCP_TOOL_CATALOG, EXTERNAL_MCP_TOOL_GROUPS } from '../shared/catalog.js';
import type { ExternalMcpToolsSettings, ExternalMcpToolsStats } from '../shared/types.js';
import type { ExternalMcpToolsStore } from './store.js';

export function computeStats(settings: ExternalMcpToolsSettings): ExternalMcpToolsStats {
  const enabledToolCount = EXTERNAL_MCP_TOOL_CATALOG.filter((tool) => settings.enabledTools[tool.name] === true).length;
  const rwRootCount = settings.allowedRoots.filter((root) => root.mode === 'rw').length;
  return {
    enabledToolCount,
    totalToolCount: EXTERNAL_MCP_TOOL_CATALOG.length,
    rootCount: settings.allowedRoots.length,
    rwRootCount,
    active: settings.masterEnabled && enabledToolCount > 0,
  };
}

export function createExternalMcpToolsApi(store: ExternalMcpToolsStore): Hono {
  const api = new Hono();

  api.get('/settings', (c) => {
    const settings = store.getSettings();
    return c.json({
      settings,
      groups: EXTERNAL_MCP_TOOL_GROUPS,
      tools: EXTERNAL_MCP_TOOL_CATALOG,
      stats: computeStats(settings),
    });
  });

  api.put('/settings', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: '请求体必须是合法 JSON' }, 400);
    }
    const result = store.saveSettings(body);
    if (!result.ok) {
      return c.json({ ok: false, error: result.error }, 400);
    }
    return c.json({
      ok: true,
      settings: result.settings,
      stats: computeStats(result.settings),
    });
  });

  return api;
}
