/**
 * Feishu access of one bot, for the settings page. Everything sits behind the ordinary login and write guard; there
 * is no public entry. No response carries credentials or a full open_id, and every message is written for the user.
 */
import type { Context, Hono } from 'hono';
import { bool, obj, opt } from '@earendil-works/pi-schema';
import type { FeishuRegisterStart, FeishuRegisterStatus, FeishuState } from '../contracts/feishu.js';
import { assertSafeBotId } from '../domain/secrets.js';
import { createLogger } from '../log.js';
import { errorMessage } from '../runtime/errors.js';
import { FEISHU_REFUSAL_TEXT } from '../runtime/feishu/binding.js';
import { FEISHU_LINK_TEXT, FeishuRequestError } from '../runtime/feishu/link.js';
import type { Platform } from '../runtime/platform.js';
import { registerFeishuAccess } from './feishu-access.js';
import { parseJsonBody } from './http.js';

const log = createLogger('feishu-routes');

const rebindSchema = obj({ changeOwner: opt(bool()) });

const TEXT = {
  failed: '操作没有成功，请稍后再试。',
  noSession: '这次扫码已经结束或不存在，请重新开始。',
  notConnected: '还没有连上飞书，请稍后再试。',
  candidateGone: '这条消息已经过期或处理过了，请让对方在群里重新 @ 机器人一次。',
  alreadyBound: '已经绑定了群，这条消息不用再确认。',
  ownerWhileWaiting: '正在等待绑定群，现在不能换主人。请先完成绑定，或者解绑后重新接入。',
};

export function registerFeishu(app: Hono, platform: Platform): void {
  const link = platform.feishuLink;
  const registrations = platform.feishuRegistrations;

  /** While nothing is bound, a scan that is still running is part of the state: a reopened page picks it up. */
  const stateOf = (botId: string): FeishuState => {
    const state = link.state(botId);
    const registerSession = state.binding ? undefined : registrations.pending(botId);
    return registerSession ? { ...state, registerSession } : state;
  };

  /** The bot id, or the response that refuses it. A bot in the trash does not exist here. */
  const botOf = (c: Context): string | Response => {
    const botId = c.req.param('id') ?? '';
    try {
      assertSafeBotId(botId);
    } catch {
      return c.json({ error: 'Bot ID 不合法' }, 400);
    }
    return platform.store.getBot(botId) ? botId : c.json({ error: 'Bot 不存在' }, 404);
  };

  /** Known refusals keep their wording; anything else is logged and answered with a fixed sentence. */
  const guarded = async (c: Context, run: (botId: string) => Promise<Response> | Response): Promise<Response> => {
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

  registerFeishuAccess(app, platform, { guarded, stateOf });

  app.get('/api/bots/:id/feishu', (c) => guarded(c, (botId) => c.json<FeishuState>(stateOf(botId))));

  app.post('/api/bots/:id/feishu/register', (c) =>
    guarded(c, async (botId) => c.json<FeishuRegisterStart>(await registrations.start(botId))),
  );

  app.get('/api/bots/:id/feishu/register/:sid', (c) =>
    guarded(c, (botId) => {
      const status = registrations.status(botId, c.req.param('sid') ?? '');
      return status ? c.json<FeishuRegisterStatus>(status) : c.json({ error: TEXT.noSession }, 404);
    }),
  );

  app.delete('/api/bots/:id/feishu/register/:sid', (c) =>
    guarded(c, (botId) =>
      registrations.cancel(botId, c.req.param('sid') ?? '') ? c.json({ ok: true }) : c.json({ error: TEXT.noSession }, 404),
    ),
  );

  app.post('/api/bots/:id/feishu/candidates/:messageId/confirm', (c) =>
    guarded(c, async (botId) => {
      // The group is checked again through Feishu, so the adapter has to be there.
      await link.platform();
      let result: Awaited<ReturnType<typeof platform.feishu.confirmCandidate>>;
      try {
        result = await platform.feishu.confirmCandidate(botId, c.req.param('messageId') ?? '');
      } catch (error) {
        log.warn('feishu candidate could not be confirmed', errorMessage(error));
        throw new FeishuRequestError(503, TEXT.notConnected);
      }
      if (result === 'bound') return c.json<FeishuState>(stateOf(botId));
      if (result === 'external_group' || result === 'chat_unreadable') throw new FeishuRequestError(409, FEISHU_REFUSAL_TEXT[result]);
      if (result === 'lost') throw new FeishuRequestError(409, TEXT.alreadyBound);
      throw new FeishuRequestError(404, TEXT.candidateGone);
    }),
  );

  app.delete('/api/bots/:id/feishu/candidates/:messageId', (c) =>
    guarded(c, (botId) => {
      platform.feishu.rejectCandidate(botId, c.req.param('messageId') ?? '');
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  app.post('/api/bots/:id/feishu/rebind', (c) =>
    guarded(c, async (botId) => {
      const body = await parseJsonBody(c, rebindSchema, { fallback: {} });
      // Waiting keeps the person it waits for, so this cannot be done now; an outdated page must not think it was.
      if (body.changeOwner === true && link.state(botId).binding?.status === 'waiting_group') throw new FeishuRequestError(409, TEXT.ownerWhileWaiting);
      if (!(await platform.feishu.rebind(botId, body.changeOwner === true))) throw new FeishuRequestError(404, FEISHU_LINK_TEXT.notBound);
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  app.post('/api/bots/:id/feishu/enable', (c) =>
    guarded(c, async (botId) => {
      await link.enable(botId);
      return c.json<FeishuState>(stateOf(botId));
    }),
  );

  app.delete('/api/bots/:id/feishu', (c) =>
    guarded(c, async (botId) => {
      await link.unbind(botId);
      return c.json({ ok: true });
    }),
  );
}
