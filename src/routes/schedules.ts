// 定时任务路由（D129 Step 3）：原 src/server.ts 的 `// ---- scheduled tasks` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { bool, nullable, num, obj, oneOf, opt, str, union, unknown } from '@earendil-works/pi-schema';
import type { ScheduledTask, ScheduledTaskRun } from '../domain/types.js';
import type { CreateScheduledTaskInput, UpdateScheduledTaskPatch } from '../runtime/scheduler.js';
import type { ThreadEntry } from '../runtime/live-view.js';
import { projectClientThreadEntries } from '../runtime/client-entry.js';
import { parseJsonBody } from './http.js';

export interface SchedulesRouteDeps {
  listScheduledTasks(botId?: string): ScheduledTask[];
  getScheduledTask(id: string): ScheduledTask | undefined;
  createScheduledTask(input: CreateScheduledTaskInput): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  updateScheduledTask(id: string, patch: UpdateScheduledTaskPatch): Promise<{ ok: true; schedule: ScheduledTask } | { ok: false; message: string }>;
  triggerScheduledTaskNow(id: string): Promise<{ ok: true; [key: string]: unknown } | { ok: false; message: string }>;
  cancelScheduledTaskRun(id: string): Promise<{ ok: true; [key: string]: unknown } | { ok: false; message: string }>;
  deleteScheduledTask(id: string): Promise<{ ok: true } | { ok: false; message: string }>;
  listScheduledTaskRuns(id: string, limit?: number): ScheduledTaskRun[];
  getScheduledTaskRun(id: string): ScheduledTaskRun | undefined;
  followScheduledRun(scheduleId: string, runId: string): Promise<{ ok: true } | { ok: false; status: 404 | 409 | 500 | 502; message: string }>;
  transcript(conversationId: string, limit?: number): Promise<ThreadEntry[]>;
}

const createScheduleSchema = obj(
  {
    botId: opt(str()),
    title: opt(str()),
    prompt: opt(str()),
    kind: opt(oneOf(['cron', 'every', 'at', 'watch'] as const)),
    cronExpr: opt(str()),
    every: opt(union([str(), num()])),
    everyMs: opt(nullable(num())),
    at: opt(union([str(), num()])),
    atMs: opt(nullable(num())),
    timezone: opt(str()),
    enabled: opt(bool()),
    deleteAfterRun: opt(bool()),
    context: opt(oneOf(['fresh', 'continue'] as const)),
    deliver: opt(oneOf(['card', 'wake', 'if_needed'] as const)),
    model: opt(nullable(union([str(), obj({ provider: str(), modelId: str() })]))),
    modelName: opt(nullable(str())),
    thinkingLevel: opt(nullable(str())),
  },
  { open: true },
);

const updateScheduleSchema = obj(
  {
    title: opt(str()),
    prompt: opt(str()),
    kind: opt(oneOf(['cron', 'every', 'at', 'watch'] as const)),
    cronExpr: opt(str()),
    every: opt(union([str(), num()])),
    everyMs: opt(nullable(num())),
    at: opt(union([str(), num()])),
    atMs: opt(nullable(num())),
    timezone: opt(str()),
    enabled: opt(bool()),
    deleteAfterRun: opt(bool()),
    deliver: opt(oneOf(['card', 'wake', 'if_needed'] as const)),
    // S-e / D181：更新时允许传 context，由 service 静默忽略。
    context: opt(unknown()),
    model: opt(nullable(union([str(), obj({ provider: str(), modelId: str() })]))),
    modelName: opt(nullable(str())),
    thinkingLevel: opt(nullable(str())),
  },
  { open: true },
);

export function registerSchedules(app: Hono, platform: SchedulesRouteDeps): void {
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
    const body = (await parseJsonBody(c, createScheduleSchema, { fallback: {} })) as Partial<CreateScheduledTaskInput>;
    if (!body.botId?.trim()) return c.json({ error: 'botId 必填' }, 400);
    const result = await platform.createScheduledTask({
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
      // S-e / D181：只有创建能定上下文；`continue` 才复用上一轮的 routine 会话。
      context: body.context,
      deliver: body.deliver,
      model: body.model,
      modelName: body.modelName,
      thinkingLevel: body.thinkingLevel,
      createdBy: 'user',
    });
    if (result.ok === false) return c.json({ error: result.message }, 400);
    return c.json(result.schedule);
  });

  app.patch('/api/schedules/:id', async (c) => {
    const id = c.req.param('id');
    if (!platform.getScheduledTask(id)) return c.json({ error: '定时任务不存在' }, 404);
    const body = (await parseJsonBody(c, updateScheduleSchema, { fallback: {} })) as UpdateScheduledTaskPatch;
    const result = await platform.updateScheduledTask(id, body);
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

  /**
   * 「让它跟进」（S-a / D151）：卡片的跟进按钮打到这里。
   *
   * 409 = 这次没有直投到聊天（静默运行，或卡片根本没能写上）：没有任何东西可以让 Bot 跟进。
   * 502/500 = 叫醒提交本身失败，`woken_at` 不写，重试会撞上同一个 `requestId`，不会叫醒两次。
   */
  app.post('/api/schedules/:id/runs/:runId/follow', async (c) => {
    const result = await platform.followScheduledRun(c.req.param('id'), c.req.param('runId'));
    if (result.ok === false) return c.json({ error: result.message }, result.status);
    return c.json({ followed: true });
  });

  // 运行记录条目同样要走客户端投影：`toolArgs` 可能有上百 KB，整包下发会让这次轮询变成下载（#567 P2）。
  app.get('/api/schedules/:id/runs/:runId/entries', async (c) => {
    const schedule = platform.getScheduledTask(c.req.param('id'));
    if (!schedule) return c.json({ error: '定时任务不存在' }, 404);
    const run = platform.getScheduledTaskRun(c.req.param('runId'));
    if (!run || run.scheduleId !== schedule.id) return c.json({ error: '运行记录不存在' }, 404);
    if (!run.workerConversationId) return c.json({ entries: [] });
    const entries = await platform.transcript(run.workerConversationId, 300);
    return c.json({ entries: projectClientThreadEntries(entries) });
  });
}
