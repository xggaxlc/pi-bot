import type { Context, Hono } from 'hono';
import { obj, oneOf, opt } from '@earendil-works/pi-schema';
import type { ApprovalRequest } from '../db.js';
import { decideApprovalForPlatform } from '../runtime/approvals.js';
import { parseJsonBody } from './http.js';

export type ApprovalsRouteDeps = Parameters<typeof decideApprovalForPlatform>[0] & {
  listApprovals(status?: string): ApprovalRequest[];
};

const decideApprovalSchema = obj({
  decision: opt(oneOf(['allow', 'deny', 'always'] as const)),
});

export function registerApprovals(app: Hono, platform: ApprovalsRouteDeps): void {
  app.get('/api/approvals', (c) => c.json(platform.listApprovals(c.req.query('status'))));

  const handleDecide = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    const body = await parseJsonBody(c, decideApprovalSchema);
    const result = await decideApprovalForPlatform(platform, id, body.decision ?? 'deny');
    if (result.status === 200) return c.json(result.approval, 200);
    if (result.status === 409) return c.json({ error: result.error, approval: result.approval }, 409);
    return c.json({ error: result.error }, result.status);
  };

  app.post('/api/approvals/:id', handleDecide);
  app.post('/api/approvals/:id/decide', handleDecide);
}
