// MCP 服务路由（D129 Step 3）：原 src/server.ts 的 `// ---- mcp` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, map, obj, opt, str } from '@earendil-works/pi-schema';
import { listMcpServersStatus, removeMcpServer, testMcpServer, upsertMcpServer } from '../plugins/mcp.js';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

const mcpServerSchema = obj(
  {
    command: opt(str()),
    args: opt(arr(str())),
    env: opt(map(str())),
    cwd: opt(str()),
    url: opt(str()),
    headers: opt(map(str())),
  },
  { open: true },
);

export function registerMcp(app: Hono, _platform: Platform): void {
  app.get('/api/mcp', (c) => {
    return c.json(listMcpServersStatus());
  });

  app.put('/api/mcp/:id', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return c.json({ error: '无效的 MCP 服务 ID，只允许英文字母、数字、下划线与连字符' }, 400);
    }

    const body = await parseJsonBody(c, mcpServerSchema);

    const isStdio = typeof body.command === 'string' && body.command.trim().length > 0;
    const isSse = typeof body.url === 'string' && body.url.trim().length > 0;
    if (!isStdio && !isSse) {
      return c.json({ error: 'MCP 服务配置必须提供有效的 command 命令行或 url 端点' }, 400);
    }

    try {
      const status = await upsertMcpServer(id, body as Parameters<typeof upsertMcpServer>[1]);
      return c.json(status);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.delete('/api/mcp/:id', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);

    try {
      const removed = await removeMcpServer(id);
      if (!removed) {
        return c.json({ error: `MCP 服务 "${id}" 不存在` }, 404);
      }
      return c.json({ ok: true, id });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.post('/api/mcp/:id/test', async (c) => {
    const rawId = c.req.param('id');
    const id = decodeURIComponent(rawId || '').trim();
    if (!id) return c.json({ ok: false, error: '服务 ID 不能为空' }, 400);

    try {
      const result = await testMcpServer(id);
      return c.json(result);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });
}
