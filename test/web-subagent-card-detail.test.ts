/**
 * 分身卡片的「打开详情」走哪条路（用户反馈：点进去是空的「任务执行」弹窗）。
 *
 * 现场：主对话里分身完成后的卡片 → 点「打开详情」→ 弹窗「执行目标」显示「等待执行启动」、「执行结论」是兜底套话、
 * 耗时 0 秒。原因不在弹窗，在**打开的那一刻**：分身卡走的是交接弹窗（`onOpenHandoff`），那条路用 entry 上的
 * spec / result 合成一个假任务，而分身回执的 entry 只有正文、没有这两列。
 *
 * 这里钉住三件事：
 *   1. 分身卡（`sa…`）优先用 `onOpenSubagent(runId)`——与检查器「历史子 Agent」同一个接口；
 *   2. 没有这个回调时退回旧行为（交接弹窗），不抛错、不静默什么都不做；
 *   3. `assign_task` 那条链路一个字不改：看板行 → `onSelectTask`，非分身的派单/回执 → `onOpenHandoff`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { openWorkDetail } = await importWeb<{
  openWorkDetail: (params: Record<string, unknown>) => void;
}>('features/chat/entry/rowModel');

const BOT = { id: 'bot-a', name: '平台维护' };
const PEER = { id: 'bot-b', name: '豆见' };

const card = (over: Record<string, unknown> = {}): any => ({
  taskId: 'sa1',
  title: '修 4 个 UX 问题',
  direction: 'subagent',
  status: 'completed',
  latest: '分身回执：结论',
  stages: [],
  decisions: [],
  ...over,
});

const entry = (over: Record<string, unknown> = {}): any => ({
  id: 'e1',
  conversationId: 'conv-1',
  kind: 'app.bot-message',
  role: 'bot-message',
  taskId: 'sa1',
  text: '［分身 #sa1 完成] 修 4 个 UX 问题\n\n结论：可以合并',
  ts: 1_700_000_000_000,
  seq: 1,
  ...over,
});

/** 记下每个回调被怎么调的。 */
const spies = () => {
  const calls: Record<string, unknown[]> = { task: [], subagent: [], handoff: [] };
  return {
    calls,
    onSelectTask: (task: any) => calls.task.push(task),
    onOpenSubagent: (runId: string, e: any) => calls.subagent.push([runId, e]),
    onOpenHandoff: (e: any, bot: any) => calls.handoff.push([e, bot]),
  };
};

test('分身卡：优先按 runId 打开真实 subagent run，不走交接弹窗', () => {
  const s = spies();
  const e = entry();
  openWorkDetail({ card: card(), entry: e, activeBot: BOT, allBots: [BOT, PEER], ...s });

  assert.deepEqual(s.calls.subagent, [['sa1', e]], 'runId 与 entry 一起交给调用方（拉不到 run 时它还能退回交接弹窗）');
  assert.equal(s.calls.handoff.length, 0, '走过真实数据源就不该再落到按 entry 合成的空任务上');
  assert.equal(s.calls.task.length, 0);
});

test('分身卡：没有 onOpenSubagent 时退回交接弹窗（旧行为，不抛错）', () => {
  const s = spies();
  const e = entry();
  openWorkDetail({
    card: card(),
    entry: e,
    activeBot: BOT,
    allBots: [BOT, PEER],
    onSelectTask: s.onSelectTask,
    onOpenHandoff: s.onOpenHandoff,
  });

  assert.deepEqual(s.calls.handoff, [[e, undefined]], '分身没有 peerBot，第二个参数是 undefined');
  assert.equal(s.calls.task.length, 0);
});

test('不是 sa 开头的分身 id：仍然走交接弹窗（不猜 id 形状以外的东西）', () => {
  const s = spies();
  openWorkDetail({
    card: card({ taskId: 'handoff-1' }),
    entry: entry({ taskId: 'handoff-1' }),
    activeBot: BOT,
    allBots: [BOT, PEER],
    ...s,
  });

  assert.equal(s.calls.subagent.length, 0);
  assert.equal(s.calls.handoff.length, 1);
});

test('看板行在时仍然直接开真工单（assign_task 链路不变）', () => {
  const s = spies();
  const task = { id: 't1', title: '写周报', status: 'running' };
  openWorkDetail({ card: card({ taskId: 't1', direction: 'outbound' }), entry: entry({ taskId: 't1' }), task, activeBot: BOT, allBots: [BOT, PEER], ...s });

  assert.deepEqual(s.calls.task, [task]);
  assert.equal(s.calls.subagent.length, 0, '有看板行就不是分身');
  assert.equal(s.calls.handoff.length, 0);
});

test('没有看板行的普通派单卡：仍然给弹窗一个 BoardTask 形状的占位（行为不变）', () => {
  const s = spies();
  openWorkDetail({
    card: card({ taskId: 't9', direction: 'outbound', peerBotId: PEER.id }),
    entry: entry({ taskId: 't9' }),
    activeBot: BOT,
    allBots: [BOT, PEER],
    ...s,
  });

  assert.equal(s.calls.subagent.length, 0, '非分身不走 subagent 数据源');
  assert.equal(s.calls.handoff.length, 0);
  assert.equal(s.calls.task.length, 1);
  const synthesized = s.calls.task[0] as any;
  assert.equal(synthesized.id, 't9');
  assert.equal(synthesized.toBotId, PEER.id, '对方 Bot 照旧解析出来');
  assert.equal(synthesized.spec, '', '合成行只用来显示：状态与 spec 如实留空，不编');
});
