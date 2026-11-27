/**
 * 决定卡「已用文字回复」在界面上的表现（D239，零 DOM：`react-dom/server` 静态渲染 + 纯函数）。
 *
 * 卡片已经能拿到 `closedReason: 'answered_by_text'`（后端 `work_decisions.closed_reason`，见
 * `test/work-decisions-answered-by-text.test.ts`），这里守三件前端的事：
 * 1. 关闭原因有中文文案，且一眼看得懂「卡片是因为我发了消息才收起的」；
 * 2. 不开放 —— 不画按钮，也不进 `findLatestOpenDecision()` 的结果（输入框上方的常驻条因此消失）；
 * 3. 卡片本身留在消息流里，原问题还能回看。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const workDecision = await importWeb<{
  CLOSED_TEXT: Record<string, string>;
  findLatestOpenDecision: (entries: any[], patches?: Record<string, any>) => any;
  isDecisionOpen: (decision: any) => boolean;
  shouldSubmitDecision: (decision: any, inFlight: boolean) => boolean;
  toDecisionView: (entry: any) => any;
}>('lib/workDecision');
const { DecisionCard } = await importWeb<{ DecisionCard: any }>('features/board/DecisionCard');

const { CLOSED_TEXT, findLatestOpenDecision, isDecisionOpen, shouldSubmitDecision, toDecisionView } = workDecision;

const T0 = 1_700_000_000_000;

/** 一张还挂着的决定卡；`closedReason` 由用例决定（关闭原因不是 entry 写入的，是读时投影的）。 */
const decisionEntry = (over: Record<string, unknown> = {}): any => ({
  id: 'dec-text-1',
  conversationId: 'conv-1',
  kind: 'app.work-progress',
  role: 'work-progress',
  workId: 'dm:conv-1',
  progressKind: 'decision',
  text: '发布说明现在就发，还是等评审回来？',
  options: [
    { id: 'o1', label: '现在就发' },
    { id: 'o2', label: '等评审', recommended: true },
  ],
  allowCustom: true,
  ts: T0,
  seq: 1,
  ...over,
});

test('文案：answered_by_text 说清「因为我发了消息」', () => {
  assert.equal(CLOSED_TEXT.answered_by_text, '你已用文字回复');
  // 其它原因一字不改（回归：文案表是 Record，漏一个键编译期就红）
  assert.deepEqual(Object.keys(CLOSED_TEXT).sort(), [
    'answered_by_text',
    'completed',
    'failed',
    'stopped',
    'superseded',
    'timeout',
  ]);
});

test('answered_by_text 的卡不开放：不画按钮、不能提交', () => {
  const view = toDecisionView(decisionEntry({ closedReason: 'answered_by_text' }));
  assert.equal(view.closedReason, 'answered_by_text');
  assert.equal(isDecisionOpen(view), false, '关闭的卡不算开放');
  assert.equal(shouldSubmitDecision(view, false), false, '连点也不发请求');

  // 对照：同一个 entry 不关闭时是开放的（证明不是所有卡都被判死）
  assert.equal(isDecisionOpen(toDecisionView(decisionEntry())), true);
});

test('底部条：answered_by_text 的卡不再命中，早先还开着的那张仍然命中', () => {
  const closed = decisionEntry({ id: 'dec-text-1', closedReason: 'answered_by_text', seq: 2 });
  assert.equal(findLatestOpenDecision([closed]), undefined, '唯一一张已用文字回复 → 底部条消失');

  const older = decisionEntry({ id: 'dec-text-0', text: '更早那张还开着', seq: 1 });
  const hit = findLatestOpenDecision([older, { ...closed }]);
  assert.equal(hit?.decision.progressId, 'dec-text-0', '倒序扫描跳过已关的，落到还开着的');
});

test('静态渲染：不画按钮、显示「已关闭 · 你已用文字回复」、原问题还在', async () => {
  const view = toDecisionView(decisionEntry({ closedReason: 'answered_by_text' }));
  const html = await renderUi(h(DecisionCard, { decision: view }));

  assert.equal(html.includes('data-decision-option'), false, '一个选项按钮都不画');
  assert.equal(html.includes('data-decision-closed'), true, '画成关闭态');
  assert.match(html, /已关闭 · 你已用文字回复/);
  assert.match(html, /发布说明现在就发，还是等评审回来？/, '卡片留在消息流里，原问题可回看');
  // 自由输入框也不该出现（关闭态没有交互）
  assert.equal(html.includes('<input'), false, '没有输入框');
});

test('接线：SSE 的 decision_resolved 覆盖「只有关闭原因、没有答案」这一种', () => {
  const eventsSource = readWebSource('app/useAppEvents.ts');
  assert.match(eventsSource, /decision_resolved/, '仍然消费这个事件');
  assert.match(eventsSource, /closedReason\?: WorkDecisionClosedReason/, '关闭原因进类型');
  assert.match(eventsSource, /patch\.closedReason/, '关闭原因真的打到 entry 上');
  assert.equal(
    /!patch\.answer \|\|/.test(eventsSource),
    false,
    '不再要求必须带 answer（文字回复没有结构化答案）',
  );
});
