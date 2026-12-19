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
  // Reject ACP bot.
  const acpRes = await app.request('/api/swarms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId: acpBot.id, conversationId: acpDm, goal: 'nope' }),
  });
  assert.equal(acpRes.status, 400);
  const acpBody = (await acpRes.json()) as { code?: string };
  assert.equal(acpBody.code, 'acp_unsupported');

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

test('GET /api/settings exposes all 5 swarm.* specs under group swarm', async () => {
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
      { key: 'swarm.maxMembers', default: 32, overridable: true },
      { key: 'swarm.maxConcurrent', default: 6, overridable: true },
      { key: 'swarm.maxAutoWakes', default: 80, overridable: true },
      { key: 'swarm.maxBoardMessages', default: 240, overridable: true },
      { key: 'swarm.deadlineMin', default: 180, overridable: true },
    ],
  );
  assert.equal(body.values['swarm.maxMembers'], 32);
  assert.equal(body.values['swarm.maxConcurrent'], 6);
});
