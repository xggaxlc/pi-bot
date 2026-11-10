// 工作目录路由（D129 Step 2）：原 src/server.ts 的 workspaces 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

export function registerWorkspaces(app: Hono, platform: Platform): void {
  app.get('/api/workspaces', (c) => c.json(platform.store.listWorkspaces()));
  app.post('/api/workspaces', async (c) => {
    const body = (await parseJsonBody(c)) as { name?: string; path?: string; description?: string };
    if (!body.name?.trim() || !body.path?.trim()) return c.json({ error: 'name 和 path 必填' }, 400);
    try {
      return c.json(platform.store.createWorkspace({ name: body.name, path: body.path, description: body.description }));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
}
