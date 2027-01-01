import type { Hono } from 'hono';
import type { SwarmStatus } from '../contracts/swarm.js';
import type { WorkPageCursor } from '../db/query-types.js';
import { decodeWorkCursor } from '../runtime/work-items-read.js';
import type { SwarmService } from '../runtime/swarm/index.js';
import { SWARM_MAX_DEADLINE_MIN } from '../runtime/swarm/types.js';
import { parseJsonBody } from './http.js';

export interface SwarmsRouteDeps {
  readonly swarms: Pick<
    SwarmService,
    | 'closeSwarm'
    | 'createSwarm'
    | 'getSwarm'
    | 'killMember'
    | 'listMessages'
    | 'listSwarmsPaged'
    | 'pauseSwarm'
    | 'postHumanMessage'
    | 'resumeSwarm'
    | 'retryCoordinatorWake'
    | 'switchMemberModel'
  >;
}

const VALID_SWARM_STATUSES = new Set<SwarmStatus>(['active', 'paused', 'closing', 'completed', 'cancelled']);

function parseCursorParam(raw: string | undefined): { ok: true; value?: WorkPageCursor } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true };
  const decoded = decodeWorkCursor(raw);
  return decoded ? { ok: true, value: decoded } : { ok: false };
}

export function registerSwarms(app: Hono, platform: SwarmsRouteDeps): void {
  app.post('/api/swarms', async (c) => {
    const body = await parseJsonBody<{
      botId?: string;
      conversationId?: string;
      title?: string;
      goal?: string;
      workDir?: string;
      maxMembers?: number;
      maxConcurrent?: number;
      maxBoardMessages?: number;
      maxAutoWakes?: number;
      maxDepth?: number;
      maxChildrenPerMember?: number;
      deadlineMin?: number;
    }>(c);
    const botId = String(body.botId ?? '').trim();
    const conversationId = String(body.conversationId ?? '').trim();
    const goal = String(body.goal ?? '').trim();
    const result = await platform.swarms.createSwarm({
      botId,
      conversationId,
      title: typeof body.title === 'string' ? body.title : undefined,
      goal,
      workDir: typeof body.workDir === 'string' ? body.workDir : undefined,
      maxMembers: typeof body.maxMembers === 'number' ? body.maxMembers : undefined,
      maxConcurrent: typeof body.maxConcurrent === 'number' ? body.maxConcurrent : undefined,
      maxBoardMessages: typeof body.maxBoardMessages === 'number' ? body.maxBoardMessages : undefined,
      maxAutoWakes: typeof body.maxAutoWakes === 'number' ? body.maxAutoWakes : undefined,
      maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
      maxChildrenPerMember: typeof body.maxChildrenPerMember === 'number' ? body.maxChildrenPerMember : undefined,
      deadlineMin: typeof body.deadlineMin === 'number' ? body.deadlineMin : undefined,
    });
    if (!result.ok) {
      const status =
        result.code === 'conflict'
          ? 409
          : result.code === 'not_found'
            ? 404
            : 400;
      return c.json({ error: result.message, code: result.code }, status);
    }
    return c.json(result.swarm, 201);
  });

  app.get('/api/swarms', (c) => {
    const conversationId = c.req.query('conversationId')?.trim() || undefined;
    const botId = c.req.query('botId')?.trim() || undefined;
    const rawStatus = c.req.query('status')?.trim();
    const status = rawStatus
      ? rawStatus
          .split(',')
          .map((s) => s.trim() as SwarmStatus)
          .filter((s) => VALID_SWARM_STATUSES.has(s))
      : undefined;
    const cursor = parseCursorParam(c.req.query('cursor'));
    if (!cursor.ok) {
      return c.json({ error: '非法的 cursor 参数', code: 'invalid_cursor' }, 400);
    }
    const rawLimit = Number(c.req.query('limit'));
    const flooredLimit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 0;
    const limit = flooredLimit >= 1 ? Math.min(200, flooredLimit) : 50;
    return c.json(
      platform.swarms.listSwarmsPaged({
        ...(conversationId ? { conversationId } : {}),
        ...(botId ? { botId } : {}),
        ...(status && status.length > 0 ? { status } : {}),
        ...(cursor.value ? { cursor: cursor.value } : {}),
        limit,
      }),
    );
  });

  app.get('/api/swarms/:id', (c) => {
    const swarm = platform.swarms.getSwarm(c.req.param('id'));
    if (!swarm) return c.json({ error: 'Swarm不存在' }, 404);
    return c.json(swarm);
  });

  app.get('/api/swarms/:id/messages', (c) => {
    const id = c.req.param('id');
    const swarm = platform.swarms.getSwarm(id);
    if (!swarm) return c.json({ error: 'Swarm不存在' }, 404);
    const rawAfter = Number(c.req.query('afterSeq'));
    const afterSeq = Number.isFinite(rawAfter) && rawAfter >= 0 ? Math.floor(rawAfter) : 0;
    const rawBefore = c.req.query('beforeSeq');
    const parsedBefore = rawBefore !== undefined && rawBefore !== '' ? Number(rawBefore) : Number.NaN;
    const flooredBefore = Number.isFinite(parsedBefore) ? Math.floor(parsedBefore) : 0;
    const beforeSeq = flooredBefore >= 1 ? flooredBefore : undefined;
    const tailParam = c.req.query('tail');
    const tail = tailParam === '1' || tailParam === 'true';
    const rawLimit = Number(c.req.query('limit'));
    const flooredLimit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 0;
    const limit = flooredLimit >= 1 ? Math.min(200, flooredLimit) : 100;
    const author = c.req.query('author')?.trim().toLowerCase() || undefined;
    const mentionsMember = c.req.query('mentions')?.trim().toLowerCase() || undefined;
    return c.json({
      messages: platform.swarms.listMessages(id, { afterSeq, beforeSeq, tail, limit, author, mentionsMember }),
    });
  });

  app.post('/api/swarms/:id/messages', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody<{
      body?: string;
      verdict?: unknown;
      reviewed?: unknown;
      mentions?: string[];
      urgent?: boolean;
      autoResume?: boolean;
    }>(c);
    const res = await platform.swarms.postHumanMessage({
      swarmId: id,
      body: String(body.body ?? ''),
      ...(body.verdict !== undefined ? { verdict: body.verdict } : {}),
      ...(body.reviewed !== undefined ? { reviewed: body.reviewed } : {}),
      mentions: Array.isArray(body.mentions) ? body.mentions.map((item) => String(item)) : undefined,
      urgent: body.urgent === true,
      autoResume: body.autoResume === true,
    });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/pause', async (c) => {
    const id = c.req.param('id');
    const res = await platform.swarms.pauseSwarm(id, 'user_paused');
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/resume', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody<{ resetBudget?: boolean; extendDeadlineMin?: number }>(c).catch(() => ({}));
    const rawExtend = (body as { extendDeadlineMin?: unknown }).extendDeadlineMin;
    const extendDeadlineMs =
      typeof rawExtend === 'number' && rawExtend > 0
        ? (Number.isFinite(rawExtend)
            ? Math.max(1, Math.min(SWARM_MAX_DEADLINE_MIN, Math.floor(rawExtend)))
            : SWARM_MAX_DEADLINE_MIN) * 60_000
        : undefined;
    const res = await platform.swarms.resumeSwarm(id, {
      resetBudget: (body as { resetBudget?: unknown }).resetBudget === true,
      ...(extendDeadlineMs ? { extendDeadlineMs } : {}),
    });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/close', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody<{ outcome?: string; summary?: string }>(c).catch(() => ({}));
    const outcome = (body as { outcome?: unknown }).outcome === 'cancelled' ? 'cancelled' : 'completed';
    const summary = typeof (body as { summary?: unknown }).summary === 'string' ? (body as { summary: string }).summary : undefined;
    const res = await platform.swarms.closeSwarm({ swarmId: id, outcome, summary });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/coordinator/retry', async (c) => {
    const id = c.req.param('id');
    if (!platform.swarms.getSwarm(id)) return c.json({ error: 'Swarm不存在' }, 404);
    const res = await platform.swarms.retryCoordinatorWake(id);
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/members/:name/kill', async (c) => {
    const id = c.req.param('id');
    const name = c.req.param('name').trim().toLowerCase();
    const body = await parseJsonBody<{ reason?: string }>(c).catch(() => ({}));
    const reason = typeof (body as { reason?: unknown }).reason === 'string' ? (body as { reason: string }).reason : undefined;
    const res = await platform.swarms.killMember({ swarmId: id, name, reason });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.patch('/api/swarms/:id/members/:name/model', async (c) => {
    const id = c.req.param('id');
    const name = c.req.param('name').trim().toLowerCase();
    const body = await parseJsonBody<{ model?: string; thinkingLevel?: string; wake?: boolean }>(c);
    const res = await platform.swarms.switchMemberModel({
      swarmId: id,
      name,
      model: typeof body.model === 'string' ? body.model : undefined,
      thinkingLevel: typeof body.thinkingLevel === 'string' ? body.thinkingLevel : undefined,
      wake: body.wake === true,
    });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });
}
