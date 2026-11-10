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
import { DEFAULTS, PATHS } from './config.js';
import { createHealthRouter, getHealthStatus } from './health.js';
import { findRepoRoot, runUpgrade } from './cli/update.js';
import { formatUptime } from './cli/status.js';
import { createUpdateStatusHandler, updateStatusCache } from './runtime/update-status.js';
import { Platform } from './runtime/platform.js';
import type { ThreadEntry } from './runtime/platform.js';
import { parseJsonBody } from './routes/http.js';
import { registerThreads } from './routes/threads.js';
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
import { taskAudience } from './domain/types.js';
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

// 实现已搬进 `src/routes/http.ts`（D129）；保留同名导出，`import { parseJsonBody } from './server.js'` 不变。
export { parseJsonBody } from './routes/http.js';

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
  // D119: a deleted executor can never call `finish_task`, so its unfinished tasks must be settled here — before the
  // bot is gone (the notice names it), and so the concurrency quota is clean if the same id is re-created.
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
registerThreads(app, platform);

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
    /**
     * Which conversation this follow-up is for (D125). `'worker'` is the task console's own view of the work, `'bot'`
     * is the executor's dm. Read through `taskAudience`: anything that is not exactly `'worker'` is `'bot'`, so an old
     * web bundle, a script or a malformed body keeps the previous behaviour instead of erroring.
     */
    audience?: string;
  };
  const task = platform.db.getTask(c.req.param('id'));
  if (!task) return c.json({ error: '任务不存在' }, 404);
  if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
  const result = await platform.messageTask({
    taskId: task.id,
    text: body.text,
    mode: body.mode ?? 'steer',
    fromBotId: body.fromBotId ?? task.fromBotId,
    audience: taskAudience(body.audience),
  });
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
