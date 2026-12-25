/**
 * 决定卡「用户直接用文字回复了」这条关闭路径（D239）。
 *
 * 报的实锤：Bot 挂了选项卡片，用户没点卡片，直接在对话框里把话说了（PM 读完文字照做），界面却还挂着
 * 「待你选择」和输入框上方的常驻条。根因是 `work_decisions` 的状态机只认「点选」与「工作结束」，
 * 用户发普通消息完全不参与判断。
 *
 * 这里锁死边界（不只是「能关掉」）：
 * 1. 用户消息写成功之后，**该会话**里还 open 的卡全部 `answered_by_text`，投影带得出去；
 * 2. 同一会话多张卡全关（不是只关最后一张）；
 * 3. **别的会话**的卡一动不动；
 * 4. 点选回答照旧写 `answer`，点过之后再发消息也不会把答案改成「文字回复」；
 * 5. 系统注入（别的 Bot 发来的消息、审批恢复）**不会**误关；
 * 6. 只发附件、不发文字也算一条用户消息。
 *
 * 用 `app.request`（真路由）而不是直接调 service：要证明的就是「只有这条路由触发」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';
import type { PlatformEvent } from '../src/runtime/events.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-decision-by-text-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 每个用例自己一对 Bot + 各自的 dm，互不串味。 */
async function freshBots(tag: string) {
  const owner = platform.store.createBot({ name: `OWNER-${tag}`, model: noModel });
  const other = platform.store.createBot({ name: `OTHER-${tag}`, model: noModel });
  return {
    owner,
    other,
    ownerDm: String((await platform.ensureDmThread(owner.id)).id),
    otherDm: String((await platform.ensureDmThread(other.id)).id),
  };
}

/** 挂一张真的决定卡（走 `report_to_user`，与生产同一条写入路径）。 */
async function postCard(botId: string, conversationId: string, text: string): Promise<string> {
  const created = await platform.reportToUser(
    {
      fromBotId: botId,
      conversationId,
      text,
      kind: 'decision',
      options: [{ label: '蓝绿发布' }, { label: '停机更新' }],
    },
    { now: Date.now() },
  );
  assert.equal(created.ok, true, created.message);
  assert.ok(created.progressId, '决定卡写出了一个 progressId');
  return created.progressId;
}

/** 用户自己发一条消息（前端走的就是这条路由）。 */
function postUserMessage(botId: string, body: Record<string, unknown>) {
  return app.request(`/api/bots/${botId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postDecision(workId: string, progressId: string, body: unknown) {
  return app.request(`/api/work/${encodeURIComponent(workId)}/decisions/${encodeURIComponent(progressId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function cardOf(conversationId: string, progressId: string) {
  const entries = await platform.transcript(conversationId, 200);
  return entries.find((entry) => entry.id === progressId);
}

test('用户消息已提交后关卡失败也返回发送成功', async (t) => {
  const { owner } = await freshBots('POST-COMMIT');
  t.mock.method(platform as unknown as { closeDecisionsAnsweredByText: (cid: string) => unknown }, 'closeDecisionsAnsweredByText', () => { throw new Error('close failed'); });
  const response = await postUserMessage(owner.id, { text: 'accepted' });
  assert.equal(response.status, 200);
  const result = await response.json() as { submissionId?: string };
  assert.ok(result.submissionId);
});

test('用户发消息后：该会话的卡变成「已用文字回复」，投影带得出去，SSE 广播一次', async () => {
  const { owner, ownerDm } = await freshBots('BASIC');
  const events: PlatformEvent[] = [];
  const unsub = platform.events.subscribe((event) => events.push(event));
  try {
    const progressId = await postCard(owner.id, ownerDm, '发布说明现在就发，还是等评审回来？');
    assert.equal((await cardOf(ownerDm, progressId))?.closedReason, undefined, '挂出来是可答的');

    const response = await postUserMessage(owner.id, { text: '做成全局设置、模型默认全局默认模型、思考等级默认中' });
    assert.equal(response.status, 200);

    // 卡关掉了：行上、投影上都是 answered_by_text
    assert.equal(platform.decisionOf(progressId)?.closedReason, 'answered_by_text');
    const card = await cardOf(ownerDm, progressId);
    assert.equal(card?.closedReason, 'answered_by_text', 'transcript 里那张卡说得出为什么关了');
    assert.equal(card?.answeredWith, undefined, '文字回复不是结构化答案，不伪造 answer');

    // 用户那条消息真的落库了（关闭是「消息写成功之后」的事）
    const userEntries = (await platform.transcript(ownerDm, 200)).filter((entry) => entry.role === 'user');
    assert.equal(userEntries.at(-1)?.text, '做成全局设置、模型默认全局默认模型、思考等级默认中');

    // SSE：让别的标签页/设备一起收起底部条
    const resolved = events.filter(
      (event): event is Extract<PlatformEvent, { type: 'decision_resolved' }> =>
        event.type === 'decision_resolved' && event.data.progressId === progressId,
    );
    assert.equal(resolved.length, 1);
    assert.deepEqual(resolved[0].data, {
      conversationId: ownerDm,
      workId: `dm:${ownerDm}`,
      progressId,
      closedReason: 'answered_by_text',
    });

    // 关掉之后再点卡片：409 说清原因（不是「已经回答过」）
    const late = await postDecision(`dm:${ownerDm}`, progressId, { optionId: 'o1' });
    assert.equal(late.status, 409);
    assert.deepEqual(await late.json(), { error: '已关闭', closedReason: 'answered_by_text' });
  } finally {
    unsub();
  }
});

test('同一会话多张卡：一次用户消息把它们全关掉', async () => {
  const { owner, ownerDm } = await freshBots('MULTI');
  const first = await postCard(owner.id, ownerDm, '先定发布方式');
  // 第二张卡属于另一项工作（`report_to_user` 在同一 dm 上只会有一张 `dm:` 卡，新卡会把旧卡 supersede），
  // 这里直接落一行不同 work_id 的卡来模拟「同一个会话里挂着两项工作的卡」。
  const second = 'decision-multi-2';
  platform.db.insertWorkDecision({
    progressId: second,
    workId: 'task-multi-2',
    parentConversationId: ownerDm,
    askerConversationId: ownerDm,
    createdAt: Date.now(),
  });

  assert.equal((await postUserMessage(owner.id, { text: '两个都按你说的来' })).status, 200);

  assert.equal(platform.decisionOf(first)?.closedReason, 'answered_by_text');
  assert.equal(platform.decisionOf(second)?.closedReason, 'answered_by_text');
});

test('别的会话的卡不受影响', async () => {
  const { owner, other, ownerDm, otherDm } = await freshBots('SCOPE');
  const ownerCard = await postCard(owner.id, ownerDm, 'OWNER 的决定');
  const otherCard = await postCard(other.id, otherDm, 'OTHER 的决定');

  assert.equal((await postUserMessage(owner.id, { text: 'OWNER 这边答复' })).status, 200);

  assert.equal(platform.decisionOf(ownerCard)?.closedReason, 'answered_by_text');
  assert.equal(platform.decisionOf(otherCard)?.closedReason, undefined, '另一个会话的卡还等着人答');
});

test('点选回答照旧写 answer；之后再发消息也不会把答案改成「文字回复」', async () => {
  const { owner, ownerDm } = await freshBots('ANSWER');
  const progressId = await postCard(owner.id, ownerDm, '就这一项：发不发？');

  const answered = await postDecision(`dm:${ownerDm}`, progressId, { optionId: 'o1' });
  assert.equal(answered.status, 200);

  assert.equal((await postUserMessage(owner.id, { text: '另外，明天那个也一起做' })).status, 200);

  const decision = platform.decisionOf(progressId);
  assert.equal(decision?.closedReason, undefined, '答过的卡不会被标成文字回复');
  assert.equal(decision?.answeredWith?.optionId, 'o1', '答案还在（答案才是记录）');
});

test('系统注入不关门：别的 Bot 的消息、审批恢复都不算用户回复', async () => {
  const { owner, other, ownerDm } = await freshBots('SYSTEM');
  const progressId = await postCard(owner.id, ownerDm, '等你一句话');

  // 1. 别的 Bot 发来的消息（`send_message` 写进 owner 的 dm，走的是 submit 而不是发消息路由）
  const sent = await platform.sendBotMessage({ fromBotId: other.id, toBotId: owner.id, text: '我这边先跑着', mode: 'followUp' });
  assert.equal(sent.ok, true, sent.message);

  // 2. 审批恢复（`app.approval-resume`）也是系统注入，直接按审批服务的写法 submit 一条
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(ownerDm), ctx);
  assert.ok(conversation);
  await conversation.submit(
    {
      type: 'input',
      requestId: 'approval:test-1',
      whenBusy: 'followUp',
      content: '审批结果：允许。继续。',
      entry: {
        kind: 'app.approval-resume',
        data: { approvalIds: ['test-1'], decisions: [{ id: 'test-1', tool: 'bash', capability: 'shell.exec', status: 'allowed' }], at: Date.now() },
      },
    },
    ctx,
  );

  assert.equal(platform.decisionOf(progressId)?.closedReason, undefined, '系统注入的输入不关决定卡');
});

test('只发附件、不发文字也算一条用户消息', async () => {
  const { owner, ownerDm } = await freshBots('FILES');
  const progressId = await postCard(owner.id, ownerDm, '附件里是方案，选哪个？');

  const stageRes = await app.request(`/api/bots/${owner.id}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('plan.txt'),
      'x-upload-mime': 'text/plain',
    },
    body: Buffer.from('方案 A：蓝绿发布\n方案 B：停机更新\n', 'utf8'),
  });
  assert.equal(stageRes.status, 200);
  const { stageId } = (await stageRes.json()) as { stageId: string };

  const response = await app.request(`/api/bots/${owner.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '', stagedUploads: [stageId] }),
  });
  assert.equal(response.status, 200);

  assert.equal(platform.decisionOf(progressId)?.closedReason, 'answered_by_text');
});
