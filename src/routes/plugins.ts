// 插件开关路由（D129 Step 3）：原 src/server.ts 的 `// ---- plugins` 段里的 /api/plugins 两条搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, map, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { loadPluginsFile, type PluginsFile } from '../domain/plugins.js';
import { parseJsonBody } from './http.js';

export interface PluginsRouteDeps {
  savePlugins(file: PluginsFile): void;
}

const pluginSelectionSchema = obj(
  {
    scope: oneOf(['global', 'selected', 'off'] as const),
    bots: opt(arr(str())),
    deny: opt(arr(str())),
    config: opt(obj({}, { open: true })),
  },
  { open: true },
);

const savePluginsSchema = map(pluginSelectionSchema);

export function registerPlugins(app: Hono, platform: PluginsRouteDeps): void {
  app.get('/api/plugins', (c) => c.json(loadPluginsFile()));
  app.put('/api/plugins', async (c) => {
    const body = await parseJsonBody(c, savePluginsSchema);
    platform.savePlugins(body as never);
    return c.json(loadPluginsFile());
  });
}
