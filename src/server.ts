import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { ProjectStorage } from './storage.js';
import { ModelManager } from './model-runtime.js';
import { AgentTeamCoordinator } from './agent-team.js';
import { AgentRole, ServerEvent } from './types.js';
import { createHealthRouter } from './health.js';

const app = new Hono();
const storage = new ProjectStorage();
const modelManager = new ModelManager();
const coordinator = new AgentTeamCoordinator(storage, modelManager);

// Initialize model runtime
await modelManager.init();

// --- API Endpoints ---

// List all available models
app.get('/api/models', (c) => {
  return c.json(modelManager.getAvailableModels());
});

// List all projects
app.get('/api/projects', (c) => {
  return c.json(storage.listProjects());
});

// Add new project
app.post('/api/projects', async (c) => {
  const body = await c.req.json();
  if (!body.name || !body.path) {
    return c.json({ error: 'Missing name or path' }, 400);
  }
  const proj = storage.addProject(body.name, body.path, body.description || '');
  coordinator.broadcast({
    type: 'project_update',
    projectId: proj.id,
    data: proj,
  });
  return c.json(proj);
});

// Get project details
app.get('/api/projects/:id', (c) => {
  const id = c.req.param('id');
  const proj = storage.getProject(id);
  if (!proj) return c.json({ error: 'Project not found' }, 404);
  return c.json(proj);
});

// Update project bot roles (shape, color, modelId)
app.post('/api/projects/:id/roles', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const updated = storage.updateProjectRoles(id, body.roles);
  if (!updated) return c.json({ error: 'Project not found' }, 404);
  coordinator.resetProjectSessions(id);
  coordinator.broadcast({
    type: 'project_update',
    projectId: id,
    data: updated,
  });
  return c.json(updated);
});

// --- Bot Profiles Management ---
app.get('/api/bots', (c) => {
  return c.json(storage.listBots());
});

app.get('/api/bots/:id', (c) => {
  const id = c.req.param('id');
  const bot = storage.getBot(id);
  if (!bot) return c.json({ error: 'Bot not found' }, 404);
  return c.json(bot);
});

app.post('/api/bots', async (c) => {
  const body = await c.req.json();
  if (!body.name || !body.name.trim()) {
    return c.json({ error: 'Bot name is required' }, 400);
  }
  const id = body.id || 'bot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const bot = storage.saveBot({
    id,
    name: body.name.trim(),
    title: body.title || '智能体',
    avatar: body.avatar || { shape: 'squircle', color: '#10b981' },
    systemPrompt: body.systemPrompt || '',
    modelId: body.modelId || '',
    thinkingLevel: body.thinkingLevel || 'off',
    tools: body.tools || ['read_file', 'list_dir', 'web_search', 'run_command'],
    isBuiltin: Boolean(body.isBuiltin),
  });
  return c.json(bot);
});

app.delete('/api/bots/:id', (c) => {
  const id = c.req.param('id');
  const success = storage.deleteBot(id);
  if (!success) {
    return c.json({ error: 'Cannot delete built-in or non-existent bot' }, 400);
  }
  return c.json({ success: true, id });
});

// Update project bots membership
app.post('/api/projects/:id/bots', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const updated = storage.updateProjectBots(id, body.botIds || []);
  if (!updated) return c.json({ error: 'Project not found' }, 404);
  return c.json(updated);
});

// Get project messages
app.get('/api/projects/:id/messages', (c) => {
  const id = c.req.param('id');
  return c.json(storage.getMessages(id));
});

// Get project tasks
app.get('/api/projects/:id/tasks', (c) => {
  const id = c.req.param('id');
  return c.json(storage.getTasks(id));
});

// Send message to a specific agent role or custom bot
app.post('/api/projects/:id/messages', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json();
  const role: string = body.role || 'pm';
  const content: string = body.content || '';
  const overrideModelId: string | undefined = body.modelId;
  const overrideThinkingLevel = body.thinkingLevel;

  if (!content.trim()) {
    return c.json({ error: 'Message content cannot be empty' }, 400);
  }

  const result = await coordinator.handleUserMessage(
    projectId,
    role,
    content,
    overrideModelId,
    overrideThinkingLevel
  );
  return c.json(result);
});

// Create manual delegated task
app.post('/api/projects/:id/tasks', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json();
  const targetRole = body.targetRole || 'dev';
  const title = body.title || 'Untitled Task';
  const instructions = body.instructions || '';

  const res = await coordinator.startDelegatedTask(projectId, 'user', targetRole, title, instructions);
  return c.json(res);
});

// Server-Sent Events (SSE) Stream
app.get('/api/events', async (c) => {
  const projectId = c.req.query('projectId');
  return streamSSE(c, async (stream) => {
    const onEvent = async (event: ServerEvent) => {
      if (!projectId || event.projectId === projectId) {
        await stream.writeSSE({
          data: JSON.stringify(event),
          event: event.type,
        });
      }
    };

    coordinator.on('event', onEvent);

    stream.onAbort(() => {
      coordinator.off('event', onEvent);
    });

    // Send initial connection event
    await stream.writeSSE({
      data: JSON.stringify({ type: 'connected', timestamp: Date.now() }),
      event: 'connected',
    });

    // Ping interval to keep connection alive
    while (true) {
      await stream.sleep(20000);
      try {
        await stream.writeSSE({ data: 'ping', event: 'ping' });
      } catch {
        break;
      }
    }
  });
});

// Health check endpoints (GET /health, GET /healthz)
app.route('/', createHealthRouter());

// Serve frontend static files
app.use('/*', serveStatic({ root: './public' }));

const PORT = 3210;
console.log(`\n🚀 Pi-Bot Server is launching on http://localhost:${PORT}`);
serve({
  fetch: app.fetch,
  port: PORT,
});
