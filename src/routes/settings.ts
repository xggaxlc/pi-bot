// 设置屏路由（D129 Step 3）：原 src/server.ts 的 settings / bot settings / uploads usage 段，
// 以及文件尾部 plugins 段里的 /api/security 与 /api/user-profile（同属设置屏，一起收进来）。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { bool, num, obj, oneOf, opt, str, union, unknown } from '@earendil-works/pi-schema';
import { effectiveCompaction, loadCompactionSettings, parseCompactionOverride } from '../domain/compaction.js';
import type { CompactionPolicy } from '../domain/compaction.js';
import { effectiveRules, loadSecurityPolicy, parseSandboxMode, SECURITY_PRESETS } from '../domain/security.js';
import type { SecurityPolicy } from '../contracts/settings.js';
import { detectSandbox } from '../runtime/sandbox-detect.js';
import { sandboxStatus } from '../runtime/sandbox.js';
import { readModelCompaction, resolveSettings, SETTINGS, getSpec } from '../domain/settings.js';
import { UPLOADS_TRASH_RETENTION_DAYS, trashedUploadsUsage } from '../domain/uploads-trash.js';
import { createLogger } from '../log.js';
import type { Platform } from '../runtime/platform.js';
import { readUsageDaily, resolveUsageWindow } from '../runtime/usage-ledger.js';
import { listAllUploads } from '../uploads-gc.js';
import { parseJsonBody } from './http.js';

const log = createLogger('usage');

/** `uploads.retentionDays` 调小时，请求可以带的确认标记（query 或 body）。 */
const RETENTION_CONFIRM_CODE = 'uploads.retention.confirm';

const updateSettingsSchema = obj(
  {
    values: opt(unknown()),
    compaction: opt(unknown()),
    confirm: opt(union([bool(), num()])),
  },
  { open: true },
);

const updateModelCompactionSchema = obj(
  {
    modelCompaction: opt(unknown()),
  },
  { open: true },
);

const updateBotSettingsSchema = obj(
  {
    overrides: opt(unknown()),
  },
  { open: true },
);

const updateSecuritySchema = obj(
  {
    preset: oneOf(['strict', 'standard', 'open'] as const),
    // D233：本机命令沙箱模式 auto / required / off（互斥），缺省 auto；只有网页（或人工改 security.yaml）能改。
    // 布尔是第一版草稿的写法：false = off，true = auto。
    sandbox: opt(union([oneOf(['auto', 'required', 'off'] as const), bool()])),
  },
  { open: true },
);

const updateUserProfileSchema = obj({
  text: opt(str()),
});

/**
 * 在 `uploads.retentionDays` 从 `current` 调到 `next` 的那一刻，会**多**移出多少个文件。
 *
 * 「多」是相对旧值算的：已经超过旧值的文件本来就要被移走，把它们算进去就是吓人。不读缓存、不读索引，直接
 * 一次目录扫描（与下一轮扫描同一份数据源，不另存一份可能过时的计数）。
 */
function countAdditionallyTrashed(platform: Platform, current: number, next: number, now: number): number {
  const dayMs = 24 * 60 * 60 * 1000;
  const files = listAllUploads(platform.store.listBots().map((bot) => bot.id));
  return files.filter((file) => {
    const age = now - file.mtimeMs;
    return age > next * dayMs && !(age > current * dayMs);
  }).length;
}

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
    const trash = trashedUploadsUsage();
    return c.json({
      ...usage,
      quotaMb: Number(values['uploads.quotaMb']) || 2048,
      retentionDays: Number(values['uploads.retentionDays']) || 30,
      quotaBytes: (Number(values['uploads.quotaMb']) || 2048) * 1024 * 1024,
      /** 回收站（D180）：设置页只显示条数，不给文件名与路径。 */
      trashFiles: trash.files,
      trashBytes: trash.bytes,
      trashRetentionDays: UPLOADS_TRASH_RETENTION_DAYS,
    });
  });

  /**
   * G-7 用量（R-02）：`GET /api/usage?from=YYYY-MM-DD&to=YYYY-MM-DD&botId=`（09-spec §2 的接口形状）。
   *
   * `rows` 一天一行（`day` 倒序），`total` 是各列求和（09-spec §2 说「不要按 Bot 过滤成另一条路由」，`botId` 只是
   * 筛选器，不换分组）。`totalTokens` / `cacheHitRatio` 由这些列算出来、不落库。窗口默认最近 7 天闭区间，
   * 按服务端时区切天，`timezone` / `from` / `to` 原样带回去（调用方不用猜实际窗口）。
   *
   * 两种失败分开：参数错 → 400 + 固定 `code`；读失败 → 500 + 固定 `code`，**正文不含 SQLite 原文**
   * （`SQLITE_BUSY` / `no such table: usage_daily` 之类只进日志，G-16 的教训）。
   */
  app.get('/api/usage', (c) => {
    const resolved = resolveUsageWindow({ from: c.req.query('from'), to: c.req.query('to') });
    // `=== false` 而不是 `!resolved.ok`：根 tsconfig 是 `strict: false`，布尔字面量的可辨识联合在那里不窄化。
    if (resolved.ok === false) return c.json({ error: resolved.error, code: resolved.code }, 400);
    const botId = (c.req.query('botId') ?? '').trim() || undefined;
    try {
      const { rows, total } = readUsageDaily({
        db: platform.db.db,
        from: resolved.window.from,
        to: resolved.window.to,
        ...(botId === undefined ? {} : { botId }),
      });
      return c.json({ ...resolved.window, ...(botId === undefined ? {} : { botId }), rows, total });
    } catch (error) {
      log.error('usage query failed', error);
      return c.json(
        { error: '用量数据暂时读不出来，请稍后再试（详情见服务端日志）', code: 'usage_unavailable' },
        500,
      );
    }
  });

  app.put('/api/settings', async (c) => {
    const body = (await parseJsonBody(c, updateSettingsSchema, { fallback: {} })) as {
      values?: Record<string, unknown>;
      compaction?: Partial<CompactionPolicy>;
      /** 与 query `confirm=1` 等价（老前端 / 脚本方便：不用改 URL）。 */
      confirm?: boolean | number;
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
        // P-e 后半（D180）：把附件保留天数**调小**要先确认。
        //
        // 只拦这一种：调大 / 调平 / 带 confirm / 不碰这个键，全部直通。自动扫描永远不走这条路由，所以
        // 「无界面时永不执行」的弹窗在夜间不会出现（规格 §4）。
        const requested = body.values['uploads.retentionDays'];
        if (requested !== undefined && requested !== null) {
          const spec = getSpec('uploads.retentionDays');
          const next = Number(requested);
          const current = Number(resolveSettings().values['uploads.retentionDays']);
          const confirmed = c.req.query('confirm') === '1' || body.confirm === true || body.confirm === 1;
          // 只拦**合法**的新值：越界的（0 / 366 / 非整数）交给 `saveGlobalSettings` 去报 400，不要在这里
          // 把一次参数错误包装成一句「要不要确认」（那样用户点确认之后还是 400）。
          const inRange =
            spec !== undefined &&
            Number.isFinite(next) &&
            Number.isInteger(next) &&
            next >= (spec.min ?? Number.NEGATIVE_INFINITY) &&
            next <= (spec.max ?? Number.POSITIVE_INFINITY);
          if (inRange && Number.isFinite(current) && next < current && !confirmed) {
            const additionalFiles = countAdditionallyTrashed(platform, current, next, Date.now());
            // **一个文件都不会多移出时不要确认**：那个 409 的正文会是「会多移出 0 个文件」，纯噪音，而且没人
            // 能从一句「确认」里知道它确认了什么。没有东西要丢时的调小直接保存。
            if (additionalFiles > 0) {
              return c.json(
                {
                  error:
                    `附件保留天数从 ${current} 天改到 ${next} 天，会多移出 ${additionalFiles} 个文件到回收站` +
                    `（${UPLOADS_TRASH_RETENTION_DAYS} 天后物理删除）。确认请带 confirm=1 再保存。`,
                  code: RETENTION_CONFIRM_CODE,
                  current,
                  next,
                  additionalFiles,
                  trashRetentionDays: UPLOADS_TRASH_RETENTION_DAYS,
                },
                409,
              );
            }
          }
        }
        platform.saveGlobalSettings(body.values);
      }
      return c.json(globalSettingsPayload());
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put('/api/settings/model-compaction', async (c) => {
    const body = (await parseJsonBody(c, updateModelCompactionSchema, { fallback: {} })) as {
      modelCompaction?: Record<string, number | null>;
    };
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
    const body = (await parseJsonBody(c, updateBotSettingsSchema, { fallback: {} })) as {
      overrides?: Record<string, unknown>;
    };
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
    // D233：`?recheck=1` 真跑一次沙箱探测（用户按提示修完点「重新检测」），否则用缓存。
    const detection = c.req.query('recheck') === '1' ? detectSandbox({ maxAgeMs: 0 }) : detectSandbox();
    return c.json({ policy, effective: effectiveRules(policy, bot?.security), presets: SECURITY_PRESETS, sandbox: sandboxStatus(policy, detection) });
  });

  app.put('/api/security', async (c) => {
    const body = (await parseJsonBody(c, updateSecuritySchema)) as { preset: SecurityPolicy['preset']; sandbox?: unknown };
    const next: SecurityPolicy = { preset: body.preset };
    if (body.sandbox !== undefined) next.sandbox = parseSandboxMode(body.sandbox);
    platform.saveSecurity(next);
    return c.json(loadSecurityPolicy());
  });

  app.get('/api/user-profile', (c) => c.json({ text: platform.store.readUserProfile() }));
  app.put('/api/user-profile', async (c) => {
    const body = await parseJsonBody(c, updateUserProfileSchema);
    await platform.saveUserProfile(body.text ?? '');
    return c.json({ ok: true });
  });
}
