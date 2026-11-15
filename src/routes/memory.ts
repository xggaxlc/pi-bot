// 记忆路由（D129 Step 3）：原 src/server.ts 的 `// ---- memory` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { bool, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { createLogger } from '../log.js';
import { dreamBotMemory } from '../memory/distill-dream.js';
import { JOURNAL_DIR, journalDayOfPath, journalHitLine } from '../memory/journal.js';
import type { MemoryOp, MemoryScope } from '../memory/store.js';
import type { Platform } from '../runtime/platform.js';
import { readText } from '../util/files.js';
import { parseJsonBody } from './http.js';

// 与 server.ts 同一个 logger 名字，日志行内容不变。
const log = createLogger('server');

const undoMemorySchema = obj({
  eventId: opt(num()),
  conversationId: opt(str()),
  scope: opt(oneOf(['user', 'bot'] as const)),
});

const replaceMemorySchema = obj({
  conversationId: opt(str()),
  text: opt(str()),
});

const opMemorySchema = obj({
  conversationId: opt(str()),
  action: opt(str()),
  content: opt(str()),
  oldText: opt(str()),
});

const writeTopicSchema = obj({
  conversationId: opt(str()),
  text: opt(str()),
});

const deleteTopicSchema = obj({
  conversationId: opt(str()),
});

const dreamMemorySchema = obj({
  botId: opt(str()),
  conversationId: opt(str()),
  force: opt(bool()),
});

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
    const body = await parseJsonBody(c, undoMemorySchema);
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

  /**
   * 记忆页（W-l 段 2 / R-10）的 journal 只读面：`bots/<id>/memory/journal/YYYY-MM-DD.md` 按天列出来。
   *
   * 为什么要这一条，老的四条都不行：`GET /api/memory/:scope` 读的是 L1 主文件（`fileFor()`），
   * `…/topics/:name` 只认 `topics/` 下的文件名（`safeTopicName` 先 `basename`，`../journal/…` 走不出去），
   * `/api/memory-search` 要 query 而且只返回拼好的一段文字，`GET /api/bots/:id` 只给主文件 —— 没有一条能
   * 按天列出 journal。
   *
   * 这里只做两件别人不该重复的事：**列出**这些天、**剥掉每行末尾的注释**。剥注释复用
   * `src/memory/journal.ts` 的 `journalHitLine`（journal 注释的唯一剥离规则，认的是
   * `m:<ISO 时间戳> src:<src>`；与 L1 条目的 `m:<day> src:<src>` 不是一个形状，**别在前端另写一份**）。
   * 条目日期 / 来源 / pin 的解析仍然只有前端 `web/src/lib/memoryMeta.ts` 一处。
   * 顺序按天升序：页面要倒序，排序是展示层的事。
   */
  app.get('/api/memory/:scope/journal', async (c) => {
    const scope = c.req.param('scope') as MemoryScope;
    if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
    const conversationId = c.req.query('conversationId');
    if (!conversationId) return c.json({ error: 'conversationId 必填' }, 400);
    try {
      const { bot } = await platform.whoIs(conversationId);
      // journal 与主文件同一个父目录（`store.fileFor()` 给的是 MEMORY.md / USER.md 的路径）。
      const dir = path.join(path.dirname(platform.memory.fileFor(scope, bot)), JOURNAL_DIR);
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        names = []; // 目录不存在 = 还没写过任何一天，不是错误（也不替它建目录）。
      }
      const days = names
        .map((name) => ({ name, day: journalDayOfPath(path.join(dir, name)) }))
        .filter((entry): entry is { name: string; day: string } => entry.day !== undefined)
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
        .map(({ name, day }) => ({
          day,
          lines: readText(path.join(dir, name), '')
            .split('\n')
            .map((line) => journalHitLine(line, '') ?? '')
            .filter((line) => line.length > 0),
        }));
      return c.json({ scope, dir, days });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put('/api/memory/:scope', async (c) => {
    const body = await parseJsonBody(c, replaceMemorySchema);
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
    const body = await parseJsonBody(c, opMemorySchema, { fallback: {} });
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
    const body = await parseJsonBody(c, writeTopicSchema, { fallback: {} });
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
    const body = await parseJsonBody(c, deleteTopicSchema, { fallback: {} });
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

  app.post('/api/memory/dream', async (c) => {
    const body = await parseJsonBody(c, dreamMemorySchema, { fallback: {} });
    let botId = body.botId?.trim();
    if (!botId && body.conversationId) {
      try {
        const who = await platform.whoIs(body.conversationId);
        botId = who.bot.id;
      } catch {
        return c.json({ error: '未知会话' }, 404);
      }
    }
    if (!botId) return c.json({ error: 'botId 或 conversationId 必填' }, 400);
    const bot = platform.store.getBot(botId);
    if (!bot) return c.json({ error: 'Bot 不存在' }, 404);

    // Note: intentionally does NOT refresh live DM snapshots so prompt caches stay intact.
    const outcome = await dreamBotMemory(
      {
        botId: bot.id,
        force: body.force ?? true,
        trigger: 'manual',
      },
      {
        db: platform.db,
        store: platform.store,
        memory: platform.memory,
        memoryDb: platform.memoryDb,
        models: platform.models,
      },
    );
    return c.json({
      outcome,
      view: platform.memory.read('bot', bot),
    });
  });
}
