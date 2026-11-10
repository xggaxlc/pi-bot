/**
 * 「全部停止」按钮数字（W-e / G-24，07-spec-web-batch2 §1）。
 *
 * 这个数字必须等于 `stop_all_work` 真正会停的范围：后端 `WorkService.listInitiated` 只数**本 Bot 自己发起的**
 * 工单（加上它们开出的工单会话里的下游），别人派给这个 Bot 的 inbound 不数。改之前按钮数的是
 * `toBotId === 本 Bot || fromBotId === 本 Bot`，于是「1 张自己的 + 1 张别人派来的」显示 2，按下去只停了 1 项。
 *
 * 纯函数，不走渲染（与 `test/stop-all.test.ts` 里真路由那条对照：同一批行，两边数字一致）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { stoppableTaskCount, stoppableCount } = await importWeb<{
  stoppableTaskCount: (input: {
    botId: string;
    conversationId: string;
    tasks: readonly StoppableTaskSource[];
  }) => number;
  stoppableCount: (input: {
    botId: string;
    conversationId: string;
    tasks: readonly StoppableTaskSource[];
    turn: boolean;
  }) => number;
}>('lib/stoppableCount');

interface StoppableTaskSource {
  id: string;
  status: string;
  toBotId: string;
  fromConversationId: string;
  conversationId: string | null;
  taskConversationId?: string | null;
}

const ME = 'bot-me';
const PEER = 'bot-peer';
const DM = 'conv-dm';

const task = (over: Partial<StoppableTaskSource> & { id: string }): StoppableTaskSource => ({
  status: 'running',
  toBotId: PEER,
  fromConversationId: DM,
  conversationId: 'conv-peer-dm',
  taskConversationId: `conv-task-${over.id}`,
  ...over,
});

test('one of mine plus one inbound is 1, not 2', () => {
  const own = task({ id: 'own' });
  const inbound = task({
    id: 'inbound',
    toBotId: ME,
    fromConversationId: 'conv-peer-dm',
    conversationId: DM,
    taskConversationId: undefined,
  });
  assert.equal(stoppableTaskCount({ botId: ME, conversationId: DM, tasks: [own, inbound] }), 1);
});

test('an inbound work order\'s own downstream dispatches still stop — they are rooted in its work-order session', () => {
  const inbound = task({
    id: 'inbound',
    toBotId: ME,
    fromConversationId: 'conv-peer-dm',
    conversationId: DM,
    taskConversationId: 'conv-inbound-session',
  });
  const downstream = task({
    id: 'downstream',
    fromConversationId: 'conv-inbound-session',
    conversationId: 'conv-third-dm',
  });
  const unrelated = task({ id: 'unrelated', fromConversationId: 'conv-third-dm' });
  assert.equal(
    stoppableTaskCount({ botId: ME, conversationId: DM, tasks: [inbound, downstream, unrelated] }),
    1,
    'only the downstream dispatch, not the inbound row and not what that downstream dispatched',
  );
});

test('downstream of my own work order counts once, and a second hop too', () => {
  const first = task({ id: 'first' });
  const second = task({ id: 'second', fromConversationId: 'conv-task-first', conversationId: 'conv-third-dm' });
  const third = task({ id: 'third', fromConversationId: 'conv-task-second', conversationId: 'conv-fourth-dm' });
  assert.equal(stoppableTaskCount({ botId: ME, conversationId: DM, tasks: [first, second, third] }), 3);
});

test('terminal rows, a missing dm and an empty bot id count nothing', () => {
  const done = task({ id: 'done', status: 'completed' });
  const failed = task({ id: 'failed', status: 'failed' });
  assert.equal(stoppableTaskCount({ botId: ME, conversationId: DM, tasks: [done, failed] }), 0);
  assert.equal(stoppableTaskCount({ botId: ME, conversationId: '', tasks: [task({ id: 'a' })] }), 0);
  assert.equal(stoppableTaskCount({ botId: '', conversationId: DM, tasks: [task({ id: 'a' })] }), 0);
});

test('the button number adds the running round on top of the work orders', () => {
  const own = task({ id: 'own' });
  const tasks = [own];
  assert.equal(stoppableCount({ botId: ME, conversationId: DM, tasks, turn: true }), 2);
  assert.equal(stoppableCount({ botId: ME, conversationId: DM, tasks, turn: false }), 1);
  assert.equal(stoppableCount({ botId: ME, conversationId: DM, tasks: [], turn: true }), 1);
  assert.equal(stoppableCount({ botId: ME, conversationId: DM, tasks: [], turn: false }), 0);
});
