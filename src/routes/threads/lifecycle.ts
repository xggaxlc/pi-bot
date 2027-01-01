import type { Hono } from 'hono';
import type { FollowUpStatus } from '../../contracts/followup.js';
import type { ConversationService } from '../../runtime/conversation-service.js';
import { toFollowUpView, type FollowUpService } from '../../runtime/followups.js';
import type { ModelManager } from '../../runtime/models.js';
import type { ThreadService } from '../../runtime/threads.js';
import { parseJsonBody } from '../http.js';
import { archiveThreadSchema, resetThreadSchema, threadAgentSchema, updateTodosSchema } from './schemas.js';

export interface ThreadLifecycleRouteDeps {
  readonly followUps: Pick<FollowUpService, 'cancelFollowUp' | 'listFollowUps'>;
  readonly models: Pick<ModelManager, 'resolve'>;
  readonly threadService: Pick<ThreadService, 'setThreadAgentOverrides' | 'thread'>;
  archiveThread(conversationId: string, archived: boolean): Promise<void>;
  refreshMemory(conversationId: string): Promise<void>;
  resetThread(
    conversationId: string,
    handoff?: string,
    options?: { swarmAction?: 'pause' | 'cancel' },
  ): Promise<void>;
  updateTodos: ConversationService['updateTodos'];
}

export function registerThreadLifecycle(app: Hono, platform: ThreadLifecycleRouteDeps): void {
  app.post('/api/threads/:conversationId/archive', async (c) => {
    const body = await parseJsonBody(c, archiveThreadSchema, { fallback: {} });
    await platform.archiveThread(c.req.param('conversationId'), body.archived !== false);
    return c.json({ ok: true });
  });

  /** Start a new context; the memory snapshot is refreshed in the same step. */
  app.post('/api/threads/:conversationId/reset', async (c) => {
    const body = await parseJsonBody(c, resetThreadSchema, { fallback: {} });
    try {
      await platform.resetThread(
        c.req.param('conversationId'),
        body.handoff,
        body.swarmAction ? { swarmAction: body.swarmAction } : undefined,
      );
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post('/api/threads/:conversationId/refresh-memory', async (c) => {
    await platform.refreshMemory(c.req.param('conversationId'));
    return c.json({ ok: true });
  });

  /**
   * 聊天窗口底部切换模型 / 思考深度：只改**这一个会话**实际跑的那份 `pi.agent`（和决定它的 `app.thread`）。
   *
   * 为什么需要单独一条：`PATCH /api/bots/:id` 改的是 Bot 默认，一个会话已经生在旧模型上时，那一轮用的仍是
   * `pi.agent.model` —— 于是菜单写着新模型、真正跑的是旧的。写 `app.thread.model` 是关键：`refreshMemory()` 以
   * 它为准，否则 Bot 保存后的一次冻结又会把会话改回 Bot 默认（会话级切换必须黏住）。
   *
   * 只接受 `kind === 'dm'`：任务 / 分身会话的模型是工单身份的一部分，不能从这里改。
   * 模型必须在目录里解析得到：写一个目录里不存在的模型，之后每一轮都报错，比不切更糟。
   * Bot 配置不在这里改 —— 调用方（聊天窗口）同时 `PATCH /api/bots/:id` 维持现有习惯。
   */
  app.patch('/api/threads/:conversationId/agent', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const body = await parseJsonBody(c, threadAgentSchema);
    if (!body.model && body.thinkingLevel === undefined) {
      return c.json({ error: '至少提供 model 或 thinkingLevel', code: 'empty_agent_patch' }, 400);
    }
    const thread = await platform.threadService.thread(conversationId);
    if (!thread) return c.json({ error: '会话不存在', code: 'thread_not_found' }, 404);
    if (thread.kind !== 'dm') {
      return c.json({ error: '只有聊天会话（dm）能切换模型', code: 'not_dm_thread' }, 400);
    }
    const model = body.model ? platform.models.resolve(body.model) : undefined;
    if (body.model && !model) {
      return c.json(
        { error: `模型不在目录里：${body.model.provider}/${body.model.modelId}`, code: 'invalid_model' },
        400,
      );
    }
    const applied = await platform.threadService.setThreadAgentOverrides(conversationId, {
      ...(model ? { model } : {}),
      ...(body.thinkingLevel !== undefined ? { thinkingLevel: body.thinkingLevel } : {}),
    });
    return c.json({ ok: true, conversationId, ...applied });
  });

  app.patch('/api/threads/:conversationId/todos', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const body = await parseJsonBody(c, updateTodosSchema);
    const needsId = body.action !== 'clear' && body.action !== 'clear_completed';
    if (needsId && (!body.id || !body.id.trim())) {
      return c.json({ error: '操作待办条目必须提供 id', code: 'missing_todo_id' }, 400);
    }
    const result = await platform.updateTodos(conversationId, { action: body.action, id: body.id });
    if (result.ok === false) {
      return c.json({ error: result.message, code: result.code }, result.status);
    }
    return c.json({ ok: true, todos: result.todos });
  });

  app.get('/api/threads/:conversationId/followups', (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const rawStatus = c.req.query('status');
    let status: FollowUpStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus === 'pending' || rawStatus === 'fired' || rawStatus === 'cancelled' || rawStatus === 'failed') {
        status = rawStatus;
      } else {
        return c.json({ error: `无效的跟进状态：${rawStatus}`, code: 'invalid_status' }, 400);
      }
    }
    const followUps = platform.followUps.listFollowUps({ conversationId, status }).map(toFollowUpView);
    return c.json({ followUps });
  });

  app.delete('/api/threads/:conversationId/followups/:followUpId', async (c) => {
    const conversationId = c.req.param('conversationId');
    if (!/^[1-9]\d*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId))) {
      return c.json({ error: `会话 id 必须是正整数：${conversationId}`, code: 'invalid_conversation' }, 400);
    }
    const followUpId = c.req.param('followUpId');
    const result = await platform.followUps.cancelFollowUp({ id: followUpId, conversationId });
    if (result.ok === false) {
      const status = result.code === 'not_found' ? 404 : result.code === 'not_pending' ? 409 : 400;
      return c.json({ error: result.message, code: result.code ?? 'cancel_failed' }, status);
    }
    const followUps = platform.followUps.listFollowUps({ conversationId, status: 'pending' }).map(toFollowUpView);
    return c.json({ ok: true, followUp: toFollowUpView(result.followUp), followUps });
  });

}
