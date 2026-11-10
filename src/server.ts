import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import type { Cursor } from '@earendil-works/pi-durable';
import { DEFAULTS, PATHS } from './config.js';
import { AttachmentError, resolveUpload, uploadContentType } from './attachments.js';
import type { IncomingFile } from './attachments.js';
import { createHealthRouter, getHealthStatus } from './health.js';
import { findRepoRoot, runUpgrade } from './cli/update.js';
import { formatUptime } from './cli/status.js';
import { createUpdateStatusHandler, updateStatusCache } from './runtime/update-status.js';
import { Platform } from './runtime/platform.js';
import type { ThreadEntry } from './runtime/platform.js';
import { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX } from './runtime/platform.js';
import { effectiveCompaction, loadCompactionSettings, parseCompactionOverride } from './domain/compaction.js';
import type { CompactionPolicy } from './domain/compaction.js';
import { loadPluginsFile } from './domain/plugins.js';
import { BotIdExistsError, BotIdInvalidError, TemplateExistsError, TemplateNotFoundError } from './domain/store.js';
import { readModelCompaction, resolveSettings, SETTINGS } from './domain/settings.js';
import { resolveDefaultTimezone } from './domain/cron.js';
import { effectiveRules, loadSecurityPolicy, SECURITY_PRESETS } from './domain/security.js';
import {
  deleteProvider,
  fetchProviderModels,
  KNOWN_APIS,
  KNOWN_PROVIDERS,
  listProviders,
  probeProvider,
  readModelsJson,
  saveProvider,
  toProviderSummary,
} from './domain/providers.js';
import {
  listMcpServersStatus,
  removeMcpServer,
  testMcpServer,
  upsertMcpServer,
} from './plugins/mcp.js';
import type { CreateScheduledTaskInput, UpdateScheduledTaskPatch } from './runtime/scheduler.js';
import { createLogger } from './log.js';
import type { MemoryOp, MemoryScope } from './memory/store.js';
import type { BotConfig, ThinkingLevel } from './domain/types.js';

import {
  deleteEnvironment,
  detectDefaultIdentityFile,
  getEnvironment,
  listEnvironments,
  parseLocalSshConfig,
  sanitizeSshError,
  upsertEnvironment,
  validateEnvironmentConfig,
  type RemoteEnvironmentConfig,
} from './domain/environments.js';
import { HostKeyChangedError, HostKeyUnknownError, SshError } from '@earendil-works/pi-env';

const log = createLogger('server');
const app = new Hono();

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    const code = err.status === 400 ? 'bad_request' : 'http_error';
    return c.json({ error: err.message, code }, err.status);
  }
  if (err instanceof SyntaxError || (err as any)?.name === 'SyntaxError') {
    return c.json({ error: `Malformed JSON: ${err.message}`, code: 'bad_request' }, 400);
  }
  log.error('unhandled route error', err);
  return c.json({ error: err.message || 'Internal Server Error', code: 'internal_error' }, 500);
});

/**
 * Safely parse JSON request body, raising a 400 HTTPException on malformed JSON instead of naked 500.
 */
export async function parseJsonBody<T = any>(c: Context, fallback?: T): Promise<T> {
  try {
    return await c.req.json<T>();
  } catch (err: any) {
    if (fallback !== undefined) {
      try {
        const text = await c.req.text();
        if (!text || !text.trim()) {
          return fallback;
        }
      } catch {
        return fallback;
      }
    }
    throw new HTTPException(400, { message: `Malformed JSON: ${err?.message || 'Invalid JSON'}` });
  }
}

const platform = new Platform();
await platform.start();

// ---------------------------------------------------------------- bootstrap
app.get('/api/bootstrap', async (c) => {
  const bots = platform.store.listBots();
  return c.json({
    version: getHealthStatus().version,
    bots,
    groups: platform.store.listGroups(),
    templates: platform.store.listTemplates().map((template) => ({
      id: template.id,
      name: template.name,
      title: template.title,
      description: template.description,
      avatar: template.avatar,
    })),
    models: platform.models.list(),
    settings: {
      compaction: loadCompactionSettings(),
      values: resolveSettings().values,
    },
    statuses: platform.botStatuses(),
    schedules: platform.listScheduledTasks(),
    defaultTimezone: resolveDefaultTimezone(),
  });
});

// ---------------------------------------------------------------- system
app.get('/api/system/version', (c) => {
  const dataDir = process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const port = Number(process.env.PI_BOT_PORT ?? 3210);
  const health = getHealthStatus();

  const repoRoot = findRepoRoot();
  let commit = process.env.PI_BOT_COMMIT || process.env.GIT_COMMIT || process.env.COMMIT_SHA || 'unknown';
  if (commit === 'unknown') {
    try {
      const out = child_process.spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 2000,
      });
      if (out.status === 0 && out.stdout.trim()) {
        commit = out.stdout.trim();
      }
    } catch {
      // ignore
    }
  }
  if (commit === 'unknown') {
    try {
      const commitFile = path.join(repoRoot, '.commit');
      if (fs.existsSync(commitFile)) {
        const text = fs.readFileSync(commitFile, 'utf8').trim();
        if (text) commit = text.slice(0, 7);
      }
    } catch {
      // ignore
    }
  }

  return c.json({
    version: health.version,
    commit,
    nodeVersion: process.version,
    uptime: health.uptime,
    uptimeFormatted: formatUptime(health.uptime),
    dataDir: path.resolve(dataDir),
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    port,
  });
});

// 走进程内缓存（成功 10min / 失败 60s）：这个接口每次回源都要 git fetch，见 `runtime/update-status.ts`。
// `?force=1`（或 `?refresh=1`）绕过缓存，只给关于页的「检查更新」按钮用。
app.get('/api/system/update-status', createUpdateStatusHandler(updateStatusCache));

app.post('/api/system/upgrade', async (c) => {
  const result = await runUpgrade({ detach: true });
  return c.json(result);
});

app.get('/api/models', (c) => c.json(platform.models.list()));

// ---------------------------------------------------------------- providers
app.get('/api/providers', (c) => {
  const providers = listProviders(undefined, platform.models);
  return c.json(providers);
});

app.put('/api/providers/:id', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id || !/^[a-zA-Z0-9_\-]+$/.test(id)) {
    return c.json({ error: '无效的厂商 ID，只允许英文字母、数字、下划线与连字符' }, 400);
  }

  const body = (await parseJsonBody(c)) as any;

  if (body.api && !KNOWN_APIS.has(body.api)) {
    return c.json(
      { error: `不支持的 API 协议类型: ${body.api}。可选类型: ${Array.from(KNOWN_APIS).join(', ')}` },
      400,
    );
  }

  if (!KNOWN_PROVIDERS.has(id)) {
    if (!Array.isArray(body.models) || body.models.length === 0) {
      return c.json(
        { error: '自定义模型厂商必须提供至少一个模型配置（models 列表不能为空）' },
        400,
      );
    }
    for (const m of body.models) {
      if (!m || typeof m !== 'object' || !m.id || typeof m.id !== 'string' || !m.id.trim()) {
        return c.json({ error: '每个模型配置必须包含有效的 id' }, 400);
      }
    }
  }

  try {
    saveProvider(id, body);
    await platform.reloadModels();
    const summary = toProviderSummary(id, readModelsJson().providers?.[id] || {}, platform.models);
    return c.json(summary);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

app.delete('/api/providers/:id', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id) return c.json({ error: '厂商 ID 不能为空' }, 400);

  try {
    deleteProvider(id);
    await platform.reloadModels();
    return c.json({ ok: true, id });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

app.post('/api/providers/:id/probe', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id) return c.json({ ok: false, status: 400, error: '厂商 ID 不能为空' }, 400);

  const body = await parseJsonBody(c, {});
  const result = await probeProvider(id, body);
  return c.json(result);
});

app.post('/api/providers/fetch-models', async (c) => {
  const body = (await parseJsonBody(c, {})) as any;
  const result = await fetchProviderModels(body);
  return c.json(result);
});

app.post('/api/providers/:id/fetch-models', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  const body = (await parseJsonBody(c, {})) as any;
  const result = await fetchProviderModels({ ...body, providerId: id || undefined });
  return c.json(result);
});

// ---------------------------------------------------------------- mcp
app.get('/api/mcp', (c) => {
  return c.json(listMcpServersStatus());
});

app.put('/api/mcp/:id', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id || !/^[a-zA-Z0-9_\-]+$/.test(id)) {
    return c.json({ error: '无效的 MCP 服务 ID，只允许英文字母、数字、下划线与连字符' }, 400);
  }

  const body = (await parseJsonBody(c)) as any;

  const isStdio = typeof body.command === 'string' && body.command.trim().length > 0;
  const isSse = typeof body.url === 'string' && body.url.trim().length > 0;
  if (!isStdio && !isSse) {
    return c.json({ error: 'MCP 服务配置必须提供有效的 command 命令行或 url 端点' }, 400);
  }

  try {
    const status = await upsertMcpServer(id, body);
    return c.json(status);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

app.delete('/api/mcp/:id', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id) return c.json({ error: '服务 ID 不能为空' }, 400);

  try {
    const removed = await removeMcpServer(id);
    if (!removed) {
      return c.json({ error: `MCP 服务 "${id}" 不存在` }, 404);
    }
    return c.json({ ok: true, id });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

app.post('/api/mcp/:id/test', async (c) => {
  const rawId = c.req.param('id');
  const id = decodeURIComponent(rawId || '').trim();
  if (!id) return c.json({ ok: false, error: '服务 ID 不能为空' }, 400);

  try {
    const result = await testMcpServer(id);
    return c.json(result);
  } catch (error) {
    return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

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

function botPayload(bot: BotConfig) {
  const memory = platform.memory.read('bot', bot);
  return {
    ...bot,
    soul: platform.store.readSoul(bot.id),
    cwd: platform.store.resolveCwd(bot),
    memory: { text: memory.text, used: memory.used, limit: memory.limit },
    // Transitional: an old cached bundle still reads this. Compaction has no bot level any more.
    effectiveCompaction: loadCompactionSettings(),
  };
}

// --------------------------------------------------------------------- bots
app.get('/api/bots', (c) => c.json(platform.store.listBots()));

app.get('/api/bots/:id', (c) => {
  const bot = platform.store.getBot(c.req.param('id'));
  if (!bot) return c.json({ error: 'Bot 不存在' }, 404);
  return c.json(botPayload(bot));
});

/**
 * The bot's one and only conversation. A bot has exactly one DM thread; task threads are execution
 * contexts, not conversations the user can open. `ensureDmThread` creates it on first use, so the
 * UI always gets an id even before the first message.
 */
app.get('/api/bots/:id/thread', async (c) => {
  const id = c.req.param('id');
  if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
  const conversation = await platform.ensureDmThread(id);
  return c.json({ conversationId: String(conversation.id) });
});

app.post('/api/bots', async (c) => {
  const body = (await parseJsonBody(c)) as {
    name?: string;
    id?: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'] | string;
    thinkingLevel?: BotConfig['thinkingLevel'];
    group?: string | null;
    workspace?: string | null;
    template?: string;
  };
  if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
  if (body.group && !platform.store.getGroup(body.group)) return c.json({ error: '组不存在' }, 400);
  if (body.id !== undefined && typeof body.id !== 'string') {
    return c.json({ error: 'id 必须是字符串' }, 400);
  }
  const id = typeof body.id === 'string' ? (body.id.trim() || body.id) : undefined;
  try {
    const resolvedModel = body.model
      ? (typeof body.model === 'string' ? platform.models.resolve(body.model) : body.model)
      : platform.models.defaultModelRef();
    const bot = body.template
      ? platform.store.createBotFromTemplate(body.template, {
          name: body.name,
          id,
          avatar: body.avatar,
          soul: body.soul,
          group: body.group ?? null,
          workspace: body.workspace ?? null,
        })
      : platform.store.createBot({
          name: body.name,
          id,
          title: body.title,
          avatar: body.avatar,
          soul: body.soul,
          model: resolvedModel,
          thinkingLevel: body.thinkingLevel,
          group: body.group ?? null,
          workspace: body.workspace ?? null,
        });
    return c.json(bot);
  } catch (error) {
    if (error instanceof BotIdExistsError) {
      return c.json({ error: error.message }, 409);
    }
    if (error instanceof BotIdInvalidError) {
      return c.json({ error: error.message }, 400);
    }
    if (body.template) return templateFailure(c, error);
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/bots/:id', async (c) => {
  const id = c.req.param('id');
  const existing = platform.store.getBot(id);
  if (!existing) return c.json({ error: 'Bot 不存在' }, 404);
  const body = (await parseJsonBody(c)) as Partial<BotConfig> & {
    soul?: string;
    memory?: string;
    model?: BotConfig['model'] | string | null;
  };
  const { soul, memory, model, ...patch } = body;
  delete patch.id;
  delete patch.createdAt;
  delete patch.updatedAt;
  if ('name' in patch) {
    const name = typeof patch.name === 'string' ? patch.name.trim() : '';
    if (!name) return c.json({ error: '名称不能为空' }, 400);
    patch.name = name.slice(0, 80);
  }
  if ('title' in patch && typeof patch.title === 'string') patch.title = patch.title.trim().slice(0, 80);
  if ('approvalMode' in patch && patch.approvalMode !== 'off') patch.approvalMode = undefined;
  let targetPinned = existing.pinned;
  if ('pinned' in patch) {
    targetPinned = patch.pinned === true ? true : undefined;
    delete patch.pinned;
  }
  if ('group' in patch) {
    const group = typeof patch.group === 'string' ? patch.group.trim() : '';
    if (!group) patch.group = null;
    else if (!platform.store.getGroup(group)) return c.json({ error: '组不存在' }, 400);
    else patch.group = group;
  }
  let resolvedModel = existing.model;
  if (model === null || model === '') {
    resolvedModel = undefined;
  } else if (model !== undefined) {
    resolvedModel = typeof model === 'string' ? platform.models.resolve(model) : model;
  }
  if (typeof memory === 'string') {
    const written = platform.memory.replaceAll('bot', memory, { ...existing, ...patch, id }, {
      botId: id,
      source: 'ui',
    });
    if (!written.ok) return c.json({ error: written.message }, 400);
  }
  let next: BotConfig;
  try {
    next = platform.store.saveBot({
      ...existing,
      ...patch,
      id,
      pinned: targetPinned,
      model: resolvedModel,
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
  if (typeof soul === 'string') platform.store.writeSoul(id, soul);

  // A folder move or pin change does not change the prompt. Model, thinking, persona, name, and memory do.
  const onlyGroupOrPin = Object.keys(body).every((key) => key === 'group' || key === 'pinned');
  if (!onlyGroupOrPin) {
    const threads = await platform.listThreads(id);
    for (const thread of threads) {
      await platform.refreshMemory(thread.conversationId);
    }
  }

  const saved = platform.store.getBot(id) ?? next;
  return c.json(botPayload(saved));
});

app.delete('/api/bots/:id', async (c) => {
  const id = c.req.param('id');
  const bot = platform.store.getBot(id);
  if (!bot) return c.json({ error: 'Bot 不存在' }, 404);
  // D119: a deleted executor will never finish its work-order session, so its unfinished tasks must be settled
  // here — before the bot is gone (the notice names it), and so the concurrency quota is clean if the same id is re-created.
  await platform.settleTasksOfDeletedBot({ botId: id, botName: bot.name });
  await platform.deleteScheduledTasksForBot(id);
  platform.store.deleteBot(id);
  return c.json({ ok: true });
});

// ----------------------------------------------------------- environments (SSH / pi-env)
function maskEnvironment(env: RemoteEnvironmentConfig) {
  return {
    id: env.id,
    name: env.name,
    description: env.description,
    host: env.host,
    port: env.port,
    user: env.user,
    cwd: env.cwd,
    hasIdentityFile: Boolean(env.identityFile),
    enabled: env.enabled !== false,
  };
}

app.get('/api/environments', (c) => {
  return c.json(listEnvironments().map(maskEnvironment));
});

app.get('/api/environments/ssh-config', (c) => {
  const hosts = parseLocalSshConfig();
  const defaultIdentityFile = detectDefaultIdentityFile();
  return c.json({ hosts, defaultIdentityFile });
});

app.put('/api/environments/:id', async (c) => {
  const id = c.req.param('id');
  const body = ((await parseJsonBody(c, {})) || {}) as Partial<RemoteEnvironmentConfig>;
  const existing = getEnvironment(id);
  const candidate = {
    ...(existing?.identityFile ? { identityFile: existing.identityFile } : {}),
    ...body,
    id,
  };
  try {
    validateEnvironmentConfig(candidate);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  platform.closeEnvironmentConnection(id);
  const saved = upsertEnvironment(candidate);
  return c.json(maskEnvironment(saved));
});

app.delete('/api/environments/:id', (c) => {
  const id = c.req.param('id');
  const existing = getEnvironment(id);
  if (!existing) {
    return c.json({ error: '运行环境不存在' }, 404);
  }
  platform.closeEnvironmentConnection(id);
  deleteEnvironment(id);
  return c.json({ ok: true });
});

app.post('/api/environments/:id/scan', async (c) => {
  const id = c.req.param('id');
  if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
  try {
    const result = await platform.scanEnvironmentHostKey(id);
    return c.json(result);
  } catch (err) {
    if (err instanceof HostKeyChangedError) {
      return c.json({ error: '主机密钥已变动，可能存在风险，请清除已知密钥后再重新扫描', code: 'host_key_changed' }, 409);
    }
    const sanitized = sanitizeSshError(err);
    if (err instanceof SshError) {
      return c.json({ error: sanitized.message, code: 'ssh_error', ...(sanitized.stderr ? { stderr: sanitized.stderr } : {}) }, 400);
    }
    return c.json({ error: sanitized.message, code: 'scan_failed' }, 400);
  }
});

app.post('/api/environments/:id/accept', async (c) => {
  const id = c.req.param('id');
  if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
  const body = ((await parseJsonBody(c, {})) || {}) as { lines?: string[] };
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return c.json({ error: '缺少主机密钥行 (lines)', code: 'invalid_lines' }, 400);
  }
  try {
    await platform.acceptEnvironmentHostKey(id, body.lines);
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof HostKeyChangedError) {
      return c.json({ error: '主机密钥与现有记录冲突，请先清除已知密钥', code: 'host_key_changed' }, 409);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err), code: 'accept_failed' }, 400);
  }
});

app.post('/api/environments/:id/forget', async (c) => {
  const id = c.req.param('id');
  if (!getEnvironment(id)) return c.json({ error: '运行环境不存在' }, 404);
  try {
    await platform.forgetEnvironmentHostKey(id);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err), code: 'forget_failed' }, 400);
  }
});

app.post('/api/environments/:id/probe', async (c) => {
  const id = c.req.param('id');
  const existing = getEnvironment(id);
  if (!existing) return c.json({ error: '运行环境不存在' }, 404);
  if (existing.enabled === false) {
    return c.json({ error: '远程机器已停用', code: 'environment_disabled' }, 400);
  }
  const body = ((await parseJsonBody(c, {})) || {}) as { autoAccept?: boolean };
  try {
    const result = await platform.probeEnvironment(id, {
      autoAccept: body.autoAccept !== false,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof HostKeyUnknownError) {
      return c.json({ error: '主机密钥未受信任，请先扫描并接受主机指纹', code: 'host_key_unknown' }, 409);
    }
    if (err instanceof HostKeyChangedError) {
      return c.json({ error: '主机密钥已变动，可能存在风险，请清除已知密钥后再重新扫描', code: 'host_key_changed' }, 409);
    }
    const sanitized = sanitizeSshError(err);
    if (err instanceof SshError) {
      return c.json({ error: sanitized.message, code: 'ssh_error', ...(sanitized.stderr ? { stderr: sanitized.stderr } : {}) }, 400);
    }
    return c.json({ error: sanitized.message, code: 'probe_failed' }, 400);
  }
});

app.post('/api/bots/:id/clone', async (c) => {
  const body = (await parseJsonBody(c)) as { name?: string; copyMemory?: boolean; copySkills?: boolean };
  if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
  try {
    return c.json(
      platform.store.cloneBot(c.req.param('id'), {
        name: body.name,
        copyMemory: Boolean(body.copyMemory),
        copySkills: Boolean(body.copySkills),
      }),
    );
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

/**
 * Save a bot as a user template.
 *
 * The id is derived from the bot's name, so a second bot with the same name would silently replace the first
 * persona. That now needs `?overwrite=1`; without it the answer is 409 (D50).
 */
app.post('/api/bots/:id/template', (c) => {
  const botId = c.req.param('id');
  // Same shape as `GET /api/skills/:botId`: a missing bot is 404, not a generic 400 from `requireBot`.
  if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在', code: 'bot_not_found' as const }, 404);
  const overwrite = c.req.query('overwrite') === '1';
  try {
    return c.json({ ok: true, templateId: platform.store.saveAsTemplate(botId, { overwrite }) });
  } catch (error) {
    if (error instanceof TemplateExistsError) return templateFailure(c, error);
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

/**
 * Template routes share one error mapping. A bad id is the caller's mistake (400), a missing template is 404, and
 * a collision is 409 — the three cases the UI has to tell apart.
 */
function templateFailure(c: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TemplateExistsError) return c.json({ error: message, code: 'template_exists' as const }, 409);
  // By type, not by message: the wording is not an API contract (D51).
  if (error instanceof TemplateNotFoundError) return c.json({ error: message, code: 'template_not_found' as const }, 404);
  return c.json({ error: message, code: 'template_invalid' as const }, 400);
}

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
  const body = ((await parseJsonBody(c, {})) || {}) as {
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
  const body = ((await parseJsonBody(c, {})) || {}) as {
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

// ------------------------------------------------------------------- skills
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

// --------------------------------------------------------- list groups
app.get('/api/groups', (c) => c.json(platform.store.listGroups()));

app.post('/api/groups', async (c) => {
  const body = (await parseJsonBody(c)) as { name?: string };
  try {
    return c.json(platform.store.createGroup(body.name ?? ''));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/groups/:id', async (c) => {
  const body = (await parseJsonBody(c)) as { name?: string; pinned?: unknown };
  if (!('name' in body) && !('pinned' in body)) {
    return c.json({ error: '必须提供 name 或 pinned' }, 400);
  }
  const id = c.req.param('id');
  try {
    const patch: { name?: string; pinned?: boolean } = {};
    if ('name' in body) {
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return c.json({ error: '组名不能为空' }, 400);
      }
      patch.name = body.name.trim().slice(0, 40);
    }
    if ('pinned' in body) {
      patch.pinned = body.pinned === true;
    }
    return c.json(platform.store.updateGroup(id, patch));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, message === '组不存在' ? 404 : 400);
  }
});

app.delete('/api/groups/:id', (c) => {
  try {
    const kept = platform.store.deleteGroup(c.req.param('id'));
    return c.json({ ok: true, kept });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, message === '组不存在' ? 404 : 400);
  }
});

// --------------------------------------------------------------- workspaces
app.get('/api/workspaces', (c) => c.json(platform.store.listWorkspaces()));
app.post('/api/workspaces', async (c) => {
  const body = (await parseJsonBody(c)) as { name?: string; path?: string; description?: string };
  if (!body.name?.trim() || !body.path?.trim()) return c.json({ error: 'name 和 path 必填' }, 400);
  try {
    return c.json(platform.store.createWorkspace({ name: body.name, path: body.path, description: body.description }));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

// ------------------------------------------------------------------ threads
app.get('/api/threads', async (c) => {
  const botId = c.req.query('botId');
  const threads = await platform.listThreads(botId);
  return c.json(threads);
});

/**
 * Sidebar unread badges: the newest entry seq of every bot's DM. The watermark that turns these numbers into a count
 * lives in the browser (localStorage) — the server keeps no read state, which is what makes this endpoint a pure
 * read. Polled from the sidebar alone; the per-conversation SSE cannot tell a window about other bots' messages.
 */
app.get('/api/unread', async (c) => c.json({ bots: await platform.dmActivities() }));

app.get('/api/threads/:conversationId', async (c) => {
  const conversationId = c.req.param('conversationId');
  // `?taskId=` reads the work-order session (or a private subagent session) instead of the dm the card lives in.
  const taskId = c.req.query('taskId');
  const [transcript, live, threads] = await Promise.all([
    // A task's interval is already bounded by the task itself, so it is never truncated; the chat window is.
    taskId
      ? platform.transcriptForTask(conversationId, taskId).then((entries) => ({ entries, truncated: false }))
      : platform.transcriptWindow(conversationId),
    platform.liveState(conversationId),
    platform.listThreads(),
  ]);
  return c.json({
    thread: threads.find((thread) => thread.conversationId === conversationId),
    entries: transcript.entries,
    truncated: transcript.truncated,
    live,
  });
});

/**
 * Storage cursors are opaque JSON objects; base64url keeps them URL-safe and opaque to the caller.
 * The route never interprets them beyond a shape check — direction rides inside the cursor.
 */
const encodeHistoryCursor = (cursor: Cursor | null): string | null =>
  cursor ? Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') : null;

/**
 * Decode a cursor this endpoint handed out. It is user input on the way back, so anything that is not a
 * JSON object with a numeric `after` (and a known `order`) is rejected here rather than thrown by storage.
 */
const decodeHistoryCursor = (raw: string): Cursor | undefined => {
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { after?: unknown; order?: unknown };
    if (typeof value?.after !== 'number' || !Number.isSafeInteger(value.after)) return undefined;
    if (value.order !== undefined && value.order !== 'ascending' && value.order !== 'descending') return undefined;
    return value.order === undefined
      ? { after: value.after }
      : { after: value.after, order: value.order as 'ascending' | 'descending' };
  } catch {
    return undefined;
  }
};

/**
 * Raw history paging (PRD §14.6 M5). `GET /api/threads/:cid` stays the *current* topic (it reads
 * `context()`, so a reset ends it); this endpoint reads the raw history, so the topics a reset hid are
 * still readable. Read-back only: what this returns never changes what the model sees.
 *
 * `limit` defaults to `HISTORY_PAGE_DEFAULT`, capped at `HISTORY_PAGE_MAX`. `cursor` pages in the
 * direction it was issued for. `around=<entryId>` returns the page that *starts* at that entry, for
 * "jump to the beginning of this topic"; an id that is not an entry of this conversation is a 400, never
 * an empty page.
 */
app.get('/api/threads/:conversationId/entries', async (c) => {
  const conversationId = c.req.param('conversationId');
  const rawLimit = c.req.query('limit');
  const parsedLimit = rawLimit === undefined ? HISTORY_PAGE_DEFAULT : Number.parseInt(rawLimit, 10);
  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
    return c.json({ error: `limit 必须是正整数（上限 ${HISTORY_PAGE_MAX}）`, code: 'invalid_limit' }, 400);
  }
  const rawCursor = c.req.query('cursor');
  const around = c.req.query('around');
  if (rawCursor && around) {
    return c.json({ error: 'cursor 与 around 不能同时使用', code: 'invalid_query' }, 400);
  }
  let cursor: Cursor | undefined;
  if (rawCursor) {
    cursor = decodeHistoryCursor(rawCursor);
    if (!cursor) return c.json({ error: 'cursor 无法解析', code: 'invalid_cursor' }, 400);
  }

  const result = await platform.historyPage(conversationId, {
    limit: Math.min(parsedLimit, HISTORY_PAGE_MAX),
    cursor,
    around,
  });
  // `ok === false` rather than `!result.ok`: this project compiles with `strict: false`, where the
  // negated form does not narrow the union (verified with tsc).
  if (result.ok === false) {
    return result.reason === 'conversation'
      ? c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404)
      : c.json({ error: `条目不存在: ${around}`, code: 'entry_not_found' }, 400);
  }
  // `entries` is chronological (oldest first); `nextCursor` walks toward older, `prevCursor` toward newer.
  return c.json({
    entries: result.page.entries,
    nextCursor: encodeHistoryCursor(result.page.nextCursor),
    prevCursor: encodeHistoryCursor(result.page.prevCursor),
  });
});

/**
 * Topic list for the sidebar (PRD §14.6, D25/D27): the raw history split at `pi.reset` boundaries, same
 * read-back surface as `/entries`, so the topics a reset hid stay listable. Read-back only — what it
 * returns never changes what the model sees.
 *
 * `truncated: true` means the scan stopped at its cap and older topics may be missing; `topics` is still
 * chronological and its last item is still `isCurrent`.
 */
app.get('/api/threads/:conversationId/topics', async (c) => {
  const conversationId = c.req.param('conversationId');
  const maxParam = c.req.query('maxRecords');
  const maxRecords = maxParam ? Number(maxParam) : undefined;
  const result = await platform.topics(
    conversationId,
    Number.isFinite(maxRecords) && maxRecords > 0 ? maxRecords : undefined,
  );
  // `ok === false` rather than `!result.ok`: `strict: false` does not narrow the negated form.
  if (result.ok === false) {
    return c.json({ error: `会话不存在: ${conversationId}`, code: 'conversation_not_found' }, 404);
  }
  return c.json({ topics: result.topics, truncated: result.truncated });
});

app.post('/api/threads/:conversationId/abort', async (c) => {
  await platform.abortThread(c.req.param('conversationId'));
  return c.json({ ok: true });
});

app.post('/api/threads/:conversationId/queue/:submissionId/steer', async (c) => {
  const conversationId = c.req.param('conversationId');
  const submissionId = c.req.param('submissionId');
  const success = await platform.steerQueueItem(conversationId, submissionId);
  return c.json({ ok: success });
});

app.post('/api/threads/:conversationId/queue/:submissionId/interrupt', async (c) => {
  const conversationId = c.req.param('conversationId');
  const submissionId = c.req.param('submissionId');
  const success = await platform.interruptQueueItem(conversationId, submissionId);
  return c.json({ ok: success });
});

app.patch('/api/threads/:conversationId/queue/:submissionId', async (c) => {
  const body = (await parseJsonBody(c)) as {
    text?: string;
    removeImageNames?: string[];
    removeImageUrls?: string[];
    keepImageUrls?: string[];
  };
  if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
  const success = await platform.editQueueItem(
    c.req.param('conversationId'),
    c.req.param('submissionId'),
    body.text,
    {
      removeImageNames: body.removeImageNames,
      removeImageUrls: body.removeImageUrls,
      keepImageUrls: body.keepImageUrls,
    },
  );
  return c.json({ ok: success });
});

app.delete('/api/threads/:conversationId/queue/:submissionId', async (c) => {
  const conversationId = c.req.param('conversationId');
  const submissionId = c.req.param('submissionId');
  const success = await platform.cancelQueueItem(conversationId, submissionId);
  return c.json({ ok: success });
});

/**
 * Delete one attachment of one `send_file` delivery (D115).
 *
 * A sub-resource of an entry rather than a field on the message endpoint: the thing being named is exactly one
 * attachment of one immutable entry, and `DELETE` on that path says so without a body. The index is the position
 * in the entry's **own** `data.attachments` (stable — entries never renumber), so a client never has to send the
 * stored name, and a stale index can only ever be refused (400), never hit a different file.
 */
app.delete('/api/threads/:conversationId/entries/:entryId/attachments/:index', async (c) => {
  const conversationId = c.req.param('conversationId');
  const entryId = c.req.param('entryId');
  const rawIndex = c.req.param('index');
  const index = Number(rawIndex);
  if (!Number.isSafeInteger(Number(conversationId)) || Number(conversationId) <= 0) {
    return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
  }
  if (!Number.isSafeInteger(Number(entryId)) || Number(entryId) <= 0) {
    return c.json({ error: `条目 id 必须是正整数：${entryId}`, code: 'invalid_entry' }, 400);
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    return c.json({ error: `附件序号必须是非负整数：${rawIndex}`, code: 'invalid_index' }, 400);
  }
  const result = await platform.deleteAttachment({ conversationId, entryId, index });
  if (result.ok) return c.json(result);
  // 4xx for anything the caller can fix, 5xx only when the transcript write itself failed.
  const status =
    result.code === 'conversation_not_found' || result.code === 'entry_not_found'
      ? 404
      : result.code === 'foreign_attachment'
        ? 403
        : result.code === 'write_failed'
          ? 500
          : 400;
  return c.json({ error: result.message, code: result.code }, status);
});

app.post('/api/threads/:conversationId/archive', async (c) => {
  const body = (await parseJsonBody(c, {})) as { archived?: boolean };
  await platform.archiveThread(c.req.param('conversationId'), body.archived !== false);
  return c.json({ ok: true });
});

/** Start a new context; the memory snapshot is refreshed in the same step (design §4.1). */
app.post('/api/threads/:conversationId/reset', async (c) => {
  const body = (await parseJsonBody(c, {})) as { handoff?: string };
  try {
    await platform.resetThread(c.req.param('conversationId'), body.handoff);
    return c.json({ ok: true });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.post('/api/threads/:conversationId/refresh-memory', async (c) => {
  await platform.refreshMemory(c.req.param('conversationId'));
  return c.json({ ok: true });
});

/** A saved paste or attachment. Names are basenames; the directory is the bot's uploads folder. */
app.get('/api/bots/:id/uploads/:name', async (c) => {
  const botId = c.req.param('id');
  if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
  const name = c.req.param('name');
  const file = resolveUpload(botId, name);
  if (!file) return c.json({ error: '文件不存在' }, 404);
  try {
    const bytes = await fs.promises.readFile(file);
    const contentType = uploadContentType(name);
    // Images stay `inline` — an <img> pointing here must render. Everything else is a *download*: this endpoint has
    // no authentication, so a browser must never decide on its own to render the body as a document (an `.svg` or
    // `.html` served inline would be stored XSS on the app's own origin).
    const isImage = contentType.startsWith('image/');
    return new Response(bytes, {
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': isImage
          ? `inline; filename="${encodeURIComponent(name)}"`
          : `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return c.json({ error: '文件不存在' }, 404);
    }
    throw err;
  }
});

/** Submit user input. Returns immediately: the answer arrives through `/api/events`. */
app.post('/api/bots/:id/messages', async (c) => {
  const botId = c.req.param('id');
  if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
  try {
    const body = await readMessagePayload(c);
    if (!body.text.trim() && body.files.length === 0) return c.json({ error: '请输入文字或添加文件' }, 400);
    const result = await platform.sendUserMessage({
      botId,
      text: body.text,
      mode: body.mode,
      threadId: body.threadId,
      files: body.files,
    });
    return c.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, error instanceof AttachmentError ? 400 : 500);
  }
});

// -------------------------------------------------------------------- tasks
app.get('/api/tasks', async (c) => {
  const status = c.req.query('status');
  const botId = c.req.query('botId');
  const tasks = await platform.tasks();
  return c.json(
    tasks.filter(
      (task) =>
        (!status || task.status === status) && (!botId || task.toBotId === botId || task.fromBotId === botId),
    ),
  );
});

app.get('/api/tasks/:id', (c) => {
  const task = platform.db.getTask(c.req.param('id'));
  if (!task) return c.json({ error: '任务不存在' }, 404);
  return c.json(task);
});

/** Manual dispatch from the UI: the user acts as the delegator. */
app.post('/api/tasks', async (c) => {
  const body = (await parseJsonBody(c)) as { fromBotId?: string; toBotId?: string; title?: string; spec?: string; priority?: 'low' | 'normal' | 'high' };
  if (!body.fromBotId || !body.toBotId || !body.title || !body.spec) {
    return c.json({ error: 'fromBotId / toBotId / title / spec 必填' }, 400);
  }
  const conversation = await platform.ensureDmThread(body.fromBotId);
  const result = await platform.assignTask({
    fromConversationId: String(conversation.id),
    toBotId: body.toBotId,
    title: body.title,
    spec: body.spec,
    priority: body.priority,
  });
  return c.json(result, result.ok ? 200 : 400);
});

app.post('/api/tasks/:id/message', async (c) => {
  const body = (await parseJsonBody(c)) as {
    text?: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    fromBotId?: string;
  };
  const task = platform.db.getTask(c.req.param('id'));
  if (!task) return c.json({ error: '任务不存在' }, 404);
  if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
  const result = await platform.messageTask({
    taskId: task.id,
    text: body.text,
    mode: body.mode ?? 'steer',
    fromBotId: body.fromBotId ?? task.fromBotId,
  });
  return c.json(result, result.ok ? 200 : 400);
});

app.get('/api/subagents', (c) => {
  const botId = c.req.query('botId');
  return c.json(platform.db.listSubagents({ botId: botId || undefined, limit: 200 }));
});

app.get('/api/subagents/:id', (c) => {
  const run = platform.db.getSubagent(c.req.param('id'));
  if (!run) return c.json({ error: '分身不存在' }, 404);
  return c.json(run);
});

app.post('/api/subagents/:id/cancel', async (c) => {
  const body = (await parseJsonBody(c, {})) as { reason?: string };
  const run = platform.db.getSubagent(c.req.param('id'));
  if (!run) return c.json({ error: '分身不存在' }, 404);
  const result = await platform.cancelSubagent({ runId: run.id, reason: body.reason ?? '用户取消' });
  return c.json(result, result.ok ? 200 : 400);
});

app.post('/api/tasks/:id/cancel', async (c) => {
  const body = (await parseJsonBody(c, {})) as { reason?: string };
  const task = platform.db.getTask(c.req.param('id'));
  if (!task) return c.json({ error: '任务不存在' }, 404);
  const result = await platform.cancelTask({ taskId: task.id, reason: body.reason ?? '用户取消', fromBotId: task.fromBotId });
  return c.json(result);
});

// --------------------------------------------------------- scheduled tasks
app.get('/api/schedules', (c) => {
  const botId = c.req.query('botId');
  return c.json(platform.listScheduledTasks(botId || undefined));
});

app.get('/api/schedules/:id', (c) => {
  const schedule = platform.getScheduledTask(c.req.param('id'));
  if (!schedule) return c.json({ error: '定时任务不存在' }, 404);
  return c.json(schedule);
});

app.post('/api/schedules', async (c) => {
  const body = (await parseJsonBody(c, {})) as Partial<CreateScheduledTaskInput>;
  if (!body.botId?.trim()) return c.json({ error: 'botId 必填' }, 400);
  const result = platform.createScheduledTask({
    botId: body.botId.trim(),
    title: body.title ?? '',
    prompt: body.prompt ?? '',
    kind: body.kind,
    cronExpr: body.cronExpr,
    every: body.every,
    everyMs: body.everyMs,
    at: body.at,
    atMs: body.atMs,
    timezone: body.timezone,
    enabled: body.enabled,
    deleteAfterRun: body.deleteAfterRun,
    createdBy: 'user',
  });
  if (result.ok === false) return c.json({ error: result.message }, 400);
  return c.json(result.schedule);
});

app.patch('/api/schedules/:id', async (c) => {
  const id = c.req.param('id');
  if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
  const body = (await parseJsonBody(c, {})) as UpdateScheduledTaskPatch;
  const result = platform.updateScheduledTask(id, body);
  if (result.ok === false) return c.json({ error: result.message }, 400);
  return c.json(result.schedule);
});

app.post('/api/schedules/:id/run', async (c) => {
  const id = c.req.param('id');
  if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
  const result = await platform.triggerScheduledTaskNow(id);
  if (result.ok === false) return c.json({ error: result.message }, 400);
  return c.json(result);
});

app.post('/api/schedules/:id/cancel', async (c) => {
  const id = c.req.param('id');
  if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
  const result = await platform.cancelScheduledTaskRun(id);
  if (result.ok === false) return c.json({ error: result.message }, 400);
  return c.json(result);
});

app.delete('/api/schedules/:id', async (c) => {
  const id = c.req.param('id');
  if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
  const result = await platform.deleteScheduledTask(id);
  if (result.ok === false) return c.json({ error: result.message }, 400);
  return c.json({ ok: true });
});

app.get('/api/schedules/:id/runs', (c) => {
  const id = c.req.param('id');
  if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 30), 1), 100);
  return c.json(platform.listScheduledTaskRuns(id, limit));
});

app.get('/api/schedules/:id/runs/:runId/entries', async (c) => {
  const schedule = platform.getScheduledTask(c.req.param('id'));
  if (!schedule) return c.json({ error: '定时任务不存在' }, 404);
  const run = platform.getScheduledTaskRun(c.req.param('runId'));
  if (!run || run.scheduleId !== schedule.id) return c.json({ error: '运行记录不存在' }, 404);
  if (!run.workerConversationId) return c.json({ entries: [] });
  const entries = await platform.transcript(run.workerConversationId, 300);
  return c.json({ entries });
});

// ---------------------------------------------------------------- approvals
app.get('/api/approvals', (c) => c.json(platform.listApprovals(c.req.query('status'))));

app.post('/api/approvals/:id', async (c) => {
  const body = (await parseJsonBody(c)) as { decision?: 'allow' | 'deny' | 'always' };
  const approval = platform.decideApproval(c.req.param('id'), body.decision ?? 'deny');
  if (!approval) return c.json({ error: '审批不存在' }, 404);
  return c.json(approval);
});

app.get('/api/audit', (c) => c.json(platform.db.listAudit(Number(c.req.query('limit') ?? 200))));

// ------------------------------------------------------------------- memory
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

// ------------------------------------------------------------------ plugins
app.get('/api/plugins', (c) => c.json(loadPluginsFile()));
app.put('/api/plugins', async (c) => {
  const body = (await parseJsonBody(c)) as Record<string, unknown>;
  platform.savePlugins(body as never);
  return c.json(loadPluginsFile());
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

// --------------------------------------------------------------------- SSE
app.get('/api/events', async (c) => {
  const conversationId = c.req.query('conversationId');
  const botId = c.req.query('botId');

  return streamSSE(c, async (stream) => {
    const send = async (type: string, data: unknown) => {
      try {
        await stream.writeSSE({ event: type, data: JSON.stringify(data) });
      } catch {
        /* client gone */
      }
    };

    if (conversationId) {
      const [transcript, live] = await Promise.all([
        platform.transcriptWindow(conversationId),
        platform.liveState(conversationId),
      ]);
      await send('snapshot', { conversationId, entries: transcript.entries, truncated: transcript.truncated, live });
    }

    const unsubscribeThread = conversationId
      ? platform.subscribe(conversationId, {
          onEntries: (entries: ThreadEntry[]) => void send('entries', { conversationId, entries }),
          onLive: (live) => void send('live', live),
        })
      : undefined;

    const unsubscribeEvents = platform.events.subscribe((event) => {
      // Global events go to every subscriber: one connection per tab carries this conversation *and* the
      // rest-of-app facts, so a page never needs a second EventSource (D45).
      if (botId && 'botId' in event.data && event.data.botId !== botId) return;
      void send(event.type, event.data);
    });

    await send('connected', { at: Date.now(), conversationId: conversationId ?? null });

    stream.onAbort(() => {
      unsubscribeThread?.();
      unsubscribeEvents();
    });

    while (true) {
      await stream.sleep(20_000);
      try {
        await stream.writeSSE({ event: 'ping', data: '1' });
      } catch {
        break;
      }
    }
  });
});

app.route('/', createHealthRouter());

app.use('/*', async (c, next) => {
  await next();
  const path = c.req.path;
  if (path.startsWith('/api/') || path === '/api' || path === '/health' || path === '/healthz') return;

  if (c.res && c.res.status < 400) {
    if (path.startsWith('/assets/')) {
      c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      c.res.headers.set('Cache-Control', 'no-cache');
    }
  }
});
app.use('/*', serveStatic({ root: './public' }));

async function readMessagePayload(c: Context): Promise<{
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
  threadId?: string;
  files: IncomingFile[];
}> {
  const type = c.req.header('content-type') ?? '';
  if (type.includes('multipart/form-data')) {
    const body = await c.req.parseBody({ all: true });
    const text = typeof body.text === 'string' ? body.text : '';
    const mode = body.mode === 'steer' || body.mode === 'followUp' || body.mode === 'interrupt' ? body.mode : undefined;
    const threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : undefined;
    const raw = body.file;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const files: IncomingFile[] = [];
    for (const item of list) {
      if (!(item instanceof File)) continue;
      files.push({
        name: item.name || 'file',
        mime: item.type || '',
        bytes: Buffer.from(await item.arrayBuffer()),
      });
    }
    return { text, mode, threadId, files };
  }
  const body = (await parseJsonBody(c)) as { text?: string; mode?: 'steer' | 'followUp' | 'interrupt'; threadId?: string };
  const mode = body.mode === 'steer' || body.mode === 'followUp' || body.mode === 'interrupt' ? body.mode : undefined;
  return { text: body.text ?? '', mode, threadId: body.threadId, files: [] };
}

const port = DEFAULTS.port;
// In-process tests import this module and drive `app.request()` directly; listening would try to bind the
// live instance's port. Production never sets this.
if (!process.env.PI_BOT_NO_SERVE) {
  serve({ fetch: app.fetch, port }, () => {
    log.info(`listening on http://localhost:${port} (data: ${PATHS.data})`);
  });
}

export { app, platform };

const shutdown = async (signal: string) => {
  log.info(`received ${signal}, shutting down`);
  await platform.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
