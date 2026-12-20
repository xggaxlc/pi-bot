import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-acp-e2e-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { getSwarmWakeRow, listSwarmMessageRows } = await import('../src/db/swarms.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');

const ctx = (await import('@earendil-works/chord/context')).BACKGROUND_CONTEXT;
const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');
saveAcpConfig({
  acpAgents: {
    'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
  },
});
await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function wakeRows(swarmId: string): Array<{ id: string; member_name: string; status: string; error: string }> {
  return platform.db.db
    .prepare('SELECT id, member_name, status, error FROM swarm_wakes WHERE swarm_id = ? ORDER BY created_at, id')
    .all(swarmId) as Array<{ id: string; member_name: string; status: string; error: string }>;
}

test('e2e ACP 成员：协调者发板面消息触发成员 wake → ACP 回合跑通并调 swarm_post', async () => {
  const bot = platform.store.createBot({ name: 'E2eOwner', model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: 'e2e member acp',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({
    swarmId,
    name: 'w1',
    brief: 'do e2e work',
    acpAgentId: 'fake-acp-agent',
  });
  assert.equal(added.ok, true, added.message);

  const post = await platform.swarms.postMessage({
    swarmId,
    author: 'coordinator',
    body: '@w1 CALL_MCP:swarm_post:{"body":"ACP 成员发帖成功"}',
  });
  assert.equal(post.ok, true, post.message);

  const fromMember = await waitFor(
    () => listSwarmMessageRows(platform.db.db, swarmId, { limit: 50 }).find((m) => m.author === 'w1' && m.body.includes('ACP 成员发帖成功')),
    `w1 board post (${JSON.stringify(wakeRows(swarmId))})`,
  );
  const w1Wakes = () => wakeRows(swarmId).filter((r) => r.member_name === 'w1');
  await waitFor(
    () => w1Wakes().every((r) => r.status !== 'queued' && r.status !== 'running') || undefined,
    `w1 wakes terminal (${JSON.stringify(wakeRows(swarmId))})`,
  );
  assert.ok(fromMember);
  for (const row of w1Wakes()) assert.equal(row.status, 'done', `wake ${row.id} error: ${row.error}`);
  const detail = platform.swarms.getSwarm(swarmId)!;
  const member = detail.members.find((m) => m.name === 'w1')!;
  assert.equal(member.state, 'waiting');
  assert.equal(getSwarmWakeRow(platform.db.db, w1Wakes()[0]!.id)?.status, 'done');
});

test('e2e ACP 协调者：走独立工作会话（app.swarm-wake 不进 DM），swarm_post/decision 决定卡可用，非 decision 与 create 被拒', async () => {
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');
  const acpBot = platform.store.createBot({ name: 'E2eAcpCoord', model, acpAgentId: 'fake-acp-agent' });
  const dm = String((await platform.ensureDmThread(acpBot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: dm,
    goal: 'e2e coordinator acp',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  // 加一个原生成员用于占位（不会 wake）：用它作为发帖作者 @coordinator。
  const added = await platform.swarms.addMembers({ swarmId, name: 'probe', brief: 'native probe' });
  assert.equal(added.ok, true, added.message);
  const body = [
    'CALL_MCP:swarm_post:{"body":"ACP 协调者回帖成功"}',
    'CALL_MCP:report_to_user:{"kind":"decision","text":"是否发布 v2？","options":[{"label":"发布"},{"label":"暂缓"}]}',
    'CALL_MCP:report_to_user:{"kind":"progress","text":"不应写入主对话的进度"}',
    'CALL_MCP:swarm:{"action":"create","goal":"should be refused"}',
  ].join('\n');
  const post = await platform.swarms.postMessage({
    swarmId,
    author: 'probe',
    body,
    mentions: ['coordinator'],
  });
  assert.equal(post.ok, true, post.message);

  const fromCoord = await waitFor(
    () => listSwarmMessageRows(platform.db.db, swarmId, { limit: 50 }).find((m) => m.author === 'coordinator' && m.body.includes('ACP 协调者回帖成功')),
    `coordinator board post (${JSON.stringify(wakeRows(swarmId))})`,
  );
  const coordWakes = () => wakeRows(swarmId).filter((r) => r.member_name === 'coordinator');
  await waitFor(
    () => coordWakes().every((r) => r.status !== 'queued' && r.status !== 'running') || undefined,
    `coord wakes terminal (${JSON.stringify(wakeRows(swarmId))})`,
  );
  assert.ok(fromCoord);
  for (const row of coordWakes()) assert.equal(row.status, 'done', `wake ${row.id} error: ${row.error}`);

  // 工作会话已懒创建，app.swarm-wake 落在工作会话而不是 DM。
  const workCid = platform.swarms.getSwarm(swarmId)!.coordinatorWorkConversationId ?? '';
  assert.ok(workCid, 'ACP 协调者应懒建 coordinatorWorkConversationId');
  assert.notEqual(workCid, dm);
  const workConv = await platform.harnessInstance.conversation(conversationIdOf(workCid), ctx);
  const workEntries = await workConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.ok(workEntries.items.some((e: any) => e.kind === 'app.swarm-wake'), '工作会话里应有 app.swarm-wake');

  // 协调者 reply 回显里验证非 decision report_to_user 与 create 都被拒绝。
  const replyText = workEntries.items
    .filter((e: any) => e.kind === 'app.acp-reply')
    .map((e: any) => String(e.data?.text ?? ''))
    .join('\n');
  assert.match(replyText, /MCP_RESULT\[swarm\]=.*"isError":true/);
  assert.match(replyText, /create 只能在用户主对话中发起/);
  assert.match(replyText, /MCP_RESULT\[report_to_user\]=.*"isError":true/);
  assert.match(replyText, /只用于 kind: \\"decision\\"/);

  // DM 里没有 app.swarm-wake、没有 progress 卡片，但有 swcoord:<swarmId> 的 decision 决定卡。
  const dmConv = await platform.harnessInstance.conversation(conversationIdOf(dm), ctx);
  const dmEntries = await dmConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.equal(dmEntries.items.some((e: any) => e.kind === 'app.swarm-wake'), false, 'DM 不应再收到 app.swarm-wake');
  const progressEntries = dmEntries.items.filter((e: any) => e.kind === 'app.work-progress');
  assert.equal(
    progressEntries.some((e: any) => e.data?.kind === 'progress' && String(e.data?.text ?? '').includes('不应写入')),
    false,
    '非 decision report_to_user 不应落入 DM',
  );
  const decisionEntry = progressEntries.find(
    (e: any) => e.data?.kind === 'decision' && e.data?.workId === `swcoord:${swarmId}`,
  );
  assert.ok(decisionEntry, `DM 应挂出 swcoord:${swarmId} 决定卡`);
  assert.equal(platform.swarms.listSwarms({ botId: acpBot.id }).length, 1, 'create 被拒后不应新增第二个 Swarm');
});
