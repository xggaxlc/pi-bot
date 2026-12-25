import type { Context, Hono } from 'hono';
import type { FeishuAccessMode, FeishuState } from '../contracts/feishu.js';
import { getFeishuBinding } from '../db/feishu.js';
import { setFeishuAccessMode } from '../db/feishu-access.js';
import { FEISHU_LINK_TEXT, FeishuRequestError } from '../runtime/feishu/link.js';
import type { Platform } from '../runtime/platform.js';

export interface FeishuRouteTools {
  /** Checks the bot id and turns errors into answers: `FeishuRequestError` keeps its text, the rest is logged. */
  guarded(c: Context, run: (botId: string) => Promise<Response> | Response): Promise<Response>;
  stateOf(botId: string): FeishuState;
}

const ACCESS_TEXT = {
  invalidMode: '参数不合法，只能选择「仅主人」或「群成员都能 @ 机器人」。',
  notBound: '请先绑定群，再修改谁能 @ 机器人。',
  changed: '绑定状态已变化，请刷新页面后再试。',
};

async function parseAccessMode(c: Context): Promise<FeishuAccessMode> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new FeishuRequestError(400, ACCESS_TEXT.invalidMode);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FeishuRequestError(400, ACCESS_TEXT.invalidMode);
  }
  const keys = Object.keys(raw);
  const mode = (raw as { mode?: unknown }).mode;
  if (keys.length !== 1 || keys[0] !== 'mode' || (mode !== 'owner' && mode !== 'everyone')) {
    throw new FeishuRequestError(400, ACCESS_TEXT.invalidMode);
  }
  return mode;
}

/** Whether everybody in the group may mention the bot, or the owner alone. */
export function registerFeishuAccess(app: Hono, platform: Platform, { guarded, stateOf }: FeishuRouteTools): void {
  app.put('/api/bots/:id/feishu/access', (c) =>
    guarded(c, async (botId) => {
      const mode = await parseAccessMode(c);
      if (platform.feishuLink.busy(botId)) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.unbinding);
      const binding = getFeishuBinding(platform.db.db, botId);
      if (!binding || binding.status === 'waiting_group') throw new FeishuRequestError(409, ACCESS_TEXT.notBound);
      const saved = setFeishuAccessMode(platform.db.db, binding, mode, Date.now());
      if (!saved) throw new FeishuRequestError(409, ACCESS_TEXT.changed);
      if (mode === 'owner') {
        await platform.feishu.accessChanged(botId);
      }
      return c.json<FeishuState>(stateOf(botId));
    }),
  );
}
