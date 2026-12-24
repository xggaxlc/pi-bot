import type { Context, Hono } from 'hono';
import type { FeishuState } from '../contracts/feishu.js';
import type { Platform } from '../runtime/platform.js';

export interface FeishuRouteTools {
  /** Checks the bot id and turns errors into answers: `FeishuRequestError` keeps its text, the rest is logged. */
  guarded(c: Context, run: (botId: string) => Promise<Response> | Response): Promise<Response>;
  stateOf(botId: string): FeishuState;
}

const NOT_OPEN = '选择谁可以 @ 机器人的功能还没有开放。';

/** Who may mention the bot: the people to choose from, and the choice. */
export function registerFeishuAccess(app: Hono, _platform: Platform, { guarded }: FeishuRouteTools): void {
  app.get('/api/bots/:id/feishu/members', (c) => guarded(c, () => c.json({ error: NOT_OPEN }, 501)));
  app.put('/api/bots/:id/feishu/access', (c) => guarded(c, () => c.json({ error: NOT_OPEN }, 501)));
}
