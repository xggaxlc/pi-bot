// 任务路由（D129 Step 3）：原 src/server.ts 的 `// ---- tasks` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import type { Conversation } from '@earendil-works/pi-durable';
import { WORK_HISTORY_PAGE_SIZE } from '../contracts/work.js';
import type { BotDb, TaskQuery, WorkPageCursor } from '../db.js';
import type { BoardTask, TaskStatus } from '../domain/types.js';
import { decodeWorkCursor } from '../runtime/work-items-read.js';
import { createLogger } from '../log.js';
import { projectClientBoardTask, projectClientSubagentRun } from '../runtime/client-work.js';
import type { CollabService } from '../runtime/collab-service.js';
import type { WorkService } from '../runtime/work.js';
import { parseJsonBody } from './http.js';

export interface TasksRouteDeps {
  readonly db: Pick<BotDb, 'getSubagent' | 'getTask' | 'listSubagents' | 'listSubagentsPaged' | 'listTasksPaged'>;
  assignTask: WorkService['assignTask'];
  cancelTask: WorkService['cancelTask'];
  continueTask: WorkService['continueTask'];
  messageTask: WorkService['messageTask'];
  cancelSubagent: CollabService['cancelSubagent'];
  messageSubagent: CollabService['messageSubagent'];
  ensureDmThread(botId: string): Promise<Conversation>;
  tasks(filter?: TaskQuery): Promise<BoardTask[]>;
}

const log = createLogger('tasks');

const TASKS_LIST_MAX = 500;
const SUBAGENTS_LIST_MAX = 200;
const PAGED_WORK_LIST_MAX = 200;

const VALID_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
];
const VALID_TASK_STATUS_SET = new Set<string>(VALID_TASK_STATUSES);

function parseLimitParam(raw: string | undefined, max: number): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return { ok: false };
  return { ok: true, value: Math.min(parsed, max) };
}

function parseBooleanFlag(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true';
}

function parseCursorParam(raw: string | undefined): { ok: true; value?: WorkPageCursor } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true };
  const decoded = decodeWorkCursor(raw);
  return decoded ? { ok: true, value: decoded } : { ok: false };
}

const createTaskSchema = obj({
  fromBotId: opt(str()),
  toBotId: opt(str()),
  title: opt(str()),
  spec: opt(str()),
  priority: opt(oneOf(['low', 'normal', 'high'] as const)),
});

const messageTaskSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp', 'interrupt'] as const)),
  fromBotId: opt(str()),
});

const messageSubagentSchema = obj({
  text: opt(str()),
  mode: opt(oneOf(['steer', 'followUp'] as const)),
});

const cancelWorkSchema = obj({
  reason: opt(str()),
});

export function registerTasks(app: Hono, platform: TasksRouteDeps): void {
  app.get('/api/tasks', async (c) => {
    const status = c.req.query('status');
    const botId = c.req.query('botId');
    const crossBot = parseBooleanFlag(c.req.query('crossBot'));
    const paged = parseBooleanFlag(c.req.query('paged'));
    const maxLimit = paged ? PAGED_WORK_LIST_MAX : TASKS_LIST_MAX;
    const limit = parseLimitParam(c.req.query('limit'), maxLimit);
    if (!limit.ok) {
      return c.json({ error: `limit 必须是正整数（上限 ${maxLimit}）`, code: 'invalid_limit' }, 400);
    }
    if (status !== undefined && status !== '' && !VALID_TASK_STATUS_SET.has(status)) {
      return c.json(
        {
          error: `非法的 status 参数「${status}」，允许值为：${VALID_TASK_STATUSES.join(', ')}`,
          code: 'invalid_status',
          allowed: VALID_TASK_STATUSES,
        },
        400,
      );
    }
    const cursor = parseCursorParam(c.req.query('cursor'));
    if (!cursor.ok) {
      return c.json({ error: '非法的 cursor 参数', code: 'invalid_cursor' }, 400);
    }
    try {
      if (paged) {
        const page = platform.db.listTasksPaged({
          status: status ? (status as TaskStatus) : undefined,
          botId: botId || undefined,
          crossBot,
          cursor: cursor.value,
          limit: limit.value ?? WORK_HISTORY_PAGE_SIZE,
        });
        return c.json({
          active: page.active.map(projectClientBoardTask),
          items: page.items.map(projectClientBoardTask),
          nextCursor: page.nextCursor,
          counts: page.counts,
        });
      }
      const tasks = await platform.tasks({
        status: status ? (status as TaskStatus) : undefined,
        botId: botId || undefined,
        ...(crossBot ? { crossBot: true } : {}),
        limit: limit.value,
      });
      return c.json(tasks.map(projectClientBoardTask));
    } catch (err) {
      log.error('GET /api/tasks failed', err);
      return c.json({ error: '看板暂时不可用', code: 'board_unavailable' }, 500);
    }
  });

  app.get('/api/tasks/:id', (c) => {
    const task = platform.db.getTask(c.req.param('id'));
    if (!task) return c.json({ error: '任务不存在' }, 404);
    return c.json(task);
  });

  /** Manual dispatch from the UI: the user acts as the delegator. */
  app.post('/api/tasks', async (c) => {
    const body = await parseJsonBody(c, createTaskSchema);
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
    const body = await parseJsonBody(c, messageTaskSchema);
    const task = platform.db.getTask(c.req.param('id'));
    if (!task) return c.json({ error: '任务不存在' }, 404);
    if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
    const result = await platform.messageTask({
      taskId: task.id,
      text: body.text,
      mode: body.mode ?? 'steer',
      fromBotId: body.fromBotId ?? task.fromBotId,
      source: 'user',
    });
    return c.json(result, result.ok ? 200 : 400);
  });

  app.get('/api/subagents', (c) => {
    const botId = c.req.query('botId');
    const rawStatus = c.req.query('status');
    const paged = parseBooleanFlag(c.req.query('paged'));
    const maxLimit = paged ? PAGED_WORK_LIST_MAX : SUBAGENTS_LIST_MAX;
    const limit = parseLimitParam(c.req.query('limit'), maxLimit);
    if (!limit.ok) {
      return c.json({ error: `limit 必须是正整数（上限 ${maxLimit}）`, code: 'invalid_limit' }, 400);
    }
    let status: TaskStatus | TaskStatus[] | undefined;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus === 'active') {
        status = ['queued', 'running'];
      } else if (VALID_TASK_STATUS_SET.has(rawStatus)) {
        status = rawStatus as TaskStatus;
      } else {
        const allowed = [...VALID_TASK_STATUSES, 'active'];
        return c.json(
          {
            error: `非法的 status 参数「${rawStatus}」，允许值为：${allowed.join(', ')}`,
            code: 'invalid_status',
            allowed,
          },
          400,
        );
      }
    }
    const cursor = parseCursorParam(c.req.query('cursor'));
    if (!cursor.ok) {
      return c.json({ error: '非法的 cursor 参数', code: 'invalid_cursor' }, 400);
    }
    try {
      if (paged) {
        const page = platform.db.listSubagentsPaged({
          botId: botId || undefined,
          status,
          cursor: cursor.value,
          limit: limit.value ?? WORK_HISTORY_PAGE_SIZE,
        });
        return c.json({
          active: page.active.map(projectClientSubagentRun),
          items: page.items.map(projectClientSubagentRun),
          nextCursor: page.nextCursor,
          counts: page.counts,
        });
      }
      const runs = platform.db.listSubagents({
        botId: botId || undefined,
        status,
        limit: limit.value ?? SUBAGENTS_LIST_MAX,
      });
      return c.json(runs.map(projectClientSubagentRun));
    } catch (err) {
      log.error('GET /api/subagents failed', err);
      return c.json({ error: '分身列表暂时不可用', code: 'subagents_unavailable' }, 500);
    }
  });

  app.get('/api/subagents/:id', (c) => {
    const run = platform.db.getSubagent(c.req.param('id'));
    if (!run) return c.json({ error: '分身不存在' }, 404);
    return c.json(run);
  });

  app.post('/api/subagents/:id/message', async (c) => {
    const body = await parseJsonBody(c, messageSubagentSchema);
    const run = platform.db.getSubagent(c.req.param('id'));
    if (!run) return c.json({ error: '分身不存在' }, 404);
    if (!body.text?.trim()) return c.json({ error: 'text 不能为空' }, 400);
    const result = await platform.messageSubagent({
      runId: run.id,
      text: body.text,
      mode: body.mode ?? 'steer',
    });
    // `error` mirrors `message` so `api()` surfaces the backend reason on 400.
    return c.json(result.ok ? result : { ...result, error: result.message }, result.ok ? 200 : 400);
  });

  app.post('/api/subagents/:id/cancel', async (c) => {
    const body = await parseJsonBody(c, cancelWorkSchema, { fallback: {} });
    const run = platform.db.getSubagent(c.req.param('id'));
    if (!run) return c.json({ error: '分身不存在' }, 404);
    const result = await platform.cancelSubagent({ runId: run.id, reason: body.reason ?? '用户取消' });
    return c.json(result, result.ok ? 200 : 400);
  });

  /**
   * 「继续」/「重试」：把停住的工单（轮次上限 / 供应商报错）从原任务会话接着跑（D146 / D263）。
   *
   * 两种 `failure_reason` 共用这一条路由：`turn_limit` 的按钮叫「继续交代」，`provider_error` 的叫「重试」
   * （前端按同一份 allowlist 分流）。body 可空，这个动作不收集新指令（「继续交代」是分身输入框的词）。幂等靠
   * `continueTask` 里那条同步 `UPDATE`，不靠前端：连点两次只有一次真的开轮，第二次回 `already: true`。
   */
  app.post('/api/tasks/:id/continue', async (c) => {
    const task = platform.db.getTask(c.req.param('id'));
    if (!task) return c.json({ error: '任务不存在' }, 404);
    const result = await platform.continueTask({ taskId: task.id, fromBotId: task.fromBotId });
    // `error` mirrors `message` so the shared `api()` client can surface the reason on a 400 instead of `HTTP 400`.
    return c.json(result.ok ? result : { ...result, error: result.message }, result.ok ? 200 : 400);
  });

  app.post('/api/tasks/:id/cancel', async (c) => {
    const body = await parseJsonBody(c, cancelWorkSchema, { fallback: {} });
    const task = platform.db.getTask(c.req.param('id'));
    if (!task) return c.json({ error: '任务不存在' }, 404);
    const result = await platform.cancelTask({ taskId: task.id, reason: body.reason ?? '用户取消', fromBotId: task.fromBotId });
    return c.json(result);
  });
}
