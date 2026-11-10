// 记忆路由（D129 Step 3）：原 src/server.ts 的 `// ---- memory` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { createLogger } from '../log.js';
import type { MemoryOp, MemoryScope } from '../memory/store.js';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

// 与 server.ts 同一个 logger 名字，日志行内容不变。
const log = createLogger('server');

export function registerMemory(app: Hono, platform: Platform): void {
  async function refreshAfterUiMemoryChange(scope: MemoryScope, conversationId?: string): Promise<void> {
    if (scope === 'user') {
      for (const bot of platform.store.listBots()) {
        for (const thread of await platform.listThreads(bot.id)) {
          try {
            await platform.refreshMemory(thread.conversationId);
          } catch (error) {
            log.warn(`refreshMemory(${thread.conversationId}) after UI user memory edit failed`, error);
          }
        }
      }
      return;
    }
    if (conversationId) {
      await platform.refreshMemory(conversationId);
    }
  }

  app.post('/api/memory/undo', async (c) => {
    const body = (await parseJsonBody(c)) as { eventId?: number; conversationId?: string; scope?: MemoryScope };
    if (!body.eventId) return c.json({ error: 'eventId 必填' }, 400);
    const result = platform.memory.undo(body.eventId, {
      botId: 'user',
      conversationId: body.conversationId,
      source: 'ui',
    });
    if (result.ok) {
      await refreshAfterUiMemoryChange(body.scope === 'user' ? 'user' : 'bot', body.conversationId);
    }
    return c.json({ ...result, error: result.ok ? undefined : result.message }, result.ok ? 200 : 400);
  });

  app.get('/api/memory/:scope', async (c) => {
    const conversationId = c.req.query('conversationId');
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    if (!conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    try {
      const { bot } = await platform.whoIs(conversationId);
      const view = platform.memory.read(scope, bot);
      const limits = platform.memory.limitsFor(bot);
      return c.json({
        ...view,
        topicFileLimit: limits.topicFile,
        maxTopics: limits.maxTopics,
        history: platform.memory.history(scope, bot),
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put('/api/memory/:scope', async (c) => {
    const body = (await parseJsonBody(c)) as { conversationId?: string; text?: string };
    if (!body.conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const { bot } = await platform.whoIs(body.conversationId);
    const result = platform.memory.replaceAll(scope, body.text ?? '', bot, {
      botId: bot.id,
      conversationId: body.conversationId,
      source: 'ui',
    });
    if (result.ok) await refreshAfterUiMemoryChange(scope, body.conversationId);
    return c.json(
      {
        ...result,
        error: result.ok ? undefined : result.message,
        history: platform.memory.history(scope, bot),
      },
      result.ok ? 200 : 400,
    );
  });

  app.post('/api/memory/:scope/op', async (c) => {
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const body = ((await parseJsonBody(c, {})) || {}) as {
      conversationId?: string;
      action?: string;
      content?: string;
      oldText?: string;
    };
    if (!body.conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    let op: MemoryOp;
    if (body.action === 'add') op = { action: 'add', content: body.content ?? '' };
    else if (body.action === 'replace') op = { action: 'replace', oldText: body.oldText ?? '', content: body.content ?? '' };
    else if (body.action === 'remove') op = { action: 'remove', oldText: body.oldText ?? '' };
    else return c.json({ error: 'action 仅支持 add | replace | remove' }, 400);

    try {
      const { bot } = await platform.whoIs(body.conversationId);
      const result = platform.memory.apply(scope, op, bot, {
        botId: bot.id,
        conversationId: body.conversationId,
        source: 'ui',
      });
      if (result.ok) await refreshAfterUiMemoryChange(scope, body.conversationId);
      return c.json(
        {
          ...result,
          error: result.ok ? undefined : result.message,
          history: platform.memory.history(scope, bot),
        },
        result.ok ? 200 : 400,
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get('/api/memory/:scope/topics/:name', async (c) => {
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const conversationId = c.req.query('conversationId');
    if (!conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    const name = c.req.param('name');
    try {
      const { bot } = await platform.whoIs(conversationId);
      const text = platform.memory.readTopic(scope, name, bot);
      const limits = platform.memory.limitsFor(bot);
      return c.json({
        name,
        text,
        used: text.length,
        limit: limits.topicFile,
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put('/api/memory/:scope/topics/:name', async (c) => {
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const name = c.req.param('name');
    const body = ((await parseJsonBody(c, {})) || {}) as { conversationId?: string; text?: string };
    if (!body.conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    try {
      const { bot } = await platform.whoIs(body.conversationId);
      const result = platform.memory.writeTopic(scope, name, body.text ?? '', bot, {
        botId: bot.id,
        conversationId: body.conversationId,
        source: 'ui',
      });
      if (result.ok) await refreshAfterUiMemoryChange(scope, body.conversationId);
      return c.json(
        {
          ...result,
          error: result.ok ? undefined : result.message,
          view: platform.memory.read(scope, bot),
          history: platform.memory.history(scope, bot),
        },
        result.ok ? 200 : 400,
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete('/api/memory/:scope/topics/:name', async (c) => {
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const name = c.req.param('name');
    const body = ((await parseJsonBody(c, {})) || {}) as { conversationId?: string };
    const conversationId = c.req.query('conversationId') || body.conversationId;
    if (!conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    try {
      const { bot } = await platform.whoIs(conversationId);
      const result = platform.memory.deleteTopic(scope, name, bot, {
        botId: bot.id,
        conversationId,
        source: 'ui',
      });
      if (result.ok) await refreshAfterUiMemoryChange(scope, conversationId);
      return c.json(
        {
          ...result,
          error: result.ok ? undefined : result.message,
          view: platform.memory.read(scope, bot),
          history: platform.memory.history(scope, bot),
        },
        result.ok ? 200 : 400,
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get('/api/memory-search', async (c) => {
    const conversationId = c.req.query('conversationId');
    const query = c.req.query('query');
    if (!conversationId || !query) return c.json({ error: 'conversationId 和 query 必填' }, 400);
    const text = await platform.searchMemory({ conversationId, query, scope: 'all', via: 'http' });
    return c.json({ text });
  });
}
