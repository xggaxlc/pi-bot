// 设置屏路由（D129 Step 3）：原 src/server.ts 的 settings / bot settings / uploads usage 段，
// 以及文件尾部 plugins 段里的 /api/security 与 /api/user-profile（同属设置屏，一起收进来）。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { effectiveCompaction, loadCompactionSettings, parseCompactionOverride } from '../domain/compaction.js';
import type { CompactionPolicy } from '../domain/compaction.js';
import { effectiveRules, loadSecurityPolicy, SECURITY_PRESETS } from '../domain/security.js';
import { readModelCompaction, resolveSettings, SETTINGS } from '../domain/settings.js';
import type { Platform } from '../runtime/platform.js';
import { parseJsonBody } from './http.js';

export function registerSettings(app: Hono, platform: Platform): void {
  /**
   * Settings screen payload: the registry that describes every key, the resolved values and which layer won
   * each one. The screen renders itself from `schema`, so adding a setting needs no front-end change.
   */
  function settingsPayload(botId?: string) {
    const resolved = resolveSettings(botId);
    return {
      schema: SETTINGS,
      values: resolved.values,
      defaults: resolved.defaults,
      sources: resolved.sources,
    };
  }

  /**
   * Global settings: the schema payload plus the old `compaction` block. That block only stays for a cached
   * old bundle hitting these two routes; the bot routes never had it, so they do not grow one.
   */
  function globalSettingsPayload() {
    // TODO: drop `compaction` once the settings screen reads `schema`/`values` (transitional only).
    return { ...settingsPayload(), compaction: loadCompactionSettings(), modelCompaction: readModelCompaction() };
  }

  /** Bot settings: what this bot resolves to, and which of those values are its own overrides. */
  function botSettingsPayload(botId: string) {
    const resolved = resolveSettings(botId);
    return {
      schema: SETTINGS,
      values: resolved.values,
      overrides: resolved.overrides,
      defaults: resolved.defaults,
      sources: resolved.sources,
    };
  }

  app.get('/api/settings', (c) => c.json(globalSettingsPayload()));

  /**
   * Read-only size report of every bot's `uploads/` directory (D116). No writes, no auth beyond being able to reach
   * the app: it reports numbers, never file names.
   */
  app.get('/api/uploads/usage', (c) => {
    const values = resolveSettings().values;
    const usage = platform.uploadsUsage();
    return c.json({
      ...usage,
      quotaMb: Number(values['uploads.quotaMb']) || 2048,
      retentionDays: Number(values['uploads.retentionDays']) || 30,
      quotaBytes: (Number(values['uploads.quotaMb']) || 2048) * 1024 * 1024,
    });
  });

  app.put('/api/settings', async (c) => {
    const body = (await parseJsonBody(c, {})) as {
      values?: Record<string, unknown>;
      compaction?: Partial<CompactionPolicy>;
    };
    try {
      // Old front end: it only ever sends `compaction`, so the original path stays byte-for-byte. The two
      // formats are told apart by which field is present; `values` wins if a caller sends both.
      if (body.compaction !== undefined && body.values === undefined) {
        const current = loadCompactionSettings();
        const override = parseCompactionOverride(body.compaction);
        const saved = platform.saveCompactionSettings(effectiveCompaction(current, override));
        return c.json({ ...settingsPayload(), compaction: saved });
      }
      if (body.values !== undefined) {
        if (typeof body.values !== 'object' || body.values === null || Array.isArray(body.values)) {
          return c.json({ error: 'values 必须是对象' }, 400);
        }
        platform.saveGlobalSettings(body.values);
      }
      return c.json(globalSettingsPayload());
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put('/api/settings/model-compaction', async (c) => {
    const body = (await parseJsonBody(c, {})) as { modelCompaction?: Record<string, number | null> };
    try {
      const patch = body.modelCompaction;
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        return c.json({ error: 'modelCompaction 必须是对象（值为 null 表示删除该模型）' }, 400);
      }
      return c.json({ modelCompaction: platform.saveModelCompaction(patch) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get('/api/bots/:id/settings', (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    return c.json(botSettingsPayload(botId));
  });

  app.put('/api/bots/:id/settings', async (c) => {
    const botId = c.req.param('id');
    if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
    const body = (await parseJsonBody(c, {})) as { overrides?: Record<string, unknown> };
    try {
      if (typeof body.overrides !== 'object' || body.overrides === null || Array.isArray(body.overrides)) {
        return c.json({ error: 'overrides 必须是对象（空对象表示清空全部覆盖）' }, 400);
      }
      // A `null` value clears that one key; `{}` clears them all. Both are `writeBotOverrides`' own rules.
      platform.saveBotOverrides(botId, body.overrides);
      return c.json(botSettingsPayload(botId));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get('/api/security', (c) => {
    const botId = c.req.query('botId');
    const policy = loadSecurityPolicy();
    const bot = botId ? platform.store.getBot(botId) : undefined;
    return c.json({ policy, effective: effectiveRules(policy, bot?.security), presets: SECURITY_PRESETS });
  });

  app.put('/api/security', async (c) => {
    const body = (await parseJsonBody(c)) as Record<string, unknown>;
    platform.saveSecurity(body as never);
    return c.json(loadSecurityPolicy());
  });

  app.get('/api/user-profile', (c) => c.json({ text: platform.store.readUserProfile() }));
  app.put('/api/user-profile', async (c) => {
    const body = (await parseJsonBody(c)) as { text?: string };
    await platform.saveUserProfile(body.text ?? '');
    return c.json({ ok: true });
  });
}
