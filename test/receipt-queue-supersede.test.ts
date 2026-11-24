/**
 * 分身回执重试之后，队列里不该再挂着一条旧的「收到 … 的消息（排队中）」（用户反馈）。
 *
 * 现场：分身完成 → 回执 `subagent-report:<runId>` 投进父会话，父会话正忙所以排队；用户点了一次停止，那条排队项被
 * `withdrawQueuedInputs()` 结算成 `unanswered` 并移出 inbox——**但「恢复队列」又把它当普通消息重投了一遍**
 * （`requeueWithdrawn()`，那条路不带 requestId）。之后账本按巡检用唯一的 `:re` 把回执重交成功，于是队列里留下一条
 * 账本认不出的匿名副本：界面上就是那行永远挂着的「收到 平台维护 的消息（排队中）」。
 *
 * 修在**送达那一刻**，不修在恢复队列：`requeueWithdrawn()` 把回执放回来是 D118 的决定（「回执必须让派单方知道任务
 * 结束了」），`test/interrupt-handoff.test.ts` 的「a queued task reply survives an interrupt on its own」钉着它。
 * 而这条副本带着结构化字段 `entry.data.taskId`，所以真回执一落地就能认出它、把它结算成 `superseded`。
 *
 * 因此本文件钉两件事：
 *   1. 恢复队列的行为不变（回执照旧放回队列）——防止有人「顺手」在这里跳过回执，把回执吞掉；
 *   2. 回执送达时清掉同一个 `taskId` 的其它副本，别的分身 / 别的工单 / 用户的消息一条都不动，且幂等。
 *
 * #502 之后，恢复队列会给副本一张与回执同源的 id（`receipt-copy:<workId>:<token>`）并记进账本——那是为了让巡检
 * 知道「副本还活着」，不是为了绕过这里的清场；本文件的两个断言仍然成立（副本依旧被放回，清场依旧只认同一个
 * `taskId`）。#502 的时序用例在 `test/receipt-state-machine.test.ts` 的 #5–#7。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ConversationQueue } from '../src/runtime/conversation-queue.js';
import { supersedeQueuedReceiptCopies } from '../src/runtime/receipt-queue.js';

const ctx = BACKGROUND_CONTEXT;

const queuedInput = (over: Record<string, unknown>): any => ({
  id: String(1),
  mode: 'followUp',
  content: '正文',
  entry: { kind: 'app.bot-message', data: { taskId: 'sa1' } },
  ...over,
});

test('恢复队列照旧把分身回执放回来（D118：回执不能因为一次停止就消失）', async () => {
  const submitted: any[] = [];
  const conversation = {
    submit: async (draft: any) => {
      submitted.push(draft);
      return { id: submitted.length, status: 'queued' };
    },
  };
  // 队列恢复只碰 conversation.submit，其余依赖在这条路上不读。
  const queue = new ConversationQueue({} as any);

  await queue.requeueWithdrawn(
    conversation as any,
    [
      queuedInput({ id: '1', requestId: 'subagent-report:sa1', content: '［分身 #sa1 完成] 结论' }),
      queuedInput({ id: '2', mode: 'steer', content: '我还要加个图表', entry: { kind: 'app.chat', data: { author: 'user' } } }),
    ],
    ctx,
  );

  assert.deepEqual(
    submitted.map((draft) => draft.content),
    ['［分身 #sa1 完成] 结论', '我还要加个图表'],
    '回执与用户消息都回来；清理发生在它之后真的送达的那一刻',
  );
  assert.equal(submitted[1].whenBusy, 'steer', 'steer 模式跟着回来');
});

/** 一个只够用一次的 harness：`commit` 直接把事务交给回调，`doc` 交回同一份 inbox。 */
const fakeHarness = (items: any[]) => {
  const settled: Array<{ id: number; settlement: any }> = [];
  const harness = {
    commit: async (change: (tx: any) => unknown) =>
      change({
        doc: async () => ({ items }),
        settleSubmission: (id: number, settlement: any) => settled.push({ id, settlement }),
      }),
  };
  return { harness, settled };
};

test('回执送达时：同一个 taskId 的其它排队副本被结算成 superseded 并移出队列', async () => {
  const items = [
    { id: 11, mode: 'followUp', content: '旧的匿名副本', entry: { kind: 'app.bot-message', data: { taskId: 'sa1' } } },
    { id: 12, mode: 'followUp', content: '这次刚交出去的那条', entry: { kind: 'app.bot-message', data: { taskId: 'sa1' } } },
    { id: 13, mode: 'followUp', content: '别的分身的回执', entry: { kind: 'app.bot-message', data: { taskId: 'sa2' } } },
    { id: 14, mode: 'steer', content: '用户自己的话', entry: { kind: 'app.chat', data: { author: 'user' } } },
  ];
  const { harness, settled } = fakeHarness(items);

  const count = await supersedeQueuedReceiptCopies({
    harness: harness as any,
    conversationId: '7',
    workId: 'sa1',
    keepSubmissionId: 12,
  });

  assert.equal(count, 1);
  assert.deepEqual(settled, [{ id: 11, settlement: { status: 'unanswered', reason: 'superseded' } }]);
  assert.deepEqual(items.map((item) => item.id), [12, 13, 14], '自己这一条、别的分身、用户消息都不动');
});

test('没有「自己这一条」时清掉全部同 taskId 的副本；别的回执仍然不碰', async () => {
  const items = [
    { id: 21, mode: 'followUp', content: '副本 A', entry: { kind: 'app.bot-message', data: { taskId: 'sa1' } } },
    { id: 22, mode: 'followUp', content: '副本 B', entry: { kind: 'app.bot-message', data: { taskId: 'sa1' } } },
    { id: 23, mode: 'followUp', content: '别的工单回执', entry: { kind: 'app.bot-message', data: { taskId: 't9' } } },
  ];
  const { harness, settled } = fakeHarness(items);

  const count = await supersedeQueuedReceiptCopies({ harness: harness as any, conversationId: '7', workId: 'sa1' });

  assert.equal(count, 2);
  assert.deepEqual(settled.map((row) => row.id), [22, 21]);
  assert.deepEqual(items.map((item) => item.id), [23]);
});

test('队列里本来就没有副本：一条都不动，也返回 0（幂等，重放安全）', async () => {
  const items = [{ id: 31, mode: 'followUp', content: '别人的话', entry: { kind: 'app.chat', data: { author: 'user' } } }];
  const { harness, settled } = fakeHarness(items);

  const count = await supersedeQueuedReceiptCopies({ harness: harness as any, conversationId: '7', workId: 'sa1' });

  assert.equal(count, 0);
  assert.deepEqual(settled, []);
  assert.deepEqual(items.map((item) => item.id), [31]);
});
