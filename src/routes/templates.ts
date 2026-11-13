// 模板路由（D129 Step 2）：原 src/server.ts 的 templates 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { nullable, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
import { TemplateNotFoundError } from '../domain/store.js';
import type { BotConfig, ThinkingLevel } from '../domain/types.js';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody, templateFailure } from './http.js';

const templateBodySchema = obj(
  {
    name: opt(unknown()),
    title: opt(nullable(str())),
    description: opt(nullable(str())),
    avatar: opt(obj({}, { open: true })),
    thinkingLevel: opt(oneOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)),
    plugins: opt(obj({}, { open: true })),
    security: opt(obj({}, { open: true })),
    soul: opt(unknown()),
  },
  { open: true },
);

export function registerTemplates(app: Hono, platform: Platform): void {
  /** `GET /api/templates` — list all templates. Same list as `bootstrap.templates`. */
  app.get('/api/templates', (c) =>
    c.json(
      platform.store.listTemplates().map((template) => ({
        id: template.id,
        name: template.name,
        title: template.title,
        description: template.description,
        avatar: template.avatar,
      })),
    ),
  );

  /** `POST /api/templates` — create a new template with an auto-generated unique ID. */
  app.post('/api/templates', async (c) => {
    const body = (await parseJsonBody(c, templateBodySchema, { fallback: {}, code: 'template_invalid' })) as {
      name?: string;
      title?: string;
      description?: string;
      avatar?: BotConfig['avatar'];
      thinkingLevel?: ThinkingLevel;
      plugins?: BotConfig['plugins'];
      security?: BotConfig['security'];
      soul?: string;
    };
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: '模板名称不能为空', code: 'template_invalid' }, 400);
    }
    if (typeof body.soul !== 'string' || !body.soul.trim()) {
      return c.json({ error: '模板人设（SOUL）不能为空', code: 'template_invalid' }, 400);
    }
    try {
      const created = platform.store.createTemplate({
        name: body.name.trim(),
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        avatar: body.avatar,
        thinkingLevel: body.thinkingLevel,
        plugins: body.plugins,
        security: body.security,
        soul: body.soul,
      });
      return c.json(created, 201);
    } catch (error) {
      return templateFailure(c, error);
    }
  });

  /** `GET /api/templates/:id` — get full template detail including soul, plugins and security. */
  app.get('/api/templates/:id', (c) => {
    try {
      const template = platform.store.getTemplate(c.req.param('id'));
      if (!template) return templateFailure(c, new TemplateNotFoundError(c.req.param('id')));
      return c.json(template);
    } catch (error) {
      return templateFailure(c, error);
    }
  });

  /** `PUT /api/templates/:id` — update an existing template. id is immutable. */
  app.put('/api/templates/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await parseJsonBody(c, templateBodySchema, { fallback: {}, code: 'template_invalid' })) as {
      name?: string;
      title?: string;
      description?: string;
      avatar?: BotConfig['avatar'];
      thinkingLevel?: ThinkingLevel;
      plugins?: BotConfig['plugins'];
      security?: BotConfig['security'];
      soul?: string;
    };
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: '模板名称不能为空', code: 'template_invalid' }, 400);
    }
    if (typeof body.soul !== 'string') {
      return c.json({ error: '模板人设（SOUL）不能为空', code: 'template_invalid' }, 400);
    }
    try {
      const saved = platform.store.saveTemplate(id, {
        name: body.name.trim(),
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        avatar: body.avatar,
        thinkingLevel: body.thinkingLevel,
        plugins: body.plugins,
        security: body.security,
        soul: body.soul,
      });
      return c.json(saved);
    } catch (error) {
      return templateFailure(c, error);
    }
  });

  /** `DELETE /api/templates/:id` — delete template directory. */
  app.delete('/api/templates/:id', (c) => {
    try {
      platform.store.deleteTemplate(c.req.param('id'));
      return c.json({ ok: true });
    } catch (error) {
      return templateFailure(c, error);
    }
  });
}
