// 技能目录路由（D129 Step 2）：原 src/server.ts 的 skills 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import type { DomainStore } from '../domain/store.js';
import type { skillCatalog } from '../runtime/platform-facets.js';

export interface SkillsRouteDeps {
  readonly store: Pick<DomainStore, 'getBot'>;
  skillCatalog(botId: string): ReturnType<typeof skillCatalog>;
}

export function registerSkills(app: Hono, platform: SkillsRouteDeps): void {
  /**
   * Read-only skill catalog. One call returns both roots so the two UIs each render their half — the
   * settings panel shows the shared skills, the bot editor shows that bot's private ones. No writes here:
   * skills are directories on disk, this endpoint only reads where they are.
   */
  app.get('/api/skills/:botId', (c) => {
    const botId = c.req.param('botId');
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在', code: 'bot_not_found' }, 404);
    }
    return c.json({ botId, ...platform.skillCatalog(botId) });
  });
}
