import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-routes-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const botA = platform.store.createBot({ name: 'RouteBotA', model });
const dmA = String((await platform.ensureDmThread(botA.id)).id);
const acpBot = platform.store.createBot({ name: 'RouteAcp', model, acpAgentId: 'fake-acp' });
const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);

test('HTTP /api/swarms CRUD, validation, human interjection, model patch, kill, and close', async () => {
  // ACP bot 的 HTTP create 没有 skipKickoff（ACP DM 不消费原生 input queue）→ 明确拒绝并要求走主对话工具。
  const acpRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: acpBot.id, conversationId: acpDm, goal: 'acp coordinator room' }),
  });
  assert.equal(acpRes.status, 400);
  const acpBody = (await acpRes.json()) as { error?: string; code?: string };
  assert.equal(acpBody.code, 'bad_args');
  assert.match(acpBody.error ?? '', /\/skill:swarm|swarm 工具/);
  assert.equal(platform.swarms.getActiveSwarm(acpDm), undefined, '拒绝后不应创建 ACP 协调者 Swarm');

  // Create native swarm.
  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: botA.id,
      conversationId: dmA,
      title: 'Routes Room',
      goal: 'Exercise HTTP endpoints',
      maxAutoWakes: 5,
    }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string; status: string };
  assert.equal(created.status, 'active');

  // Second active swarm in same DM -> 409.
  const dupRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: botA.id, conversationId: dmA, goal: 'dup' }),
  });
  assert.equal(dupRes.status, 409);

  // List & detail.
  const listRes = await app.request(`/api/swarms?conversationId=${encodeURIComponent(dmA)}`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { swarms: Array<{ id: string }> };
  assert.ok(listBody.swarms.some((s) => s.id === created.id));

  const added = await platform.swarms.addMembers({ swarmId: created.id, name: 'worker', brief: 'do task' });
  assert.equal(added.ok, true);

  // Pause & human interjection with autoResume.
  const pauseRes = await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });
  assert.equal(pauseRes.status, 200);
  const msgRes = await app.request(`/api/swarms/${created.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: '@worker please proceed', autoResume: true }),
  });
  assert.equal(msgRes.status, 200);

  const msgsRes = await app.request(`/api/swarms/${created.id}/messages?author=user`);
  assert.equal(msgsRes.status, 200);
  const msgsBody = (await msgsRes.json()) as { messages: Array<{ author: string; body: string }> };
  assert.equal(msgsBody.messages.length, 1);
  assert.equal(msgsBody.messages[0]!.author, 'user');

  const detailAfter = (await (await app.request(`/api/swarms/${created.id}`)).json()) as { status: string };
  assert.equal(detailAfter.status, 'active');

  // Switch model while paused.
  await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });
  const patchRes = await app.request(`/api/swarms/${created.id}/members/worker/model`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test-reasoning', thinkingLevel: 'low' }),
  });
  assert.equal(patchRes.status, 200);

  // Kill member & close.
  const killRes = await app.request(`/api/swarms/${created.id}/members/worker/kill`, { method: 'POST' });
  assert.equal(killRes.status, 200);
  const closeRes = await app.request(`/api/swarms/${created.id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 'cancelled', summary: 'done' }),
  });
  assert.equal(closeRes.status, 200);
  const closed = (await (await app.request(`/api/swarms/${created.id}`)).json()) as { status: string };
  assert.equal(closed.status, 'cancelled');
});

test('EventBus emits swarm events matching botId filter', async () => {
  const received: Array<{ type: string; data: { botId?: string; swarmId?: string } }> = [];
  const off = platform.events.subscribe((ev) => {
    if (ev.type === 'swarm') {
      received.push(ev as { type: string; data: { botId?: string; swarmId?: string } });
    }
  });
  try {
    const res = await app.request('/api/swarms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ botId: botA.id, conversationId: dmA, goal: 'SSE event test' }),
    });
    assert.equal(res.status, 201);
    const created = (await res.json()) as { id: string };
    assert.ok(received.some((e) => e.data.swarmId === created.id && e.data.botId === botA.id));
    await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
  } finally {
    off();
  }
});

test('GET /api/settings exposes all 8 swarm.* specs under group swarm', async () => {
  const res = await app.request('/api/settings');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    schema: Array<{ key: string; group: string; default: number; overridable: boolean }>;
    values: Record<string, number>;
  };
  const swarmSpecs = body.schema.filter((spec) => spec.group === 'swarm');
  assert.deepEqual(
    swarmSpecs.map((spec) => ({ key: spec.key, default: spec.default, overridable: spec.overridable })),
    [
      { key: 'swarm.maxDepth', default: 2, overridable: true },
      { key: 'swarm.maxChildrenPerMember', default: 6, overridable: true },
      { key: 'swarm.maxMembers', default: 48, overridable: true },
      { key: 'swarm.maxConcurrent', default: 8, overridable: true },
      { key: 'swarm.maxAutoWakes', default: 160, overridable: true },
      { key: 'swarm.maxBoardMessages', default: 400, overridable: true },
      { key: 'swarm.deadlineMin', default: 180, overridable: true },
      { key: 'swarm.idleTimeoutMin', default: 30, overridable: true },
    ],
  );
  assert.equal(body.values['swarm.maxDepth'], 2);
  assert.equal(body.values['swarm.maxChildrenPerMember'], 6);
  assert.equal(body.values['swarm.maxMembers'], 48);
  assert.equal(body.values['swarm.maxConcurrent'], 8);
  assert.equal(body.values['swarm.maxAutoWakes'], 160);
  assert.equal(body.values['swarm.maxBoardMessages'], 400);
  assert.equal(body.values['swarm.idleTimeoutMin'], 30);
});

test('Swarm routes ignore legacy repoPath/workspace/force and omit removed worktree fields and /changes route', async () => {
  const createRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: botA.id, conversationId: dmA, goal: 'shared workspace', repoPath: data }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as Record<string, unknown> & { id: string };
  assert.equal('repoPath' in created, false);

  const added = await platform.swarms.addMembers({
    swarmId: created.id,
    name: 'coder',
    brief: 'edit app.txt',
    ...({ workspace: 'worktree' } as Record<string, unknown>),
  });
  assert.equal(added.ok, true, added.message);
  const member = added.members![0]! as unknown as Record<string, unknown> & { conversationId: string };
  assert.equal('workspaceMode' in member, false);
  assert.equal('workspacePath' in member, false);
  assert.equal('workspaceBranch' in member, false);
  assert.equal('baseCommit' in member, false);

  const memberWho = await platform.whoIs(member.conversationId);
  assert.equal(memberWho.thread?.cwd ?? '', '');

  const changesRes = await app.request(`/api/swarms/${created.id}/changes`);
  assert.equal(changesRes.status, 404);

  const killRes = await app.request(`/api/swarms/${created.id}/members/coder/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(killRes.status, 200);
  assert.equal(platform.swarms.getSwarm(created.id)!.members.find((m) => m.name === 'coder')?.state, 'killed');

  await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
});

test('F19: POST /api/swarms/:id/resume clamps extreme extendDeadlineMin instead of returning 500', async () => {
  const { SWARM_MAX_DEADLINE_MIN } = await import('../src/runtime/swarm/types.js');
  const bot = platform.store.createBot({ name: 'SwarmRouteClamp', model: { provider: 'pi-test', modelId: 'test-catalog-levels' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'clamp test' }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string };
  await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });

  const resumeRes = await app.request(`/api/swarms/${created.id}/resume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resetBudget: true, extendDeadlineMin: 1e300 }),
  });
  assert.equal(resumeRes.status, 200);
  const body = (await resumeRes.json()) as { ok: boolean; swarm?: { deadlineAt?: number } };
  assert.equal(body.ok, true);
  assert.ok((body.swarm?.deadlineAt ?? 0) <= Date.now() + (SWARM_MAX_DEADLINE_MIN + 1) * 60_000);
  await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
});

test('B1: GET /api/swarms/:id/messages supports tail=1 and beforeSeq for >200 message boards', async () => {
  const { appendSwarmMessageTx } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmRouteTail', model: { provider: 'pi-test', modelId: 'test-catalog-levels' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'tail paging test' }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string };
  const t0 = Date.now();
  for (let i = 1; i <= 230; i += 1) {
    appendSwarmMessageTx(platform.db.db, {
      swarmId: created.id,
      author: 'user',
      kind: 'user_note',
      mentions: [],
      body: `msg-${i}`,
      now: t0 + i,
    });
  }

  const tailRes = await app.request(`/api/swarms/${created.id}/messages?tail=1&limit=200`);
  assert.equal(tailRes.status, 200);
  const tailBody = (await tailRes.json()) as { messages: Array<{ seq: number; body: string }> };
  assert.equal(tailBody.messages.length, 200);
  assert.equal(tailBody.messages[0]!.seq, 32);
  assert.equal(tailBody.messages[199]!.seq, 231);

  const olderRes = await app.request(`/api/swarms/${created.id}/messages?beforeSeq=32&limit=200`);
  assert.equal(olderRes.status, 200);
  const olderBody = (await olderRes.json()) as { messages: Array<{ seq: number; body: string }> };
  assert.equal(olderBody.messages.length, 31);
  assert.equal(olderBody.messages[0]!.seq, 1);
  assert.equal(olderBody.messages[30]!.seq, 31);

  const incRes = await app.request(`/api/swarms/${created.id}/messages?afterSeq=229&limit=200`);
  assert.equal(incRes.status, 200);
  const incBody = (await incRes.json()) as { messages: Array<{ seq: number; body: string }> };
  assert.deepEqual(incBody.messages.map((m) => m.seq), [230, 231]);

  await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
});

test('P2: fractional beforeSeq and limit below 1 do not floor to 0', async () => {
  const bot = platform.store.createBot({ name: 'SwarmFracRouteBot', model: { provider: 'pi-test', modelId: 'test-catalog-levels' } });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const res = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: convId, title: 'Frac', goal: 'g' }),
  });
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: string };
  await platform.swarms.postHumanMessage({ swarmId: created.id, body: 'msg1' });
  await platform.swarms.postHumanMessage({ swarmId: created.id, body: 'msg2' });

  const listRes = await app.request(`/api/swarms?conversationId=${convId}&limit=0.5`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { swarms: Array<{ id: string }> };
  assert.equal(listBody.swarms.some((s) => s.id === created.id), true);

  const msgRes = await app.request(`/api/swarms/${created.id}/messages?beforeSeq=0.5&limit=0.5`);
  assert.equal(msgRes.status, 200);
  const msgBody = (await msgRes.json()) as { messages: Array<{ seq: number; body: string }> };
  assert.equal(msgBody.messages.some((m) => m.body === 'msg1'), true);
  assert.equal(msgBody.messages.some((m) => m.body === 'msg2'), true);

  await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
});

test('POST /api/swarms ignores body.envId and derives env from coordinator bot/thread', async () => {
  const localBot = platform.store.createBot({ name: 'SwarmRouteIgnoreEnv', model });
  const localDm = String((await platform.ensureDmThread(localBot.id)).id);
  const okRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: localBot.id, conversationId: localDm, goal: 'ignore body envId', envId: 'no-such-env' }),
  });
  assert.equal(okRes.status, 201);
  const okBody = (await okRes.json()) as { id: string; envId: string };
  assert.equal(okBody.envId, 'local');
  await platform.swarms.closeSwarm({ swarmId: okBody.id, outcome: 'completed' });

  const badDefaultBot = platform.store.createBot({ name: 'SwarmRouteBadDefaultEnv', model, defaultEnv: 'no-such-env' });
  const badDefaultDm = String((await platform.ensureDmThread(badDefaultBot.id)).id);
  const badRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: badDefaultBot.id, conversationId: badDefaultDm, goal: 'body local must not override', envId: 'local' }),
  });
  assert.equal(badRes.status, 400);
  const badBody = (await badRes.json()) as { error?: string };
  assert.match(badBody.error ?? '', /未知远程环境/);
});

test('GET/close swarm routes return normalized overview groups for closed and legacy terminal rows', async () => {
  const { updateSwarmOverviewRow, updateSwarmStatusRow } = await import('../src/db/swarms.js');
  const routeBot = platform.store.createBot({ name: 'SwarmRouteOverviewBot', model });
  const routeDm = String((await platform.ensureDmThread(routeBot.id)).id);

  // Close route writes and returns normalized done 1/1.
  const create1 = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: routeBot.id, conversationId: routeDm, goal: 'normalize on route close' }),
  });
  assert.equal(create1.status, 201);
  const sw1 = (await create1.json()) as { id: string };
  platform.swarms.updateOverview({
    swarmId: sw1.id,
    summary: 'Route summary',
    groups: [{ id: 'g1', title: 'Only Group', status: 'in_progress' }],
  });
  const closeRes = await app.request(`/api/swarms/${sw1.id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 'completed' }),
  });
  assert.equal(closeRes.status, 200);
  const closeBody = (await closeRes.json()) as {
    swarm: { status: string; overview?: { summary?: string; groups: Array<{ status: string }> } };
  };
  assert.equal(closeBody.swarm.status, 'completed');
  assert.equal(closeBody.swarm.overview?.summary, 'Route summary');
  assert.equal(closeBody.swarm.overview?.groups.filter((g) => g.status === 'done').length, 1);
  assert.equal(closeBody.swarm.overview?.groups.length, 1);

  const detail1 = (await (await app.request(`/api/swarms/${sw1.id}`)).json()) as {
    overview?: { groups: Array<{ status: string }> };
  };
  assert.equal(detail1.overview?.groups[0]?.status, 'done');

  // Legacy un-normalized cancelled row fetched through HTTP detail & list routes.
  const create2 = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: routeBot.id, conversationId: routeDm, goal: 'legacy cancelled route' }),
  });
  assert.equal(create2.status, 201);
  const sw2 = (await create2.json()) as { id: string };
  updateSwarmOverviewRow(
    platform.db.db,
    sw2.id,
    {
      summary: 'Legacy cancel',
      groups: [
        { id: 'g1', title: 'Run', status: 'in_progress' },
        { id: 'g2', title: 'Blk', status: 'blocked' },
      ],
      updatedAt: 500,
    },
    500,
  );
  updateSwarmStatusRow(platform.db.db, sw2.id, { status: 'cancelled', closedAt: 600, now: 600 });
  const detail2 = (await (await app.request(`/api/swarms/${sw2.id}`)).json()) as {
    overview?: { groups: Array<{ id: string; status: string }> };
  };
  assert.deepEqual(detail2.overview?.groups.map((g) => g.status), ['pending', 'blocked']);
  const list2 = (await (await app.request(`/api/swarms?conversationId=${routeDm}`)).json()) as {
    swarms: Array<{ id: string; overview?: { groups: Array<{ status: string }> } }>;
  };
  assert.deepEqual(
    list2.swarms.find((s) => s.id === sw2.id)?.overview?.groups.map((g) => g.status),
    ['pending', 'blocked'],
  );
});

test('#930 concurrent close requests only allow one terminal transition and one close message', async () => {
  const bot = platform.store.createBot({ name: 'SwarmRouteCloseConcurrentBot', model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const createRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'concurrent close race' }),
  });
  assert.equal(createRes.status, 201);
  const { id } = (await createRes.json()) as { id: string };

  const closeReq = (outcome: 'completed' | 'cancelled') =>
    app.request(`/api/swarms/${id}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome, summary: outcome }),
    });

  const [resA, resB] = await Promise.all([closeReq('completed'), closeReq('cancelled')]);
  const statuses = [resA.status, resB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400]);
  const winner = resA.status === 200 ? resA : resB;
  const loser = resA.status === 200 ? resB : resA;
  const winnerBody = (await winner.json()) as { ok: boolean; swarm: { status: string } };
  const loserBody = (await loser.json()) as { error?: string };
  assert.equal(winnerBody.ok, true);
  const finalStatus = winnerBody.swarm.status;
  assert.ok(finalStatus === 'completed' || finalStatus === 'cancelled');
  assert.match(loserBody.error ?? '', /Swarm/);

  const detail = (await (await app.request(`/api/swarms/${id}`)).json()) as { status: string };
  assert.equal(detail.status, finalStatus);

  const messagesRes = await app.request(`/api/swarms/${id}/messages?limit=200`);
  const messagesBody = (await messagesRes.json()) as { messages: Array<{ author: string; body: string }> };
  const closeMessages = messagesBody.messages.filter(
    (m) => m.author === 'system' && (m.body.startsWith('Swarm已收口完成') || m.body.startsWith('Swarm已取消')),
  );
  assert.equal(closeMessages.length, 1);
  assert.equal(closeMessages[0]!.body.includes(finalStatus === 'completed' ? '收口完成' : '取消'), true);

  const third = await closeReq(finalStatus === 'completed' ? 'cancelled' : 'completed');
  assert.equal(third.status, 400);
  const thirdBody = (await third.json()) as { error?: string };
  assert.match(thirdBody.error ?? '', /此前已/);
});

test('POST /api/swarms forwards numeric maxDepth and maxChildrenPerMember and falls back on non-numeric values', async () => {
  const bot1 = platform.store.createBot({ name: 'SwarmRouteHierarchyBot1', model });
  const dm1 = String((await platform.ensureDmThread(bot1.id)).id);
  const res1 = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot1.id,
      conversationId: dm1,
      goal: 'forward hierarchy budgets',
      maxDepth: 3,
      maxChildrenPerMember: 4,
    }),
  });
  assert.equal(res1.status, 201);
  const created1 = (await res1.json()) as { id: string; maxDepth: number; maxChildrenPerMember: number };
  assert.equal(created1.maxDepth, 3);
  assert.equal(created1.maxChildrenPerMember, 4);
  const detail1 = (await (await app.request(`/api/swarms/${created1.id}`)).json()) as {
    maxDepth: number;
    maxChildrenPerMember: number;
  };
  assert.equal(detail1.maxDepth, 3);
  assert.equal(detail1.maxChildrenPerMember, 4);

  const bot2 = platform.store.createBot({ name: 'SwarmRouteHierarchyBot2', model });
  const dm2 = String((await platform.ensureDmThread(bot2.id)).id);
  const res2 = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot2.id,
      conversationId: dm2,
      goal: 'ignore non-numeric hierarchy budgets',
      maxDepth: '4',
      maxChildrenPerMember: '12',
    }),
  });
  assert.equal(res2.status, 201);
  const created2 = (await res2.json()) as { maxDepth: number; maxChildrenPerMember: number };
  assert.equal(created2.maxDepth, 2);
  assert.equal(created2.maxChildrenPerMember, 6);
});

test('Commit 3: POST /api/swarms persists workDir and POST /api/threads/:id/reset honors swarmAction cancel vs pause default', async () => {
  const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };
  const bot = platform.store.createBot({ name: 'SwarmCommit3RouteBot', model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  // Explicit workDir persists and surfaces in GET /api/swarms/:id (without reviving repoPath).
  const createRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'ship workDir', workDir: '/tmp/custom-swarm-dir' }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as Record<string, unknown> & { id: string; workDir?: string };
  assert.equal(created.workDir, '/tmp/custom-swarm-dir');
  assert.equal('repoPath' in created, false);

  // Default reset (omitted swarmAction) pauses the Swarm.
  const pauseReset = await app.request(`/api/threads/${dm}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(pauseReset.status, 200);
  assert.equal(platform.swarms.getSwarm(created.id)?.status, 'paused');

  // Reset with swarmAction: 'cancel' cancels the paused Swarm so a new Swarm can be created immediately.
  const cancelReset = await app.request(`/api/threads/${dm}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ swarmAction: 'cancel' }),
  });
  assert.equal(cancelReset.status, 200);
  assert.equal(platform.swarms.getSwarm(created.id)?.status, 'cancelled');

  // Recreate immediately without 409 conflict; omitting workDir defaults to local bot cwd.
  const nextRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'after cancel reset' }),
  });
  assert.equal(nextRes.status, 201);
  const next = (await nextRes.json()) as { id: string; workDir?: string };
  assert.equal(next.workDir, platform.store.resolveCwd(bot).trim());
});

test('Followup Commit 2: POST /api/swarms/:id/coordinator/retry handles 404, active idle, active running, and non-active 400', async () => {
  const { enqueueOrCoalesceSwarmWakeTx, markSwarmWakeRunning } = await import('../src/db/swarms.js');
  const notFound = await app.request('/api/swarms/sw_missing/coordinator/retry', { method: 'POST' });
  assert.equal(notFound.status, 404);

  const bot = platform.store.createBot({ name: 'SwarmRetryRoute', model: { provider: 'pi-test', modelId: 'test-catalog-levels' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'retry coordinator' }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string };

  // Paused -> 400
  await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });
  const pausedRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(pausedRetry.status, 400);

  // Resume to active -> settle any queued/running wake started by resume so coordinator is idle, then retry.
  await app.request(`/api/swarms/${created.id}/resume`, { method: 'POST' });
  const { listQueuedSwarmWakes, listRunningSwarmWakes, settleSwarmWake, getSwarmRow } = await import('../src/db/swarms.js');
  for (const w of [...listQueuedSwarmWakes(platform.db.db, created.id), ...listRunningSwarmWakes(platform.db.db, created.id)]) {
    settleSwarmWake(platform.db.db, w.id, 'failed', Date.now(), 'simulated failure');
  }
  const wakeCountBefore = (platform.db.db.prepare("SELECT COUNT(*) AS cnt FROM swarm_wakes WHERE swarm_id = ? AND member_name = 'coordinator'").get(created.id) as { cnt: number }).cnt;
  const autoWakeBefore = getSwarmRow(platform.db.db, created.id)!.autoWakeCount;
  const activeRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(activeRetry.status, 200);
  const activeBody = (await activeRetry.json()) as { ok: boolean; message: string };
  assert.equal(activeBody.ok, true);
  assert.match(activeBody.message, /已重新唤醒/);
  const msgs = platform.swarms.listMessages(created.id, { limit: 20 });
  assert.equal(msgs.filter((m) => m.author === 'system' && m.body.includes('用户触发重试唤醒协调者')).length, 1);
  // T2: verify coordinator wake row was actually enqueued and autoWakeCount was NOT charged.
  const wakeCountAfter = (platform.db.db.prepare("SELECT COUNT(*) AS cnt FROM swarm_wakes WHERE swarm_id = ? AND member_name = 'coordinator'").get(created.id) as { cnt: number }).cnt;
  assert.equal(wakeCountAfter, wakeCountBefore + 1, 'retry must enqueue a real coordinator wake row');
  assert.equal(getSwarmRow(platform.db.db, created.id)!.autoWakeCount, autoWakeBefore, 'manual retry must not charge autoWakeCount');

  // B3: queued wake -> idempotent 200 without writing a duplicate system message.
  for (const w of [...listQueuedSwarmWakes(platform.db.db, created.id), ...listRunningSwarmWakes(platform.db.db, created.id)]) {
    settleSwarmWake(platform.db.db, w.id, 'failed', Date.now(), 'clear for queued check');
  }
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: `wk_retry_queued_${created.id}`,
    swarmId: created.id,
    memberName: 'coordinator',
    fromSeq: 1,
    toSeq: 1,
    now: Date.now(),
  });
  const queuedRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(queuedRetry.status, 200);
  const queuedBody = (await queuedRetry.json()) as { ok: boolean; message: string };
  assert.equal(queuedBody.ok, true);
  assert.match(queuedBody.message, /排队中/);
  const msgsAfterQueued = platform.swarms.listMessages(created.id, { limit: 20 });
  assert.equal(
    msgsAfterQueued.filter((m) => m.author === 'system' && m.body.includes('用户触发重试唤醒协调者')).length,
    1,
    'queued retry must not append a duplicate system message',
  );
  settleSwarmWake(platform.db.db, `wk_retry_queued_${created.id}`, 'cancelled', Date.now(), 'done queued check');

  // B2/V4: deadline already passed -> 400 refused without appending a retry message.
  const pastDeadline = Date.now() - 60_000;
  platform.db.db.prepare('UPDATE swarms SET deadline_at = ? WHERE id = ?').run(pastDeadline, created.id);
  const expiredRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(expiredRetry.status, 400);
  const expiredBody = (await expiredRetry.json()) as { error: string };
  assert.match(expiredBody.error, /截止时间/);
  const msgsAfterExpired = platform.swarms.listMessages(created.id, { limit: 20 });
  assert.equal(
    msgsAfterExpired.filter((m) => m.author === 'system' && m.body.includes('用户触发重试唤醒协调者')).length,
    1,
    'expired deadline retry must not append a retry system message',
  );
  platform.db.db.prepare('UPDATE swarms SET deadline_at = ? WHERE id = ?').run(Date.now() + 600_000, created.id);

  // Already running -> idempotent 200
  const runningWakeId = `wk_retry_busy_${created.id}`;
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: runningWakeId,
    swarmId: created.id,
    memberName: 'coordinator',
    fromSeq: 1,
    toSeq: 1,
    now: Date.now(),
  });
  markSwarmWakeRunning(platform.db.db, runningWakeId, Date.now());
  const busyRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(busyRetry.status, 200);
  const busyBody = (await busyRetry.json()) as { ok: boolean; message: string };
  assert.equal(busyBody.ok, true);
  assert.match(busyBody.message, /运行中/);

  await platform.swarms.closeSwarm({ swarmId: created.id, outcome: 'completed' });
  const closedRetry = await app.request(`/api/swarms/${created.id}/coordinator/retry`, { method: 'POST' });
  assert.equal(closedRetry.status, 400);
});

test('GET /api/swarms supports cursor pagination, counts, and rejects invalid cursor with 400', async () => {
  const { insertSwarm, updateSwarmStatusRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmPageRouteBot', model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  // Seed 55 archived + 1 active swarm with tied timestamps to verify cursor stability.
  for (let i = 0; i < 55; i += 1) {
    const id = `sw_rt_pg_${String(i).padStart(3, '0')}`;
    const ts = 1_850_000_000_000 + Math.floor(i / 4) * 1000;
    insertSwarm(platform.db.db, {
      id,
      botId: bot.id,
      coordinatorConversationId: dm,
      title: `Archived ${i}`,
      goal: 'route pagination',
      now: ts,
    });
    updateSwarmStatusRow(platform.db.db, id, { status: 'completed', closedAt: ts + 5, now: ts + 5 });
  }
  insertSwarm(platform.db.db, {
    id: 'sw_rt_pg_active',
    botId: bot.id,
    coordinatorConversationId: dm,
    title: 'Current Active',
    goal: 'route pagination active',
    now: 1_850_000_050_000,
  });

  // Invalid cursor values return 400 invalid_cursor.
  for (const bad of ['not-valid-cursor', Buffer.from('{}').toString('base64url'), Buffer.from('{"c":1.5,"i":"x"}').toString('base64url'), Buffer.from('{"c":100,"i":""}').toString('base64url')]) {
    const badRes = await app.request(`/api/swarms?conversationId=${encodeURIComponent(dm)}&cursor=${encodeURIComponent(bad)}`);
    assert.equal(badRes.status, 400, `expected 400 for bad cursor ${bad}`);
    const badBody = (await badRes.json()) as { code?: string };
    assert.equal(badBody.code, 'invalid_cursor');
  }

  // Empty cursor query param is ignored like tasks route.
  const page1Res = await app.request(`/api/swarms?conversationId=${encodeURIComponent(dm)}&limit=50&cursor=`);
  assert.equal(page1Res.status, 200);
  const page1 = (await page1Res.json()) as {
    swarms: Array<{ id: string; status: string }>;
    nextCursor: string | null;
    counts: { total: number; active: number; archived: number };
  };
  assert.equal(page1.swarms.length, 50);
  assert.equal(page1.swarms[0]!.id, 'sw_rt_pg_active');
  assert.ok(page1.nextCursor);
  assert.deepEqual(page1.counts, { total: 56, active: 1, archived: 55 });

  // Page 2 returns remaining 6 rows and nextCursor=null.
  const page2Res = await app.request(
    `/api/swarms?conversationId=${encodeURIComponent(dm)}&limit=50&cursor=${encodeURIComponent(page1.nextCursor!)}`,
  );
  assert.equal(page2Res.status, 200);
  const page2 = (await page2Res.json()) as {
    swarms: Array<{ id: string; status: string }>;
    nextCursor: string | null;
    counts: { total: number; active: number; archived: number };
  };
  assert.equal(page2.swarms.length, 6);
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(page2.counts, { total: 56, active: 1, archived: 55 });

  const combinedIds = [...page1.swarms, ...page2.swarms].map((s) => s.id);
  assert.equal(combinedIds.length, 56);
  assert.equal(new Set(combinedIds).size, 56);

  // Status filter works together with cursor pagination while counts remain scope-wide.
  const termRes = await app.request(`/api/swarms?conversationId=${encodeURIComponent(dm)}&status=completed,cancelled&limit=20`);
  assert.equal(termRes.status, 200);
  const term = (await termRes.json()) as {
    swarms: Array<{ id: string; status: string }>;
    nextCursor: string | null;
    counts: { total: number; active: number; archived: number };
  };
  assert.equal(term.swarms.length, 20);
  assert.ok(term.nextCursor);
  assert.ok(term.swarms.every((s) => s.status === 'completed' || s.status === 'cancelled'));
  assert.deepEqual(term.counts, { total: 56, active: 1, archived: 55 });
});

test('pi-schema validation rejects invalid field types while preserving empty fallbacks and domain errors', async () => {
  // Invalid create body types -> 400 bad_request.
  const badCreate = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: 123, conversationId: dmA, goal: 'bad type' }),
  });
  assert.equal(badCreate.status, 400);
  const badCreateBody = (await badCreate.json()) as { code?: string };
  assert.equal(badCreateBody.code, 'bad_request');

  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: botA.id, conversationId: dmA, goal: 'schema validation test' }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string };
  await platform.swarms.addMembers({ swarmId: created.id, name: 'worker', brief: 'check schema' });

  // Invalid message field types -> 400 bad_request.
  const badMentions = await app.request(`/api/swarms/${created.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'hi', mentions: [123] }),
  });
  assert.equal(badMentions.status, 400);

  // `verdict` / `reviewed` stay opt(unknown()) so SwarmService emits its exact domain validation error.
  const badVerdict = await app.request(`/api/swarms/${created.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'verdict check', verdict: 12345 }),
  });
  assert.equal(badVerdict.status, 400);
  const badVerdictBody = (await badVerdict.json()) as { error?: string; code?: string };
  assert.notEqual(badVerdictBody.code, 'bad_request', 'verdict should reach SwarmService instead of failing schema');
  assert.ok(badVerdictBody.error);

  // Invalid resume / close / kill / model patch types -> 400 bad_request.
  const badResume = await app.request(`/api/swarms/${created.id}/resume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resetBudget: 'yes' }),
  });
  assert.equal(badResume.status, 400);

  const badClose = await app.request(`/api/swarms/${created.id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 42 }),
  });
  assert.equal(badClose.status, 400);

  const badKill = await app.request(`/api/swarms/${created.id}/members/worker/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 99 }),
  });
  assert.equal(badKill.status, 400);

  const badPatch = await app.request(`/api/swarms/${created.id}/members/worker/model`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wake: 'true' }),
  });
  assert.equal(badPatch.status, 400);

  // Empty bodies on /resume, /kill, /close still fall back cleanly to {}.
  await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });
  const emptyResume = await app.request(`/api/swarms/${created.id}/resume`, { method: 'POST' });
  assert.equal(emptyResume.status, 200);
  const emptyKill = await app.request(`/api/swarms/${created.id}/members/worker/kill`, { method: 'POST' });
  assert.equal(emptyKill.status, 200);
  const emptyClose = await app.request(`/api/swarms/${created.id}/close`, { method: 'POST' });
  assert.equal(emptyClose.status, 200);
});

test('pi-schema accepts null for optional swarm fields, rejects numeric strings, and returns 400 on malformed JSON', async () => {
  const bot = platform.store.createBot({ name: 'SwarmRouteNullBot', model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  // Numeric strings remain rejected with 400.
  const badMaxMembers = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: bot.id, conversationId: dm, goal: 'bad num str', maxMembers: '5' }),
  });
  assert.equal(badMaxMembers.status, 400);

  // Optional fields passed as null behave like omitted defaults.
  const createdRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: bot.id,
      conversationId: dm,
      goal: 'null optional fields',
      title: null,
      workDir: null,
      maxMembers: null,
      maxConcurrent: null,
      maxBoardMessages: null,
      maxAutoWakes: null,
      maxDepth: null,
      maxChildrenPerMember: null,
      deadlineMin: null,
    }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { id: string; maxDepth: number; maxChildrenPerMember: number };
  assert.equal(created.maxDepth, 2);
  assert.equal(created.maxChildrenPerMember, 6);
  await platform.swarms.addMembers({ swarmId: created.id, name: 'worker', brief: 'null test' });

  // Message route accepts null optional fields (body: null behaves like empty string -> domain error, not bad_request).
  const msgNullBody = await app.request(`/api/swarms/${created.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: null, mentions: null, urgent: null, autoResume: null }),
  });
  assert.equal(msgNullBody.status, 400);
  const msgNullBodyJson = (await msgNullBody.json()) as { code?: string };
  assert.notEqual(msgNullBodyJson.code, 'bad_request');

  const msgOk = await app.request(`/api/swarms/${created.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'hello with nulls', mentions: null, urgent: null, autoResume: null }),
  });
  assert.equal(msgOk.status, 200);

  await app.request(`/api/swarms/${created.id}/pause`, { method: 'POST' });

  // Malformed (non-empty invalid) JSON on /resume, /close, /kill intentionally returns 400.
  for (const url of [
    `/api/swarms/${created.id}/resume`,
    `/api/swarms/${created.id}/members/worker/kill`,
    `/api/swarms/${created.id}/close`,
  ]) {
    const malformed = await app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(malformed.status, 400, `expected 400 for malformed JSON on ${url}`);
  }

  // Numeric string on /resume stays 400.
  const badExtend = await app.request(`/api/swarms/${created.id}/resume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ extendDeadlineMin: '10' }),
  });
  assert.equal(badExtend.status, 400);

  // Null optional fields on /members/:name/model, /resume, /members/:name/kill, /close behave like omitted defaults.
  const patchNull = await app.request(`/api/swarms/${created.id}/members/worker/model`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: null, thinkingLevel: null, wake: null }),
  });
  assert.notEqual(((await patchNull.json()) as { code?: string }).code, 'bad_request');

  const resumeNull = await app.request(`/api/swarms/${created.id}/resume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resetBudget: null, extendDeadlineMin: null }),
  });
  assert.equal(resumeNull.status, 200);

  const killNull = await app.request(`/api/swarms/${created.id}/members/worker/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: null }),
  });
  assert.equal(killNull.status, 200);

  const closeNull = await app.request(`/api/swarms/${created.id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: null, summary: null }),
  });
  assert.equal(closeNull.status, 200);
});
