import fs from 'node:fs';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { DEFAULTS, PATHS } from './config.js';
import { AttachmentError, resolveUpload, uploadContentType } from './attachments.js';
import type { IncomingFile } from './attachments.js';
import { createHealthRouter } from './health.js';
import { Platform } from './runtime/platform.js';
import type { ThreadEntry } from './runtime/platform.js';
import { effectiveCompaction, loadCompactionSettings, parseCompactionOverride, saveCompactionSettings } from './domain/compaction.js';
import type { CompactionPolicy } from './domain/compaction.js';
import { loadPluginsFile, savePluginsFile } from './domain/plugins.js';
import {
  readModelCompaction,
  resolveSettings,
  SETTINGS,
  writeBotOverrides,
  writeGlobalSettings,
  writeModelCompaction,
} from './domain/settings.js';
import { effectiveRules, loadSecurityPolicy, saveSecurityPolicy, SECURITY_PRESETS } from './domain/security.js';
import { BUILTIN_TEAMS } from './domain/templates.js';
import { createLogger } from './log.js';
import type { BotConfig, TeamConfig } from './domain/types.js';

const log = createLogger('server');
const app = new Hono();
const platform = new Platform();
await platform.start();

// ---------------------------------------------------------------- bootstrap
app.get('/api/bootstrap', async (c) => {
  const bots = platform.store.listBots();
  const teams = platform.store.listTeams();
  return c.json({
    bots,
    teams,
    groups: platform.store.listGroups(),
    workspaces: platform.store.listWorkspaces(),
    templates: platform.store.listTemplates().map((template) => ({
      id: template.id,
      name: template.name,
      title: template.title,
      description: template.description,
      avatar: template.avatar,
      builtin: (template as { builtin?: boolean }).builtin ?? true,
    })),
    teamTemplates: BUILTIN_TEAMS,
    models: platform.models.list(),
    defaultModel: platform.models.defaultModelRef(),
    plugins: loadPluginsFile(),
    security: loadSecurityPolicy(),
    securityPresets: SECURITY_PRESETS,
    settings: { compaction: loadCompactionSettings() },
    statuses: platform.botStatuses(),
    limits: DEFAULTS,
  });
});

app.get('/api/models', (c) => c.json(platform.models.list()));

/**
 * Settings screen payload: the registry that describes every key, the resolved values and which layer won
 * each one. The screen renders itself from `schema`, so adding a setting needs no front-end change.
 */
function settingsPayload(botId?: string) {
  const resolved = resolveSettings(botId);
  return {
    schema: SETTINGS,
    values: resolved.values,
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
  return { schema: SETTINGS, values: resolved.values, overrides: resolved.overrides, sources: resolved.sources };
}

app.get('/api/settings', (c) => c.json(globalSettingsPayload()));

app.put('/api/settings', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    values?: Record<string, unknown>;
    compaction?: Partial<CompactionPolicy>;
  };
  try {
    // Old front end: it only ever sends `compaction`, so the original path stays byte-for-byte. The two
    // formats are told apart by which field is present; `values` wins if a caller sends both.
    if (body.compaction !== undefined && body.values === undefined) {
      const current = loadCompactionSettings();
      const override = parseCompactionOverride(body.compaction);
      const saved = saveCompactionSettings(effectiveCompaction(current, override));
      return c.json({ ...settingsPayload(), compaction: saved });
    }
    if (body.values !== undefined) {
      if (typeof body.values !== 'object' || body.values === null || Array.isArray(body.values)) {
        return c.json({ error: 'values 必须是对象' }, 400);
      }
      writeGlobalSettings(body.values);
    }
    return c.json(globalSettingsPayload());
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.put('/api/settings/model-compaction', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { modelCompaction?: Record<string, number | null> };
  try {
    const patch = body.modelCompaction;
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      return c.json({ error: 'modelCompaction 必须是对象（值为 null 表示删除该模型）' }, 400);
    }
    return c.json({ modelCompaction: writeModelCompaction(patch) });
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
  const body = (await c.req.json().catch(() => ({}))) as { overrides?: Record<string, unknown> };
  try {
    if (typeof body.overrides !== 'object' || body.overrides === null || Array.isArray(body.overrides)) {
      return c.json({ error: 'overrides 必须是对象（空对象表示清空全部覆盖）' }, 400);
    }
    // A `null` value clears that one key; `{}` clears them all. Both are `writeBotOverrides`' own rules.
    writeBotOverrides(botId, body.overrides);
    return c.json(botSettingsPayload(botId));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

function botPayload(bot: BotConfig) {
  const team = bot.team ? platform.store.getTeam(bot.team) : undefined;
  const memory = platform.memory.read('bot', bot, team ?? undefined);
  return {
    ...bot,
    soul: platform.store.readSoul(bot.id),
    cwd: platform.store.resolveCwd(bot),
    memory: { text: memory.text, used: memory.used, limit: memory.limit },
    effectiveCompaction: effectiveCompaction(loadCompactionSettings(), bot.compaction),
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
  const body = (await c.req.json()) as {
    name?: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'] | string;
    thinkingLevel?: BotConfig['thinkingLevel'];
    team?: string | null;
    group?: string | null;
    workspace?: string | null;
    template?: string;
  };
  if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
  if (body.group && !platform.store.getGroup(body.group)) return c.json({ error: '组不存在' }, 400);
  try {
    const resolvedModel = body.model
      ? (typeof body.model === 'string' ? platform.models.resolve(body.model) : body.model)
      : platform.models.defaultModelRef();
    const bot = body.template
      ? platform.store.createBotFromTemplate(body.template, {
          name: body.name,
          team: body.team ?? null,
          group: body.group ?? null,
          workspace: body.workspace ?? null,
        })
      : platform.store.createBot({
          name: body.name,
          title: body.title,
          avatar: body.avatar,
          soul: body.soul,
          model: resolvedModel,
          thinkingLevel: body.thinkingLevel,
          team: body.team ?? null,
          group: body.group ?? null,
          workspace: body.workspace ?? null,
        });
    return c.json(bot);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/bots/:id', async (c) => {
  const id = c.req.param('id');
  const existing = platform.store.getBot(id);
  if (!existing) return c.json({ error: 'Bot 不存在' }, 404);
  const body = (await c.req.json()) as Partial<BotConfig> & {
    soul?: string;
    memory?: string;
    model?: BotConfig['model'] | string | null;
    compaction?: BotConfig['compaction'] | null;
  };
  const { soul, memory, model, compaction, ...patch } = body;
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
  let nextCompaction = existing.compaction;
  if ('compaction' in body) {
    try {
      nextCompaction = compaction === null ? undefined : parseCompactionOverride(compaction);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  const team = existing.team ? platform.store.getTeam(existing.team) : undefined;
  if (typeof memory === 'string') {
    const written = platform.memory.replaceAll('bot', memory, { ...existing, ...patch, id }, team ?? undefined, {
      botId: id,
      source: 'ui',
    });
    if (!written.ok) return c.json({ error: written.message }, 400);
  }
  const next = platform.store.saveBot({
    ...existing,
    ...patch,
    id,
    model: resolvedModel,
    compaction: nextCompaction,
  });
  if (typeof soul === 'string') platform.store.writeSoul(id, soul);

  // A folder move does not change the prompt. Model, thinking, persona, name, and memory do.
  const onlyGroup = Object.keys(body).every((key) => key === 'group');
  if (!onlyGroup) {
    const threads = await platform.listThreads(id);
    for (const thread of threads) {
      await platform.refreshMemory(thread.conversationId);
    }
  }

  const saved = platform.store.getBot(id) ?? next;
  return c.json(botPayload(saved));
});

app.delete('/api/bots/:id', (c) => {
  const id = c.req.param('id');
  if (!platform.store.getBot(id)) return c.json({ error: 'Bot 不存在' }, 404);
  platform.store.deleteBot(id);
  return c.json({ ok: true });
});

app.post('/api/bots/:id/clone', async (c) => {
  const body = (await c.req.json()) as { name?: string; team?: string | null; copyMemory?: boolean; copySkills?: boolean };
  if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
  try {
    return c.json(
      platform.store.cloneBot(c.req.param('id'), {
        name: body.name,
        team: body.team ?? null,
        copyMemory: Boolean(body.copyMemory),
        copySkills: Boolean(body.copySkills),
      }),
    );
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.post('/api/bots/:id/template', (c) => {
  const templateId = platform.store.saveAsTemplate(c.req.param('id'));
  return c.json({ ok: true, templateId });
});

// -------------------------------------------------------------------- teams
app.get('/api/teams', (c) => c.json(platform.store.listTeams()));
app.get('/api/teams/:id', (c) => {
  const team = platform.store.getTeam(c.req.param('id'));
  if (!team) return c.json({ error: 'Team 不存在' }, 404);
  return c.json({ ...team, brief: platform.store.readTeamBrief(team.id) });
});

app.post('/api/teams', async (c) => {
  const body = (await c.req.json()) as { template?: string; name?: string; workspace?: string | null; model?: BotConfig['model'] };
  try {
    if (body.template) {
      return c.json(
        platform.store.createTeamFromTemplate(body.template, {
          name: body.name,
          workspace: body.workspace ?? null,
          model: body.model ?? platform.models.defaultModelRef(),
        }),
      );
    }
    if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
    const team: TeamConfig = {
      id: body.name.trim().toLowerCase().replace(/\s+/g, '-'),
      name: body.name,
      lead: '',
      members: [],
      workspace: body.workspace ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    return c.json(platform.store.saveTeam(team));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/teams/:id', async (c) => {
  const team = platform.store.getTeam(c.req.param('id'));
  if (!team) return c.json({ error: 'Team 不存在' }, 404);
  const body = (await c.req.json()) as Partial<TeamConfig> & { brief?: string };
  const { brief, ...patch } = body;
  const next = platform.store.saveTeam({ ...team, ...patch, id: team.id });
  if (typeof brief === 'string') platform.store.writeTeamBrief(team.id, brief);
  return c.json(next);
});

app.delete('/api/teams/:id', (c) => {
  platform.store.deleteTeam(c.req.param('id'));
  return c.json({ ok: true });
});

// --------------------------------------------------------- list groups
app.get('/api/groups', (c) => c.json(platform.store.listGroups()));

app.post('/api/groups', async (c) => {
  const body = (await c.req.json()) as { name?: string };
  try {
    return c.json(platform.store.createGroup(body.name ?? ''));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/groups/:id', async (c) => {
  const body = (await c.req.json()) as { name?: string };
  try {
    return c.json(platform.store.renameGroup(c.req.param('id'), body.name ?? ''));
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
  const body = (await c.req.json()) as { name?: string; path?: string; description?: string };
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

app.get('/api/threads/:conversationId', async (c) => {
  const conversationId = c.req.param('conversationId');
  // `?taskId=` narrows the read to one board task's interval: tasks run inside the bot's own dm, so the
  // plain transcript is the whole chat and a task-detail view built on it shows unrelated history.
  const taskId = c.req.query('taskId');
  const [entries, live, threads] = await Promise.all([
    taskId ? platform.transcriptForTask(conversationId, taskId) : platform.transcript(conversationId),
    platform.liveState(conversationId),
    platform.listThreads(),
  ]);
  return c.json({ thread: threads.find((thread) => thread.conversationId === conversationId), entries, live });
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

app.patch('/api/threads/:conversationId/queue/:submissionId', async (c) => {
  const body = (await c.req.json()) as { text?: string };
  if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
  const success = await platform.editQueueItem(c.req.param('conversationId'), c.req.param('submissionId'), body.text);
  return c.json({ ok: success });
});

app.delete('/api/threads/:conversationId/queue/:submissionId', async (c) => {
  const conversationId = c.req.param('conversationId');
  const submissionId = c.req.param('submissionId');
  const success = await platform.cancelQueueItem(conversationId, submissionId);
  return c.json({ ok: success });
});

app.post('/api/threads/:conversationId/archive', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { archived?: boolean };
  await platform.archiveThread(c.req.param('conversationId'), body.archived !== false);
  return c.json({ ok: true });
});

/** Start a new context; the memory snapshot is refreshed in the same step (design §4.1). */
app.post('/api/threads/:conversationId/reset', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { handoff?: string };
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
app.get('/api/bots/:id/uploads/:name', (c) => {
  const botId = c.req.param('id');
  if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
  const name = c.req.param('name');
  const file = resolveUpload(botId, name);
  if (!file || !fs.existsSync(file)) return c.json({ error: '文件不存在' }, 404);
  const bytes = fs.readFileSync(file);
  return new Response(bytes, {
    headers: {
      'Content-Type': uploadContentType(name),
      'Content-Disposition': `inline; filename="${encodeURIComponent(name)}"`,
      'Cache-Control': 'private, max-age=3600',
    },
  });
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
  const body = (await c.req.json()) as { fromBotId?: string; toBotId?: string; title?: string; spec?: string; priority?: 'low' | 'normal' | 'high' };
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
  const body = (await c.req.json()) as { text?: string; mode?: 'steer' | 'followUp' | 'interrupt'; fromBotId?: string };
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

app.post('/api/tasks/:id/cancel', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const task = platform.db.getTask(c.req.param('id'));
  if (!task) return c.json({ error: '任务不存在' }, 404);
  const result = await platform.cancelTask({ taskId: task.id, reason: body.reason ?? '用户取消', fromBotId: task.fromBotId });
  return c.json(result);
});

// ---------------------------------------------------------------- approvals
app.get('/api/approvals', (c) => c.json(platform.listApprovals(c.req.query('status'))));

app.post('/api/approvals/:id', async (c) => {
  const body = (await c.req.json()) as { decision?: 'allow' | 'deny' | 'always' };
  const approval = platform.decideApproval(c.req.param('id'), body.decision ?? 'deny');
  if (!approval) return c.json({ error: '审批不存在' }, 404);
  return c.json(approval);
});

app.get('/api/audit', (c) => c.json(platform.db.listAudit(Number(c.req.query('limit') ?? 200))));

// ------------------------------------------------------------------- memory
app.get('/api/memory/:scope', async (c) => {
  const conversationId = c.req.query('conversationId');
  const scope = c.req.param('scope') as 'user' | 'bot' | 'team';
  if (scope === 'team') return c.json({ error: '没有团队记忆。' }, 400);
  if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
  if (!conversationId) return c.json({ error: 'conversationId 必填' }, 400);
  try {
    const view = await platform.memoryView({ conversationId, scope });
    return c.json({ ...view, history: platform.memory.history(scope, ...(await memoryScopeArgs(conversationId))) });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.put('/api/memory/:scope', async (c) => {
  const body = (await c.req.json()) as { conversationId?: string; text?: string };
  if (!body.conversationId) return c.json({ error: 'conversationId 必填' }, 400);
  const scope = c.req.param('scope') as 'user' | 'bot' | 'team';
  if (scope === 'team') return c.json({ error: '没有团队记忆。' }, 400);
  if (scope !== 'user' && scope !== 'bot') return c.json({ error: '未知作用域' }, 400);
  const { bot, team } = await platform.whoIs(body.conversationId);
  const result = platform.memory.replaceAll(scope, body.text ?? '', bot, team, {
    botId: bot.id,
    conversationId: body.conversationId,
    source: 'ui',
  });
  await platform.refreshMemory(body.conversationId);
  return c.json(result, result.ok ? 200 : 400);
});

app.post('/api/memory/undo', async (c) => {
  const body = (await c.req.json()) as { eventId?: number; conversationId?: string };
  if (!body.eventId) return c.json({ error: 'eventId 必填' }, 400);
  const result = platform.memory.undo(body.eventId, {
    botId: 'user',
    conversationId: body.conversationId,
    source: 'ui',
  });
  if (body.conversationId) await platform.refreshMemory(body.conversationId);
  return c.json(result, result.ok ? 200 : 400);
});

app.get('/api/memory-search', async (c) => {
  const conversationId = c.req.query('conversationId');
  const query = c.req.query('query');
  if (!conversationId || !query) return c.json({ error: 'conversationId 和 query 必填' }, 400);
  const text = await platform.searchMemory({ conversationId, query, scope: 'all' });
  return c.json({ text });
});

app.get('/api/proposals', async (c) => {
  const teamId = c.req.query('teamId');
  const team = teamId ? platform.store.getTeam(teamId) : undefined;
  if (!team) return c.json([]);
  return c.json(platform.memory.listProposals(team));
});

app.post('/api/proposals/decide', async (c) => {
  const body = (await c.req.json()) as { teamId?: string; proposalId?: string; decision?: 'accept' | 'reject'; botId?: string };
  const team = body.teamId ? platform.store.getTeam(body.teamId) : undefined;
  if (!team || !body.proposalId) return c.json({ error: 'teamId 和 proposalId 必填' }, 400);
  const lead = platform.store.getBot(body.botId ?? team.lead);
  if (!lead) return c.json({ error: '未找到审核 Bot' }, 400);
  const result = platform.memory.decideProposal(team, body.proposalId, body.decision ?? 'reject', lead, {
    botId: lead.id,
    source: 'ui',
  });
  return c.json(result, result.ok ? 200 : 400);
});

// ------------------------------------------------------------------ plugins
app.get('/api/plugins', (c) => c.json(loadPluginsFile()));
app.put('/api/plugins', async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  savePluginsFile(body as never);
  return c.json(loadPluginsFile());
});

app.get('/api/security', (c) => {
  const botId = c.req.query('botId');
  const policy = loadSecurityPolicy();
  const bot = botId ? platform.store.getBot(botId) : undefined;
  return c.json({ policy, effective: effectiveRules(policy, bot?.security), presets: SECURITY_PRESETS });
});

app.put('/api/security', async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  saveSecurityPolicy(body as never);
  return c.json(loadSecurityPolicy());
});

app.get('/api/user-profile', (c) => c.json({ text: platform.store.readUserProfile() }));
app.put('/api/user-profile', async (c) => {
  const body = (await c.req.json()) as { text?: string };
  platform.store.writeUserProfile(body.text ?? '');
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
      const [entries, live] = await Promise.all([platform.transcript(conversationId), platform.liveState(conversationId)]);
      await send('snapshot', { conversationId, entries, live });
    }

    const unsubscribeThread = conversationId
      ? platform.subscribe(conversationId, {
          onEntries: (entries: ThreadEntry[]) => void send('entries', { conversationId, entries }),
          onLive: (live) => void send('live', live),
        })
      : undefined;

    const unsubscribeEvents = platform.events.subscribe((event) => {
      if (event.type === 'entry') return;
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
  const body = (await c.req.json()) as { text?: string; mode?: 'steer' | 'followUp' | 'interrupt'; threadId?: string };
  const mode = body.mode === 'steer' || body.mode === 'followUp' || body.mode === 'interrupt' ? body.mode : undefined;
  return { text: body.text ?? '', mode, threadId: body.threadId, files: [] };
}

async function memoryScopeArgs(conversationId: string): Promise<[BotConfig, TeamConfig | undefined]> {
  const { bot, team } = await platform.whoIs(conversationId);
  return [bot, team];
}

const port = DEFAULTS.port;
serve({ fetch: app.fetch, port }, () => {
  log.info(`listening on http://localhost:${port} (data: ${PATHS.data})`);
});

const shutdown = async (signal: string) => {
  log.info(`received ${signal}, shutting down`);
  await platform.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
