import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';
import type { ThreadEntry } from './helpers/web-types.js';

const { classifyBotMessage, workerRoundOutcomeLabel, WORKER_ROUND_LEAD } = await importWeb(
  'lib/botMessageKind',
);
const { describeBotMessage } = await importWeb('features/chat/ChatMessageList');
const { describeBotMessageTitle } = await importWeb('features/chat/ChatArea');

const SELF = 'bot-self';
const PEER = 'bot-peer';

/** The entry `WorkService.postWorkerDone` writes into the executor's own dm, as the API serialises it. */
const roundEnd = (roundStatus?: ThreadEntry['roundStatus']): ThreadEntry => ({
  id: '9',
  conversationId: '2',
  kind: 'app.bot-message',
  role: 'bot-message',
  // Copy is irrelevant to classification on purpose — this is what the user actually saw.
  text: '[任务 #tmw9dbs0sf91 后台一轮结束] VERIFY-DJBEA-209-FIX1 · 窄复验 P1-1 修复\n这一轮：已完成。\n这不是整个任务的结果：你自己验收。',
  ts: 1,
  seq: 9,
  from: SELF,
  to: SELF,
  direction: 'request',
  taskId: 'tmw9dbs0sf91',
  notice: 'worker-round',
  ...(roundStatus === undefined ? {} : { roundStatus }),
});

const plainChat = (outgoing = false): ThreadEntry => ({
  ...roundEnd(),
  id: '10',
  seq: 10,
  text: '帮我查一下今天的告警',
  from: outgoing ? SELF : PEER,
  to: outgoing ? PEER : SELF,
  direction: undefined,
  taskId: undefined,
  notice: undefined,
  roundStatus: undefined,
});

const taskReply = (): ThreadEntry => ({
  ...roundEnd(),
  id: '11',
  seq: 11,
  text: '[任务 #t123 完成] 子任务做完了',
  from: SELF,
  to: PEER,
  direction: 'reply',
  taskId: 't123',
  notice: undefined,
  roundStatus: undefined,
});

const getBot = (id?: string) => (id === SELF ? ({ id: SELF, name: '豆见' } as never) : ({ id: PEER, name: '豆见·测试' } as never));

test('classifyBotMessage: the round-end receipt is a worker-round notice, from structured fields only', () => {
  assert.equal(classifyBotMessage(roundEnd('done')), 'worker-round');
  assert.equal(classifyBotMessage(taskReply()), 'task-reply');
  assert.equal(classifyBotMessage(plainChat()), 'chat');

  // The invariant the classifier must NOT have: wording. Same text, no marker → not a worker-round (old data or
  // changed copy must degrade to the generic row, never be guessed from the header).
  const unmarked = { ...roundEnd('done'), notice: undefined };
  assert.equal(classifyBotMessage(unmarked), 'chat', 'the `[任务 #x 后台一轮结束]` prefix is not a classification key');

  // A real hand-off keeps its own wording: task-scoped request between two different bots is still 「已发消息给」.
  const handoff = { ...roundEnd(), from: SELF, to: PEER, notice: undefined, direction: 'request' as const };
  assert.equal(classifyBotMessage(handoff), 'chat');
});

test('describeBotMessage: 「后台回合结束」 + outcome, and never 「已发消息给 <自己>」', () => {
  for (const [status, expected] of [
    ['done', ' · 已完成'],
    ['unanswered', ' · 未完成'],
    ['cancelled', ' · 已取消'],
  ] as const) {
    const described = describeBotMessage(roundEnd(status), SELF, getBot);
    assert.equal(described.kind, 'worker-round');
    assert.equal(described.lead, WORKER_ROUND_LEAD);
    assert.equal(described.lead, '后台回合结束');
    assert.equal(described.tail, expected);
    assert.equal(described.peerName, '', 'no peer is named — the bot did not message anyone');
    assert.equal(described.peerBot, undefined);
    assert.equal(described.isOutgoing, false, 'a system notice is neither sent nor received');
    // The rendered line is lead + tail; assert the composed wording itself.
    assert.equal(`${described.lead}${described.tail}`, `后台回合结束${expected}`);
    assert.doesNotMatch(`${described.lead}${described.peerName}${described.tail}`, /已发消息给/);
  }

  // Old data without the outcome field: no invented status, just the lead.
  const bare = describeBotMessage(roundEnd(), SELF, getBot);
  assert.equal(bare.lead, '后台回合结束');
  assert.equal(bare.tail, '');
});

test('describeBotMessage: ordinary chat and task replies are untouched', () => {
  const chatOut = describeBotMessage(plainChat(true), SELF, getBot);
  assert.equal(chatOut.kind, 'chat');
  assert.equal(chatOut.lead, '已发消息给');
  assert.equal(chatOut.peerName, '豆见·测试');

  const chatIn = describeBotMessage(plainChat(), SELF, getBot);
  assert.equal(chatIn.lead, '收到来自');
  assert.equal(chatIn.tail, '的消息');

  const reply = describeBotMessage(taskReply(), SELF, getBot);
  assert.equal(reply.kind, 'task-reply');
  assert.equal(reply.lead, '已向');
  assert.equal(reply.tail, '交付任务成果');
});

test('describeBotMessageTitle: the dialog title uses the same classification', () => {
  assert.equal(describeBotMessageTitle(roundEnd('done'), SELF, getBot), '后台回合结束 · 已完成');
  assert.equal(describeBotMessageTitle(roundEnd('unanswered'), SELF, getBot), '后台回合结束 · 未完成');
  assert.equal(describeBotMessageTitle(roundEnd(), SELF, getBot), '后台回合结束');
  // …and the two old branches still read as before (the dialog used to say 「发给 豆见·测试 的消息」 for a hand-off).
  assert.equal(describeBotMessageTitle(taskReply(), SELF, getBot), '交付给 豆见·测试 的任务成果');
  assert.equal(describeBotMessageTitle(plainChat(true), SELF, getBot), '发给 豆见·测试 的消息');
});

test('workerRoundOutcomeLabel: unknown outcomes print nothing rather than guessing', () => {
  assert.equal(workerRoundOutcomeLabel('done'), '已完成');
  assert.equal(workerRoundOutcomeLabel('unanswered'), '未完成');
  assert.equal(workerRoundOutcomeLabel('cancelled'), '已取消');
  assert.equal(workerRoundOutcomeLabel(undefined), '');
  assert.equal(workerRoundOutcomeLabel('weird'), '');
});
