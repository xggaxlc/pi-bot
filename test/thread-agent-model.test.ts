/**
 * `PATCH /api/threads/:conversationId/agent` —— 聊天窗口底部切换模型 / 思考深度的后端那条路。
 *
 * 现场（用户报的）：底部选了个新模型，下一轮跑的还是旧模型。原因是切换只 `PATCH /api/bots/:id`（改 Bot 默认），
 * 而这一轮真正跑的是会话自己的 `pi.agent.model`。这条路由把「这个会话跑什么」写下来，并且回执**实际写进去的**
 * 值（思考档按新模型重钳）。
 *
 * 五条判据：
 * ① 写成功 → `pi.agent.model` / `app.thread.model` / `liveState.model` 三处**都**变，回执就是那个模型；
 * ② 换到档位更少的模型时档位被重钳（`high` → `off`），回执照钳后的值 —— 不能让 `pi.agent` 里留一个模型不支持的档；
 * ③ 目录里没有的模型 → 400 `invalid_model`，而且**一个字节都没写**（写进去之后每一轮都报错，比不切更糟）；
 * ④ 任务会话（`kind: 'task'`）→ 400 `not_dm_thread`，模型不动：工单身份的一部分不从聊天窗口改；
 * ⑤ 空 body → 400；会话 id 不是正整数 → 400；会话不存在 → 404。
 *
 * 负对照（已实跑）：把 `thread.kind !== 'dm'` 那个判断注释掉，④ 立刻变红（task 会话被改成 200）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc } from '@earendil-works/pi-durable';
// 模型目录来自仓库夹具：不能靠跑测试那台机器的 `~/.pi/agent/models.json`。
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-thread-agent-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const ctx = BACKGROUND_CONTEXT;
const REASONING = { provider: 'pi-test', modelId: 'test-reasoning' };
const PLAIN = { provider: 'pi-test', modelId: 'test-plain' };
const CATALOG = { provider: 'pi-test', modelId: 'test-catalog-levels' };

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const patchAgent = (conversationId: string, body: unknown) =>
  app.request(`http://localhost/api/threads/${conversationId}/agent`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const agentOf = (conversationId: string) =>
  platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), ctx);
const threadDocOf = (conversationId: string) =>
  platform.harnessInstance.snapshot(AppThread, conversationIdOf(conversationId), ctx);

const pick = (model: { provider: string; modelId: string }) => ({ model: { provider: model.provider, modelId: model.modelId } });

/** 每个用例一只新 Bot + 新 dm，互不干扰（`pi.agent` 是会话级的，共用会话会互相踩）。 */
async function newDm(name: string, model = CATALOG, thinkingLevel: string | undefined = 'high') {
  const bot = platform.store.createBot({ name, model, ...(thinkingLevel ? { thinkingLevel } : {}) });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { bot, dm };
}

test('DM 切模型：pi.agent / app.thread / liveState 一起变，回执是实际值', async () => {
  const { dm } = await newDm('切模型 A');
  assert.deepEqual((await agentOf(dm))?.model, CATALOG, '前提：会话生在 Bot 的主模型上');

  const res = await patchAgent(dm, pick(PLAIN));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; model?: unknown; thinkingLevel?: unknown };
  assert.equal(body.ok, true);
  assert.deepEqual(body.model, PLAIN, '回执是这次真正写进去的模型');

  // 三处必须一致：`pi.agent` 是这一轮真跑的，`app.thread` 是 `refreshMemory()` 的权威（少写它，下一次冻结就会改回去），
  // `liveState.model` 是界面底部读的那一个。
  assert.deepEqual((await agentOf(dm))?.model, PLAIN);
  assert.deepEqual((await threadDocOf(dm))?.model, PLAIN);
  assert.deepEqual((await platform.liveState(dm)).model, PLAIN);

  // 换到只支持 `off` 的模型：档位被重钳，`pi.agent` 里不留 `high`。
  assert.equal(body.thinkingLevel, 'off', '不分档的模型只有 off');
  assert.equal((await agentOf(dm))?.thinkingLevel, 'off');
  assert.equal((await threadDocOf(dm))?.thinkingLevel, 'off', '钳过的档要落盘，不然界面还得再推算一次');

  // 只带档位、不带模型：模型不动，档位写到这个模型支持的档。
  const levelOnly = await patchAgent(dm, { thinkingLevel: 'high' });
  assert.equal(levelOnly.status, 200);
  const levelBody = (await levelOnly.json()) as { model?: unknown; thinkingLevel?: unknown };
  assert.deepEqual(levelBody.model, undefined, '没传模型就不回执模型（回执只说这次写了什么）');
  assert.equal(levelBody.thinkingLevel, 'off', '这个模型仍然只支持 off');
  assert.deepEqual((await agentOf(dm))?.model, PLAIN, '模型没被顺手改掉');
});

test('换到档位更多的模型时保留请求档（重钳只在模型不支持时改值）', async () => {
  const { dm } = await newDm('切模型 B', REASONING, 'low');
  const res = await patchAgent(dm, { model: CATALOG, thinkingLevel: 'xhigh' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { model?: unknown; thinkingLevel?: unknown };
  assert.deepEqual(body.model, CATALOG);
  assert.equal(body.thinkingLevel, 'high', 'test-catalog-levels 到不了 xhigh，钳到它有的最强档');
  assert.equal((await agentOf(dm))?.thinkingLevel, body.thinkingLevel);
});

test('目录里没有的模型 → 400 invalid_model，一个字节都没写', async () => {
  const { dm } = await newDm('切模型 C');
  const before = await agentOf(dm);

  const res = await patchAgent(dm, { model: { provider: 'pi-test', modelId: 'no-such-model' } });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { code?: string }).code, 'invalid_model');

  const after = await agentOf(dm);
  assert.deepEqual(after?.model, before?.model, '非法模型不能落盘');
  assert.deepEqual((await threadDocOf(dm))?.model, undefined, '`app.thread` 也不能被写一个不存在的模型');
});

test('任务会话 → 400 not_dm_thread，模型不动', async () => {
  const { bot, dm } = await newDm('切模型 D');
  // 真实的任务会话由 `createTaskWorkerConversation` 开（要一条 live owner runtime task）；这里只验路由的
  // `kind` 守卫，所以把这条 dm 的两种「身份来源」都改成 task：文档（`threadService.thread` 之外的读路径）
  // 与 `thread_index`（路由查的那张表）。
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(dm));
    doc.kind = 'task';
    doc.taskId = 'test-task-1';
  }, ctx);
  platform.threadService.recordThread({
    conversationId: dm,
    botId: bot.id,
    kind: 'task',
    taskId: 'test-task-1',
    title: '任务会话',
    depth: 1,
    createdAt: Date.now(),
    archived: false,
  });
  const before = await agentOf(dm);

  const res = await patchAgent(dm, pick(PLAIN));
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { code?: string }).code, 'not_dm_thread');
  assert.deepEqual((await agentOf(dm))?.model, before?.model, '拒绝时不能顺手写了一半');
});

test('切过之后这一轮真用它：每轮开跑前的同步不会改回去，改 Bot 默认也不会', async () => {
  const { bot, dm } = await newDm('切模型 F');
  assert.equal((await patchAgent(dm, pick(PLAIN))).status, 200);

  // `ensureAgentChange` 是每一轮 run 开跑前的那次同步：它只以 `app.thread.model` 为准。少写那个 doc，
  // 这里就会把会话改回 Bot 默认（这正是「切了但下一轮还是旧模型」的另一半原因）。
  await platform.threadService.ensureAgentChange(dm);
  assert.deepEqual((await agentOf(dm))?.model, PLAIN, '开跑前的同步要保住会话的选择');

  // 改 Bot 默认（`PATCH /api/bots/:id` 之后会为每个会话跑一次 `refreshMemory()`）同样不能把会话改回去。
  const saved = platform.store.getBot(bot.id)!;
  platform.store.saveBot({ ...saved, model: CATALOG });
  await platform.refreshMemory(dm);
  assert.deepEqual((await agentOf(dm))?.model, PLAIN, '会话级切换必须黏住');
  assert.deepEqual((await platform.liveState(dm)).model, PLAIN, '底部读的也是它');
});

test('空 body / 非正整数 id / 不存在的会话', async () => {
  const { dm } = await newDm('切模型 E');

  const empty = await patchAgent(dm, {});
  assert.equal(empty.status, 400);
  assert.equal(((await empty.json()) as { code?: string }).code, 'empty_agent_patch');

  const badId = await patchAgent('abc', pick(PLAIN));
  assert.equal(badId.status, 400);
  assert.equal(((await badId.json()) as { code?: string }).code, 'invalid_conversation');

  const missing = await patchAgent('999999', pick(PLAIN));
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code?: string }).code, 'thread_not_found');
});
