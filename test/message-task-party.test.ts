/**
 * v0.40.64 审查：message_task 与 cancel_task 共用当事人校验。
 *
 * 只有派单方、执行方或人工控制台（source === 'user'）能往工单追加说明；第三方 Bot 一律拿到「没有任务 <id>」，
 * 不泄漏任务是否存在。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-message-task-party-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { isTaskParty } = await import('../src/runtime/work/task-party.js');
const { messageTask } = await import('../src/runtime/work/message.js');

const sender = platform.store.createBot({ name: '派单方' });
const worker = platform.store.createBot({ name: '执行方' });
const stranger = platform.store.createBot({ name: '第三方' });
for (const bot of [sender, worker, stranger]) {
  platform.store.saveBot({ ...bot, model: { provider: 'nope', modelId: 'nope' } });
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

let seq = 0;
async function seedTask(status: 'queued' | 'running' = 'running'): Promise<string> {
  seq += 1;
  const id = 't_party_' + seq;
  const dm = String((await platform.ensureDmThread(worker.id)).id);
  platform.db.upsertTask({
    id,
    title: '当事人校验',
    spec: '',
    priority: 'normal',
    status,
    fromBotId: sender.id,
    fromConversationId: String((await platform.ensureDmThread(sender.id)).id),
    toBotId: worker.id,
    conversationId: dm,
    runtimeTaskId: null,
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  } as Parameters<typeof platform.db.upsertTask>[0]);
  return id;
}

test('isTaskParty：派单方 / 执行方 / 人工控制台放行，第三方拒绝', () => {
  const task = { fromBotId: 'a', toBotId: 'b' };
  assert.equal(isTaskParty(task, { fromBotId: 'a' }), true);
  assert.equal(isTaskParty(task, { fromBotId: 'b' }), true);
  assert.equal(isTaskParty(task, { fromBotId: 'c' }), false);
  assert.equal(isTaskParty(task, { fromBotId: 'c', source: 'bot' }), false);
  assert.equal(isTaskParty(task, { fromBotId: 'c', source: 'user' }), true);
});

test('message_task：第三方 Bot 默认 interrupt 模式被拒，返回「没有任务」且不改任务', async () => {
  const id = await seedTask('running');
  const before = platform.db.getTask(id)!;
  const denied = await platform.messageTask({ taskId: id, text: '偷偷改需求', fromBotId: stranger.id });
  assert.equal(denied.ok, false);
  assert.equal(denied.message, '没有任务 ' + id);
  for (const mode of ['steer', 'followUp', 'interrupt'] as const) {
    const res = await platform.messageTask({ taskId: id, text: '插话', mode, fromBotId: stranger.id });
    assert.equal(res.ok, false, mode);
    assert.equal(res.message, '没有任务 ' + id, mode);
  }
  const missing = await platform.messageTask({ taskId: 't_party_missing', text: 'x', fromBotId: stranger.id });
  assert.equal(missing.message, '没有任务 t_party_missing', '与不存在的任务同一口径');
  assert.deepEqual(platform.db.getTask(id), before);
});

test('message_task：第三方拒绝不因空正文泄漏存在性；派单方 / 执行方 / 人工控制台不被误伤', async () => {
  const id = await seedTask('running');
  const emptyByStranger = await platform.messageTask({ taskId: id, text: ' ', fromBotId: stranger.id });
  assert.equal(emptyByStranger.message, '没有任务 ' + id);

  for (const fromBotId of [sender.id, worker.id]) {
    const res = await platform.messageTask({ taskId: id, text: ' ', fromBotId });
    assert.equal(res.ok, false);
    assert.equal(res.message, '内容不能为空', fromBotId + ' 是当事人，应进入正文校验');
  }
  const byUser = await platform.messageTask({ taskId: id, text: ' ', fromBotId: stranger.id, source: 'user' });
  assert.equal(byUser.message, '内容不能为空', '人工控制台放行');
});

test('cancel_task 仍与 message_task 同一当事人语义', async () => {
  const id = await seedTask('queued');
  const denied = await platform.cancelTask({ taskId: id, reason: 'x', fromBotId: stranger.id });
  assert.equal(denied.ok, false);
  assert.equal(denied.message, '没有任务 ' + id);
  assert.equal(platform.db.getTask(id)!.status, 'queued');
  const allowed = await platform.cancelTask({ taskId: id, reason: '收回', fromBotId: sender.id });
  assert.equal(allowed.ok, true, allowed.message);
});

test('message_task: ACP deliverAcpTaskMessage 返回 cancelled 时返回 ok:false 且不写会话条目', async () => {
  const acpWorker = platform.store.createBot({ name: 'ACP执行方', acpAgentId: 'fake-acp' });
  const id = 't_party_acp_cancel';
  const dmId = String((await platform.ensureDmThread(acpWorker.id)).id);
  platform.db.upsertTask({
    id,
    title: 'ACP 取消分支',
    spec: '',
    priority: 'normal',
    status: 'running',
    fromBotId: sender.id,
    fromConversationId: String((await platform.ensureDmThread(sender.id)).id),
    toBotId: acpWorker.id,
    conversationId: dmId,
    taskConversationId: dmId,
    runtimeTaskId: null,
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  } as Parameters<typeof platform.db.upsertTask>[0]);
  let submitted = false;
  let modelPrompt = '';
  const fakeState = {
    deps: {
      db: platform.db,
      store: platform.store,
      harness: () => ({ conversation: async () => ({ submit: async () => { submitted = true; } }) }),
      threads: { ensureAgentChange: async () => {} },
      deliverAcpTaskMessage: async (input: { modelPrompt: string }) => {
        modelPrompt = input.modelPrompt;
        return 'cancelled' as const;
      },
    },
    taskDriver: new Map<string, string>(),
  };
  const res = await messageTask(fakeState as never, {
    taskId: id,
    text: '取消插话测试',
    mode: 'steer',
    fromBotId: sender.id,
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /已取消，未排队到新回合/);
  assert.equal(submitted, false);
  assert.match(modelPrompt, /取消插话测试[\s\S]*<note>[\s\S]*不代表任务已完成/);
});
