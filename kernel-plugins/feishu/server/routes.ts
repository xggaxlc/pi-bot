/**
 * Feishu HTTP API mounted under `/api/p/feishu` via `ctx.http.mountApi('feishu', api)`.
 * Everything sits behind the host's ordinary login and write guard; no public entry.
 * No response carries `appSecret` or a raw `open_id`, and every error message is plain Chinese.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'pi-bot/kernel';
import type { FeishuAccessMode, FeishuRegisterStart, FeishuRegisterStatus, FeishuState } from '../shared/types.js';
import { FEISHU_REFUSAL_TEXT } from './binding.js';
import { getFeishuBinding } from './db.js';
import { setFeishuAccessMode } from './db-access.js';
import { FEISHU_LINK_TEXT, FeishuRequestError, type FeishuLink } from './link.js';
import type { FeishuRegistrations } from './registration.js';
import type { FeishuService } from './service.js';
import { assertSafeBotId, errorMessage, noopLogger, type FeishuBotLookup, type FeishuLogger } from './types.js';

const TEXT = {
  failed: '操作没有成功，请稍后再试。',
  noSession: '这次扫码已经结束或不存在，请重新开始。',
  notConnected: '还没有连上飞书，请稍后再试。',
  candidateGone: '这条消息已经过期或处理过了，请让对方在群里重新 @ 机器人一次。',
  alreadyBound: '已经绑定了群，这条消息不用再确认。',
  ownerWhileWaiting: '正在等待绑定群，现在不能换主人。请先完成绑定，或者解绑后重新接入。',
  invalidMode: '参数不合法，只能选择「仅主人」或「群成员都能 @ 机器人」。',
  notBoundAccess: '请先绑定群，再修改谁能 @ 机器人。',
  changed: '绑定状态已变化，请刷新页面后再试。',
};

export interface FeishuApiDeps {
  db: DatabaseSync;
  store: FeishuBotLookup;
  service: Pick<FeishuService, 'confirmCandidate' | 'rejectCandidate' | 'rebind' | 'accessChanged'>;
  link: Pick<FeishuLink, 'state' | 'platform' | 'enable' | 'unbind' | 'busy'>;
  registrations: Pick<FeishuRegistrations, 'pending' | 'start' | 'status' | 'cancel'>;
  now?: () => number;
  log?: FeishuLogger;
}

interface HonoCtx {
  req: {
    param(name: string): string | undefined;
    json(): Promise<unknown>;
  };
  json<T>(data: T, status?: 200 | 400 | 404 | 409 | 429 | 500 | 502 | 503): Response;
}

async function parseAccessMode(c: HonoCtx): Promise<FeishuAccessMode> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new FeishuRequestError(400, TEXT.invalidMode);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FeishuRequestError(400, TEXT.invalidMode);
  }
  const keys = Object.keys(raw);
  const mode = (raw as { mode?: unknown }).mode;
  if (keys.length !== 1 || keys[0] !== 'mode' || (mode !== 'owner' && mode !== 'everyone')) {
    throw new FeishuRequestError(400, TEXT.invalidMode);
  }
  return mode;
}

async function parseRebindChangeOwner(c: HonoCtx): Promise<boolean> {
  try {
    const raw: unknown = await c.req.json();
    return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { changeOwner?: unknown }).changeOwner === true);
  } catch {
    return false;
  }
}

export function createFeishuApi(deps: FeishuApiDeps): Hono {
  const api = new Hono();
  const now = deps.now ?? Date.now;
  const log = deps.log ?? noopLogger;

  const stateOf = (botId: string): FeishuState => {
    const state = deps.link.state(botId);
    const registerSession = state.binding ? undefined : deps.registrations.pending(botId);
    return registerSession ? { ...state, registerSession } : state;
  };

  const botOf = (c: HonoCtx): string | Response => {
    const botId = c.req.param('id') ?? '';
    try {
      assertSafeBotId(botId);
    } catch {
      return c.json({ error: 'Bot ID 不合法' }, 400);
    }
    return deps.store.getBot(botId) ? botId : c.json({ error: 'Bot 不存在' }, 404);
  };

  const guarded = async (c: HonoCtx, run: (botId: string) => Promise<Response> | Response): Promise<Response> => {
    const botId = botOf(c);
    if (typeof botId !== 'string') return botId;
    try {
      return await run(botId);
    } catch (error) {
      if (error instanceof FeishuRequestError) return c.json({ error: error.message }, error.status);
      log.warn('feishu request failed', errorMessage(error));
      return c.json({ error: TEXT.failed }, 500);
    }
  };

  api.put('/bots/:id/access', (c) =>
    guarded(c, async (botId) => {
      const mode = await parseAccessMode(c);
      if (deps.link.busy(botId)) throw new FeishuRequestError(409, FEISHU_LINK_TEXT.unbinding);
      const binding = getFeishuBinding(deps.db, botId);
      if (!binding || binding.status === 'waiting_group') throw new FeishuRequestError(409, TEXT.notBoundAccess);
      const saved = setFeishuAccessMode(deps.db, binding, mode, now());
      if (!saved) throw new FeishuRequestError(409, TEXT.changed);
      if (mode === 'owner') {
        await deps.service.accessChanged(botId);
      }
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  api.get('/bots/:id', (c) => guarded(c, (botId) => c.json<FeishuState>(stateOf(botId))));

  api.post('/bots/:id/register', (c) =>
    guarded(c, async (botId) => c.json<FeishuRegisterStart>(await deps.registrations.start(botId))),
  );

  api.get('/bots/:id/register/:sid', (c) =>
    guarded(c, (botId) => {
      const status = deps.registrations.status(botId, c.req.param('sid') ?? '');
      return status ? c.json<FeishuRegisterStatus>(status) : c.json({ error: TEXT.noSession }, 404);
    }),
  );

  api.delete('/bots/:id/register/:sid', (c) =>
    guarded(c, (botId) =>
      deps.registrations.cancel(botId, c.req.param('sid') ?? '')
        ? c.json({ ok: true })
        : c.json({ error: TEXT.noSession }, 404),
    ),
  );

  api.post('/bots/:id/candidates/:messageId/confirm', (c) =>
    guarded(c, async (botId) => {
      await deps.link.platform();
      let result: Awaited<ReturnType<typeof deps.service.confirmCandidate>>;
      try {
        result = await deps.service.confirmCandidate(botId, c.req.param('messageId') ?? '');
      } catch (error) {
        log.warn('feishu candidate could not be confirmed', errorMessage(error));
        throw new FeishuRequestError(503, TEXT.notConnected);
      }
      if (result === 'bound') return c.json<FeishuState>(stateOf(botId));
      if (result === 'external_group' || result === 'chat_unreadable') {
        throw new FeishuRequestError(409, FEISHU_REFUSAL_TEXT[result]);
      }
      if (result === 'lost') throw new FeishuRequestError(409, TEXT.alreadyBound);
      throw new FeishuRequestError(404, TEXT.candidateGone);
    }),
  );

  api.delete('/bots/:id/candidates/:messageId', (c) =>
    guarded(c, (botId) => {
      deps.service.rejectCandidate(botId, c.req.param('messageId') ?? '');
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  api.post('/bots/:id/rebind', (c) =>
    guarded(c, async (botId) => {
      const changeOwner = await parseRebindChangeOwner(c);
      if (changeOwner && deps.link.state(botId).binding?.status === 'waiting_group') {
        throw new FeishuRequestError(409, TEXT.ownerWhileWaiting);
      }
      if (!(await deps.service.rebind(botId, changeOwner))) {
        throw new FeishuRequestError(404, FEISHU_LINK_TEXT.notBound);
      }
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  api.post('/bots/:id/enable', (c) =>
    guarded(c, async (botId) => {
      await deps.link.enable(botId);
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  api.delete('/bots/:id', (c) =>
    guarded(c, async (botId) => {
      await deps.link.unbind(botId);
      return c.json({ ok: true });
    }),
  );

  return api;
}
