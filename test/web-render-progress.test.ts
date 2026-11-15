/**
 * C1-d / D148 前端：进展折进工作卡 + 决定卡。
 *
 * 基座仍是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`：不跑 effect、不处理点击），
 * 所以「展开 / 折叠」靠 `WorkCard` 的受控 prop `expanded`，禁用态靠纯函数 `shouldSubmitDecision` + 传 `pending`
 * 时的 `disabled` 断言 —— 不模拟点击，也不引第二套渲染器。
 *
 * 「同一 tick 连点两下只发一次」的**真闸**不在这里（G-28）：它要求驱动 `submitDecisionAnswer` 与 in-flight 集合，
 * 用例在 `test/web-decision-answer.test.ts`。本文件只守渲染侧（`pending` 时按钮禁用、留痕与关闭态的文案）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { DecisionCard } = await importWeb<{ DecisionCard: any }>('features/board/DecisionCard');
const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => any;
}>('lib/workCard');
const { answerText, shouldSubmitDecision, toDecisionView } = await importWeb<{
  answerText: (decision: any) => string;
  shouldSubmitDecision: (decision: any, inFlight: boolean) => boolean;
  toDecisionView: (entry: any) => any;
}>('lib/workDecision');

const BOT = { id: 'bot-a', name: '豆见' };
const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: String(seq),
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0 + seq * 1000,
    seq,
    ...over,
  };
};

const progressEntry = (over: Record<string, unknown> = {}): any =>
  entry({ kind: 'app.work-progress', role: 'work-progress', workId: 't-1', progressKind: 'progress', ...over });

const decisionEntry = (over: Record<string, unknown> = {}): any =>
  progressEntry({
    progressKind: 'decision',
    text: '评论 #7 和 #9 的意见相反，按哪个改？',
    options: [
      { id: 'o1', label: '按 #7：保留现有接口' },
      { id: 'o2', label: '按 #9：改成异步', recommended: true },
    ],
    allowCustom: true,
    ...over,
  });

/** The delegator's card: a task-card plus whatever progress arrived later. */
const workEntries = (...later: any[]): any[] => [
  entry({ id: '10', role: 'task-card', kind: 'app.task-card', taskId: 't-1', title: '整理 PR #91 的评审意见', status: 'running', cardDirection: 'outbound', text: '整理 PR #91 的评审意见' }),
  ...later,
];

const cardOf = (entries: any[]) => buildWorkCardLayout(entries, []).cards[0];

test('折叠态：最新一行是进展，展开后才逐条列出', async () => {
  const card = cardOf(workEntries(progressEntry({ text: '已读完 12 条评论，正在归类' })));
  assert.match(card.latest, /已读完 12 条评论，正在归类/);
  assert.equal(card.stages.filter((stage: any) => stage.kind === 'progress').length, 1);

  const collapsed = await renderUi(h(WorkCard, { card, expanded: false }));
  assert.match(collapsed, /已读完 12 条评论，正在归类/, 'the newest line stays visible when folded');
  assert.equal(collapsed.includes('data-work-stage'), false, 'no stage list while folded');

  const expanded = await renderUi(h(WorkCard, { card, expanded: true }));
  assert.equal(expanded.includes('data-work-stage'), true);
  assert.match(expanded, /已读完 12 条评论，正在归类/);
});

test('决定卡只对 kind: decision 渲染，普通进展不画按钮', async () => {
  const card = cardOf(workEntries(decisionEntry()));
  assert.equal(card.decisions.length, 1);
  assert.equal(card.decisions[0].prompt, '评论 #7 和 #9 的意见相反，按哪个改？');
  assert.equal(card.stages.length, 1, 'a decision is not a stage');

  const html = await renderUi(h(WorkCard, { card, expanded: false }));
  assert.equal(html.includes('data-decision-card'), true);
  assert.match(html, /按 #7：保留现有接口/);
  assert.match(html, /推荐/);
  assert.match(html, /其他…/);
  // 未回答的决定卡不藏在折叠里。
  assert.equal(html.includes('data-work-stage'), false);

  const progressOnly = await renderUi(h(WorkCard, { card: cardOf(workEntries(progressEntry({ text: '还在读' }))), expanded: true }));
  assert.equal(progressOnly.includes('data-decision-card'), false);
});

test('禁用态与纯函数判定：in-flight / 已回答 / 已关闭都不再提交（真闸见 web-decision-answer）', async () => {
  const decision = toDecisionView(decisionEntry());
  assert.equal(shouldSubmitDecision(decision, false), true, 'first click goes through');
  assert.equal(shouldSubmitDecision(decision, true), false, 'the second click in the same round-trip is dropped');

  const answered = toDecisionView(decisionEntry({ answeredWith: { optionId: 'o2', at: T0 } }));
  assert.equal(shouldSubmitDecision(answered, false), false, 'an answered card cannot be answered again');

  const closed = toDecisionView(decisionEntry({ closedReason: 'stopped' }));
  assert.equal(shouldSubmitDecision(closed, false), false, 'a closed card cannot be answered');

  // The component renders the delay as disabled buttons, so the browser cannot fire a second request either.
  const pending = await renderUi(h(DecisionCard, { decision, pending: true }));
  assert.equal(pending.includes('disabled'), true);
  assert.match(pending, /正在送出…/);
});

test('回答后自己变成留痕，不插气泡；关闭态写原因', async () => {
  const answered = toDecisionView(decisionEntry({ answeredWith: { optionId: 'o2', at: T0 + 60_000 } }));
  const answeredHtml = await renderUi(h(DecisionCard, { decision: answered }));
  assert.match(answeredHtml, /你选择了「按 #9：改成异步」/);
  assert.equal(answeredHtml.includes('data-decision-option'), false, 'no buttons after an answer');

  const freeText = toDecisionView(decisionEntry({ answeredWith: { text: '先维持接口，下周再改', at: T0 } }));
  assert.match(await renderUi(h(DecisionCard, { decision: freeText })), /你写了「先维持接口，下周再改」/);

  const stopped = toDecisionView(decisionEntry({ closedReason: 'stopped' }));
  assert.match(await renderUi(h(DecisionCard, { decision: stopped })), /已关闭 · 这项工作已停止/);
});

test('主会话里的决定卡（dm:<id>）不拉工作卡，自己一行', async () => {
  const entries = [
    entry({ id: '20', role: 'assistant', kind: 'app.chat', text: '需要你拍板一件事' }),
    decisionEntry({ id: '21', workId: 'dm:conv-1', taskId: undefined, text: '这版文案用哪个？', options: [{ id: 'o1', label: '甲' }, { id: 'o2', label: '乙' }] }),
  ];
  const layout = buildWorkCardLayout(entries, []);
  assert.equal(layout.cards.length, 0, 'a dm: work id is not a work card');

  const html = await renderUi(h(ChatMessageList, { entries, activeBot: BOT, allBots: [BOT], tasks: [], liveState: null, showTools: false, onSelectBot: () => {} }));
  assert.equal(html.includes('data-decision-card'), true);
  assert.match(html, /这版文案用哪个？/);
});

test('没折进工作卡的进展仍然可见（不再是一条画不出来的 app.note）', async () => {
  const entries = [progressEntry({ id: '30', workId: undefined, taskId: undefined, text: '这条没有工作卡' })];
  const layout = buildWorkCardLayout(entries, []);
  assert.equal(layout.cards.length, 0);
  const html = await renderUi(h(ChatMessageList, { entries, activeBot: BOT, allBots: [BOT], tasks: [], liveState: null, showTools: false, onSelectBot: () => {} }));
  assert.equal(html.includes('data-work-progress'), true);
  assert.match(html, /这条没有工作卡/);
});

test('同一组只画一张卡：进展与决定卡都被折进去', async () => {
  const entries = workEntries(progressEntry({ text: '进展一' }), decisionEntry(), progressEntry({ text: '进展二', kind: 'app.work-progress' }));
  const layout = buildWorkCardLayout(entries, []);
  assert.equal(layout.cards.length, 1);
  assert.equal(layout.anchors.size, 1);
  assert.equal(layout.hidden.size, 3, 'the three later entries are covered by the card');
  const html = await renderUi(h(ChatMessageList, { entries, activeBot: BOT, allBots: [BOT], tasks: [], liveState: null, showTools: false, onSelectBot: () => {} }));
  assert.equal((html.match(/data-work-card/g) ?? []).length, 1);
  assert.equal((html.match(/data-decision-card/g) ?? []).length, 1);
});

test('选项 description、多选（multiSelect）、completed 关闭原因与问题上下文保留', async () => {
  const richDecision = toDecisionView(
    decisionEntry({
      multiSelect: true,
      options: [
        { id: 'o1', label: '保留现有接口', description: '兼容所有老客户端，改动最小' },
        { id: 'o2', label: '升级到 v2 协议', description: '支持流式进度回执', recommended: true },
      ],
    }),
  );
  const richHtml = await renderUi(h(DecisionCard, { decision: richDecision }));
  assert.match(richHtml, /多选 · 需要你选择/);
  assert.match(richHtml, /保留现有接口/);
  assert.match(richHtml, /兼容所有老客户端，改动最小/);
  assert.match(richHtml, /支持流式进度回执/);
  assert.match(richHtml, /role="checkbox"/);
  assert.match(richHtml, /data-decision-confirm/);
  assert.match(richHtml, /确认选择/);

  const multiAnswered = toDecisionView(
    decisionEntry({
      multiSelect: true,
      answeredWith: { optionIds: ['o1', 'o2'], at: T0 + 60_000 },
    }),
  );
  assert.equal(answerText(multiAnswered), '你选择了「按 #7：保留现有接口」、「按 #9：改成异步」');
  const multiAnsweredHtml = await renderUi(h(DecisionCard, { decision: multiAnswered }));
  assert.match(multiAnsweredHtml, /评论 #7 和 #9 的意见相反，按哪个改？/);
  assert.match(multiAnsweredHtml, /你选择了「按 #7：保留现有接口」、「按 #9：改成异步」/);
  assert.equal(multiAnsweredHtml.includes('data-decision-prompt'), true);

  const completed = toDecisionView(decisionEntry({ closedReason: 'completed' }));
  const completedHtml = await renderUi(h(DecisionCard, { decision: completed }));
  assert.match(completedHtml, /评论 #7 和 #9 的意见相反，按哪个改？/);
  assert.match(completedHtml, /已关闭 · 这项工作已结束/);
});

test('多题决定卡在工作卡与时间线中的开放态与已回答留痕', async () => {
  const mqOpenEntry = decisionEntry({
    id: '41',
    text: '重构前确认接口与测试策略',
    options: undefined,
    questions: [
      {
        id: 'q1',
        prompt: '接口是否兼容旧版？',
        options: [
          { id: 'o1', label: '保持兼容' },
          { id: 'o2', label: '直接升级' },
        ],
      },
      {
        id: 'q2',
        prompt: '测试范围',
        options: [
          { id: 'o1', label: '单测' },
          { id: 'o2', label: '集成' },
        ],
        multiSelect: true,
      },
    ],
  });
  const card = cardOf(workEntries(mqOpenEntry));
  assert.equal(card.decisions.length, 1);
  const openHtml = await renderUi(h(WorkCard, { card, expanded: false }));
  assert.match(openHtml, /问题 1 \/ 2/);
  assert.match(openHtml, /接口是否兼容旧版？/);
  assert.match(openHtml, /提交全部 \(0\/2\)/);

  const mqAnsweredEntries = [
    decisionEntry({
      id: '42',
      workId: 'dm:conv-1',
      taskId: undefined,
      text: '确认发版信息',
      options: undefined,
      questions: [
        {
          id: 'q1',
          prompt: '发版频道',
          options: [
            { id: 'o1', label: 'stable' },
            { id: 'o2', label: 'beta' },
          ],
        },
      ],
      answeredWith: {
        answers: [{ questionId: 'q1', optionId: 'o1' }],
        at: T0 + 60_000,
      },
    }),
  ];
  const answeredHtml = await renderUi(
    h(ChatMessageList, {
      entries: mqAnsweredEntries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      liveState: null,
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.match(answeredHtml, /确认发版信息/);
  assert.match(answeredHtml, /1\. 发版频道 → 「stable」/);
});
