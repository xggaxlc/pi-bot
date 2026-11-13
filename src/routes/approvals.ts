// 审批路由（D129 Step 3）：原 src/server.ts 的 `// ---- approvals` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { obj, oneOf, opt } from '@earendil-works/pi-schema';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

const decideApprovalSchema = obj({
  decision: opt(oneOf(['allow', 'deny', 'always'] as const)),
});

export function registerApprovals(app: Hono, platform: Platform): void {
  app.get('/api/approvals', (c) => c.json(platform.listApprovals(c.req.query('status'))));

  app.post('/api/approvals/:id', async (c) => {
    const body = await parseJsonBody(c, decideApprovalSchema);
    const approval = platform.decideApproval(c.req.param('id'), body.decision ?? 'deny');
    if (!approval) return c.json({ error: '审批不存在' }, 404);
    return c.json(approval);
  });
}
