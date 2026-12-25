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

async function waitForAsync<T>(fn: () => Promise<T | undefined>, label: string, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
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
  assert.equal(w1Wakes()[0]?.status, 'done', `first wake error: ${w1Wakes()[0]?.error}`);
  for (const row of w1Wakes()) {
    assert.ok(
      row.status === 'done' || (row.status === 'cancelled' && row.error === '已被本轮投递覆盖'),
      `unexpected wake ${row.id}: status=${row.status} error=${row.error}`,
    );
  }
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

test('e2e ACP 协调者决定卡回答：唤醒工作会话并写 app.work-answer，冲突回答 409，投递失败回滚', async () => {
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');
  const acpBot = platform.store.createBot({ name: 'E2eAcpCoordAnswer', model, acpAgentId: 'fake-acp-agent' });
  const dm = String((await platform.ensureDmThread(acpBot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: dm,
    goal: 'e2e coordinator answer',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({ swarmId, name: 'probe', brief: 'native probe' });
  assert.equal(added.ok, true, added.message);

  const post = await platform.swarms.postMessage({
    swarmId,
    author: 'probe',
    body: 'CALL_MCP:report_to_user:{"kind":"decision","text":"是否发布 v3？","options":[{"label":"发布"},{"label":"暂缓"}]}',
    mentions: ['coordinator'],
  });
  assert.equal(post.ok, true, post.message);

  const workCid = await waitFor(
    () => platform.swarms.getSwarm(swarmId)?.coordinatorWorkConversationId || undefined,
    'coordinator work conversation',
  );
  const workConv = await platform.harnessInstance.conversation(conversationIdOf(workCid), ctx);
  assert.ok(workConv);
  const dmConv = await platform.harnessInstance.conversation(conversationIdOf(dm), ctx);
  assert.ok(dmConv);

  const decisionEntry = await waitForAsync(async () => {
    const page = await dmConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
    return page.items.find(
      (e: any) =>
        e.kind === 'app.work-progress' &&
        e.data?.kind === 'decision' &&
        e.data?.workId === `swcoord:${swarmId}`,
    );
  }, 'swcoord decision card in DM');
  const progressId = String(decisionEntry.id);
  const workId = `swcoord:${swarmId}`;

  await waitFor(
    () => {
      const rows = wakeRows(swarmId).filter((r) => r.member_name === 'coordinator');
      return rows.length > 0 && rows.every((r) => r.status === 'done') ? true : undefined;
    },
    `coordinator wake terminal (${JSON.stringify(wakeRows(swarmId))})`,
  );
  const beforeReplies = await waitForAsync(async () => {
    const page = await workConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
    const count = page.items.filter((e: any) => e.kind === 'app.acp-reply').length;
    return count > 0 ? count : undefined;
  }, 'initial ACP reply');

  // 回答决定卡：ACP 会话不消费 durable input，必须经 ACP 队列唤醒工作会话并写 app.work-answer。
  const answered = await platform.answerWorkDecision({ workId, progressId, optionId: 'o1' });
  assert.equal(answered.status, 200);
  assert.equal((answered.body.answer as any)?.optionId, 'o1');
  assert.equal((platform.db.getWorkDecision(progressId)?.answer as any)?.optionId, 'o1');

  const workAnswer = await waitForAsync(async () => {
    const page = await workConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
    return page.items.find((e: any) => e.kind === 'app.work-answer' && e.data?.progressId === progressId);
  }, 'app.work-answer in coordinator work conversation');
  assert.equal((workAnswer.data as any).workId, workId);
  assert.equal((workAnswer.data as any).optionId, 'o1');

  const replyText = await waitForAsync(async () => {
    const page = await workConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
    const replies = page.items.filter((e: any) => e.kind === 'app.acp-reply');
    if (replies.length <= beforeReplies) return undefined;
    return replies
      .slice(beforeReplies)
      .map((e: any) => String(e.data?.text ?? ''))
      .join('\n');
  }, 'new ACP reply after decision answer');
  assert.match(replyText, /用户选择了「发布」/);

  // 已答卡片：相同回答幂等 200，不同回答 409 且不改写已有答案。
  const replay = await platform.answerWorkDecision({ workId, progressId, optionId: 'o1' });
  assert.equal(replay.status, 200);
  const conflict = await platform.answerWorkDecision({ workId, progressId, optionId: 'o2' });
  assert.equal(conflict.status, 409);
  assert.equal((platform.db.getWorkDecision(progressId)?.answer as any)?.optionId, 'o1');

  // 投递失败回滚：ACP 投递抛错时清掉 answer，避免「卡已答但没送出」。
  const submitted = await dmConv!.submit(
    {
      type: 'write',
      entry: {
        kind: 'app.work-progress',
        data: {
          workId,
          kind: 'decision',
          text: '回滚用决定卡',
          options: [
            { id: 'o1', label: '发布' },
            { id: 'o2', label: '暂缓' },
          ],
          at: Date.now(),
        },
      },
    },
    ctx,
  );
  const settled = await submitted.wait(ctx);
  const rollbackId = String((settled as { entry?: unknown }).entry ?? submitted.id);
  platform.db.insertWorkDecision({
    progressId: rollbackId,
    workId,
    parentConversationId: dm,
    askerConversationId: workCid,
    createdAt: Date.now(),
  });
  const { WorkDecisions } = await import('../src/runtime/work-decisions.js');
  let capturedSessionKind: string | undefined;
  let capturedModelPrompt: string | undefined;
  const wd = new WorkDecisions({
    db: platform.db,
    events: platform.events,
    harness: () => platform.harnessInstance,
    entryOf: async (conv, eid) => {
      const page = await conv.entries({ order: 'descending' }, 200, undefined, ctx);
      return page.items.find((e: any) => String(e.id) === eid) as any;
    },
    swarmStatusOf: () => 'running',
    whoIs: (cid) => platform.whoIs(cid),
    deliverAcpWorkAnswer: async (input) => {
      capturedSessionKind = input.sessionKind;
      capturedModelPrompt = input.modelPrompt;
      throw new Error('acp unavailable');
    },
  });
  const rollback = await wd.answerWorkDecision({ workId, progressId: rollbackId, optionId: 'o1' });
  assert.equal(capturedSessionKind, 'swarm_coordinator');
  assert.match(capturedModelPrompt ?? '', /用户选择了「发布」/);
  assert.equal(rollback.status, 500);
  assert.equal(rollback.body.error, '没送出');
  assert.equal(platform.db.getWorkDecision(rollbackId)?.answer, undefined);
  const rollbackEntries = await workConv!.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.equal(
    rollbackEntries.items.some((e: any) => e.kind === 'app.work-answer' && e.data?.progressId === rollbackId),
    false,
    '投递失败不应留下 app.work-answer',
  );
});

test('e2e ACP 协调者暂停：真实 in-flight ACP 回合被 pause 中止', async () => {
  const acpBot = platform.store.createBot({ name: 'E2eAcpCoordPause', model, acpAgentId: 'fake-acp-agent' });
  const dm = String((await platform.ensureDmThread(acpBot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: dm,
    goal: 'e2e coordinator pause abort',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({ swarmId, name: 'probe', brief: 'native probe' });
  assert.equal(added.ok, true, added.message);

  const post = await platform.swarms.postMessage({
    swarmId,
    author: 'probe',
    body: 'SLEEP_FOR_CANCEL',
    mentions: ['coordinator'],
  });
  assert.equal(post.ok, true, post.message);

  const workCid = await waitFor(
    () => platform.swarms.getSwarm(swarmId)?.coordinatorWorkConversationId || undefined,
    'coordinator work conversation',
  );
  await waitForAsync(async () => {
    const live = await platform.liveState(workCid);
    return live.running ? true : undefined;
  }, 'coordinator ACP turn running');

  const paused = await platform.swarms.pauseSwarm(swarmId, 'test pause');
  assert.equal(paused.ok, true, paused.message);
  await waitForAsync(async () => {
    const live = await platform.liveState(workCid);
    return live.running ? undefined : true;
  }, 'coordinator ACP run stopped after pause', 10_000);

  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'paused');
  const wakes = wakeRows(swarmId).filter((row) => row.member_name === 'coordinator');
  assert.ok(wakes.length > 0);
  for (const row of wakes) assert.equal(row.status, 'cancelled', `wake ${row.id}: ${row.error}`);
});
