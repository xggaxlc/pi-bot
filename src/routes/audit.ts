// 审计日志路由（D129 Step 3）：原 src/server.ts 的 `GET /api/audit` 一行搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import type { BotDb } from '../db.js';

export interface AuditRouteDeps {
  readonly db: Pick<BotDb, 'listAudit'>;
}

export function registerAudit(app: Hono, platform: AuditRouteDeps): void {
  app.get('/api/audit', (c) => c.json(platform.db.listAudit(Number(c.req.query('limit') ?? 200))));
}
