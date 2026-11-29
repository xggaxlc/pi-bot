/**
 * 「执行中」不要在弹窗里说两遍（用户反馈）。
 *
 * 现场：任务执行弹窗顶部已经有「执行中」徽标，弹窗正文里又有一块蓝底卡写着「正在执行中…」，下面再一块 progress
 * （比如「排队中」）。同一句话三层，右侧还空着。
 *
 * 现在的口径：
 *   1. 不再画「正在执行中…」标题，也不画没有内容的「正在调用工具…」兜底句；
 *   2. 有真实 `progress` 就只用**紧凑的一行**显示它；
 *   3. 没有 `progress` 时整块不渲染（一块空的蓝卡比不画更像卡住了）。
 *
 * 断言用 SSR（`renderToStaticMarkup`）：这里没有点击，只有「给定当前任务长什么样」。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { HandoffOutcomeCards } = await importWeb<{ HandoffOutcomeCards: any }>(
  'features/chat/handoff/HandoffOutcomeCards',
);

const BOT = { id: 'bot-a', name: '平台维护' };

const task = (over: Record<string, unknown> = {}): any => ({
  id: 'sa1',
  title: '修 4 个 UX 问题',
  spec: '要什么',
  priority: 'normal',
  status: 'running',
  fromBotId: BOT.id,
  fromConversationId: '1',
  toBotId: BOT.id,
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  completedAt: null,
  ...over,
});

const render = (current: any): Promise<string> =>
  renderUi(h(HandoffOutcomeCards, { current, allBots: [BOT], onOpenBot: () => {} }));

test('执行中 + 有 progress：只留一行紧凑的进度，不再有「正在执行中…」标题', async () => {
  const html = await render(task({ progress: '第 3 轮 · 正在跑门禁' }));

  assert.match(html, /第 3 轮 · 正在跑门禁/, '真实进度照旧可见');
  assert.equal(html.includes('正在执行中'), false, '顶部徽标已经说了「进行中」，这里不再说一遍');
  assert.equal(html.includes('正在调用工具'), false, '没有 progress 时才出现的那句兜底文案不该在此时出现');
  assert.equal(html.includes('animate-spin'), true, '紧凑的一行仍有一个小小的转圈，表示还活着');
});

test('执行中 + 没有 progress：整块不渲染（不留一块空的蓝卡）', async () => {
  const html = await render(task({ progress: '' }));

  assert.equal(html.trim(), '', '没有内容就什么都不画');
  assert.equal(html.includes('正在执行中'), false);
  assert.equal(html.includes('正在调用工具'), false);
});

test('progress 只有空白或通用占位词（执行中 / 后台执行中）：同样整块不渲染', async () => {
  assert.equal((await render(task({ progress: '   \n  ' }))).trim(), '', '全是空白等于没有进度');
  assert.equal((await render(task({ progress: '执行中' }))).trim(), '', '顶部徽标已显示「进行中」，不再重复「执行中」');
  assert.equal((await render(task({ progress: '后台执行中' }))).trim(), '', '不再重复旧占位词「后台执行中」');
  assert.equal((await render(task({ progress: '进行中' }))).trim(), '', '徽标已是「进行中」，进度行不再重复占位');
});

test('终态的情况一个字不改：已完成仍然有结论卡', async () => {
  const html = await render(task({ status: 'completed', progress: '已完成', result: '结论：可以合并', completedAt: 1_700_000_060_000 }));
  assert.match(html, /任务执行结论/);
  assert.match(html, /结论：可以合并/);
});

test('结论卡耗时从 startedAt 起算，缺起点仍显示完成时刻', async () => {
  const createdAt = 1_700_000_000_000;
  const startedAt = 1_700_000_000_000 + 20 * 60 * 1000;
  const completedAt = startedAt + 11 * 60 * 1000;
  const withStart = await render(task({ status: 'completed', result: '好', createdAt, startedAt, completedAt }));
  assert.match(withStart, /耗时 11分0秒/);
  // 若误用 createdAt，会显示 31 分。
  assert.equal(withStart.includes('31分'), false);

  const noStart = await render(task({ status: 'completed', result: '好', createdAt: 0, startedAt: null, completedAt }));
  assert.equal(noStart.includes('耗时'), false);
  assert.match(noStart, /任务执行结论/);
});
