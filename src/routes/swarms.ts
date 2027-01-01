import type { Hono } from 'hono';
import { arr, bool, compile, nullable, num, obj, opt, str, unknown } from '@earendil-works/pi-schema';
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

// Use `{ open: true }` so legacy extra properties (e.g. `repoPath`, `force`) stay ignored without breaking callers.
// Optional fields allow `null` (treated as omitted via `?? undefined`), matching pre-pi-schema typeof/Array.isArray checks.
const createSwarmBodyValidator = compile(
  obj(
    {
      botId: opt(nullable(str())),
      conversationId: opt(nullable(str())),
      title: opt(nullable(str())),
      goal: opt(nullable(str())),
      workDir: opt(nullable(str())),
      maxMembers: opt(nullable(num())),
      maxConcurrent: opt(nullable(num())),
      maxBoardMessages: opt(nullable(num())),
      maxAutoWakes: opt(nullable(num())),
      // Keep as `opt(unknown())` so non-numeric values still fall back to defaults (tested in swarm-routes).
      maxDepth: opt(unknown()),
      maxChildrenPerMember: opt(unknown()),
      deadlineMin: opt(nullable(num())),
    },
    { open: true },
  ),
);

// Keep `verdict` and `reviewed` as `opt(unknown())` so domain validation in SwarmService keeps its exact errors.
const postSwarmMessageBodyValidator = compile(
  obj(
    {
      body: opt(nullable(str())),
      verdict: opt(unknown()),
      reviewed: opt(unknown()),
      mentions: opt(nullable(arr(str()))),
      urgent: opt(nullable(bool())),
      autoResume: opt(nullable(bool())),
    },
    { open: true },
  ),
);

const resumeSwarmBodyValidator = compile(
  obj(
    {
      resetBudget: opt(nullable(bool())),
      extendDeadlineMin: opt(nullable(num())),
    },
    { open: true },
  ),
);

const closeSwarmBodyValidator = compile(
  obj(
    {
      outcome: opt(nullable(str())),
      summary: opt(nullable(str())),
    },
    { open: true },
  ),
);

const killSwarmMemberBodyValidator = compile(
  obj(
    {
      reason: opt(nullable(str())),
    },
    { open: true },
  ),
);

const switchSwarmMemberModelBodyValidator = compile(
  obj(
    {
      model: opt(nullable(str())),
      thinkingLevel: opt(nullable(str())),
      wake: opt(nullable(bool())),
    },
    { open: true },
  ),
);

function parseCursorParam(raw: string | undefined): { ok: true; value?: WorkPageCursor } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true };
  const decoded = decodeWorkCursor(raw);
  return decoded ? { ok: true, value: decoded } : { ok: false };
}

export function registerSwarms(app: Hono, platform: SwarmsRouteDeps): void {
  app.post('/api/swarms', async (c) => {
    const body = await parseJsonBody(c, createSwarmBodyValidator);
    const botId = (body.botId ?? '').trim();
    const conversationId = (body.conversationId ?? '').trim();
    const goal = (body.goal ?? '').trim();
    const result = await platform.swarms.createSwarm({
      botId,
      conversationId,
      title: body.title ?? undefined,
      goal,
      workDir: body.workDir ?? undefined,
      maxMembers: body.maxMembers ?? undefined,
      maxConcurrent: body.maxConcurrent ?? undefined,
      maxBoardMessages: body.maxBoardMessages ?? undefined,
      maxAutoWakes: body.maxAutoWakes ?? undefined,
      maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : undefined,
      maxChildrenPerMember: typeof body.maxChildrenPerMember === 'number' ? body.maxChildrenPerMember : undefined,
      deadlineMin: body.deadlineMin ?? undefined,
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
    const body = await parseJsonBody(c, postSwarmMessageBodyValidator);
    const res = await platform.swarms.postHumanMessage({
      swarmId: id,
      body: body.body ?? '',
      ...(body.verdict !== undefined ? { verdict: body.verdict } : {}),
      ...(body.reviewed !== undefined ? { reviewed: body.reviewed } : {}),
      mentions: body.mentions ?? undefined,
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
    // Empty body falls back to {}; malformed non-empty JSON intentionally returns 400 (tightened by parseJsonBody).
    const body = await parseJsonBody(c, resumeSwarmBodyValidator, { fallback: {} });
    const rawExtend = body.extendDeadlineMin ?? undefined;
    const extendDeadlineMs =
      rawExtend !== undefined && rawExtend > 0
        ? (Number.isFinite(rawExtend)
            ? Math.max(1, Math.min(SWARM_MAX_DEADLINE_MIN, Math.floor(rawExtend)))
            : SWARM_MAX_DEADLINE_MIN) * 60_000
        : undefined;
    const res = await platform.swarms.resumeSwarm(id, {
      resetBudget: body.resetBudget === true,
      ...(extendDeadlineMs ? { extendDeadlineMs } : {}),
    });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.post('/api/swarms/:id/close', async (c) => {
    const id = c.req.param('id');
    // Empty body falls back to {}; malformed non-empty JSON intentionally returns 400 (tightened by parseJsonBody).
    const body = await parseJsonBody(c, closeSwarmBodyValidator, { fallback: {} });
    const outcome = body.outcome === 'cancelled' ? 'cancelled' : 'completed';
    const summary = body.summary ?? undefined;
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
    // Empty body falls back to {}; malformed non-empty JSON intentionally returns 400 (tightened by parseJsonBody).
    const body = await parseJsonBody(c, killSwarmMemberBodyValidator, { fallback: {} });
    const res = await platform.swarms.killMember({ swarmId: id, name, reason: body.reason ?? undefined });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });

  app.patch('/api/swarms/:id/members/:name/model', async (c) => {
    const id = c.req.param('id');
    const name = c.req.param('name').trim().toLowerCase();
    const body = await parseJsonBody(c, switchSwarmMemberModelBodyValidator);
    const res = await platform.swarms.switchMemberModel({
      swarmId: id,
      name,
      model: body.model ?? undefined,
      thinkingLevel: body.thinkingLevel ?? undefined,
      wake: body.wake === true,
    });
    if (!res.ok) return c.json({ error: res.message }, 400);
    return c.json(res);
  });
}
