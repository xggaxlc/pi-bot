import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { DEFAULTS, PATHS } from './config.js';
import { createHealthRouter } from './health.js';
import { Platform } from './runtime/platform.js';
import type { ThreadEntry } from './runtime/platform.js';
import { loadPluginsFile, savePluginsFile } from './domain/plugins.js';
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
    statuses: platform.botStatuses(),
    limits: DEFAULTS,
  });
});

app.get('/api/models', (c) => c.json(platform.models.list()));

// --------------------------------------------------------------------- bots
app.get('/api/bots', (c) => c.json(platform.store.listBots()));

app.get('/api/bots/:id', (c) => {
  const bot = platform.store.getBot(c.req.param('id'));
  if (!bot) return c.json({ error: 'Bot 不存在' }, 404);
  return c.json({ ...bot, soul: platform.store.readSoul(bot.id), cwd: platform.store.resolveCwd(bot) });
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
    workspace?: string | null;
    template?: string;
  };
  if (!body.name?.trim()) return c.json({ error: 'name 必填' }, 400);
  try {
    const resolvedModel = body.model
      ? (typeof body.model === 'string' ? platform.models.resolve(body.model) : body.model)
      : platform.models.defaultModelRef();
    const bot = body.template
      ? platform.store.createBotFromTemplate(body.template, { name: body.name, team: body.team ?? null, workspace: body.workspace ?? null })
      : platform.store.createBot({
          name: body.name,
          title: body.title,
          avatar: body.avatar,
          soul: body.soul,
          model: resolvedModel,
          thinkingLevel: body.thinkingLevel,
          team: body.team ?? null,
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
  const body = (await c.req.json()) as Partial<BotConfig> & { soul?: string; model?: BotConfig['model'] | string | null };
  const { soul, model, ...patch } = body;
  let resolvedModel = existing.model;
  if (model === null || model === '') {
    resolvedModel = undefined;
  } else if (model !== undefined) {
    resolvedModel = typeof model === 'string' ? platform.models.resolve(model) : model;
  }
  const next = platform.store.saveBot({ ...existing, ...patch, id, model: resolvedModel });
  if (typeof soul === 'string') platform.store.writeSoul(id, soul);

  // Refresh active threads for this bot so the newly selected model & thinking level take effect immediately!
  const threads = await platform.listThreads(id);
  for (const thread of threads) {
    await platform.refreshMemory(thread.conversationId);
  }

  return c.json({ ...next, soul: platform.store.readSoul(id), cwd: platform.store.resolveCwd(next) });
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
  const [entries, live, threads] = await Promise.all([
    platform.transcript(conversationId),
    platform.liveState(conversationId),
    platform.listThreads(),
  ]);
  return c.json({ thread: threads.find((thread) => thread.conversationId === conversationId), entries, live });
});

app.post('/api/threads/:conversationId/abort', async (c) => {
  await platform.abortThread(c.req.param('conversationId'));
  return c.json({ ok: true });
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

/** Submit user input. Returns immediately: the answer arrives through `/api/events`. */
app.post('/api/bots/:id/messages', async (c) => {
  const botId = c.req.param('id');
  const body = (await c.req.json()) as { text?: string; mode?: 'steer' | 'followUp'; threadId?: string };
  if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
  if (!platform.store.getBot(botId)) return c.json({ error: 'Bot 不存在' }, 404);
  try {
    const result = await platform.sendUserMessage({ botId, text: body.text, mode: body.mode, threadId: body.threadId });
    return c.json(result);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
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
