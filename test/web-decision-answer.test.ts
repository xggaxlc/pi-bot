/**
 * 决定卡「回答」这一步（G-27 / G-28）。
 *
 * 守四件事，全部零 DOM（`react-dom/server` 静态渲染，见 `test/helpers/web.ts`）：
 * 1. 200 之后卡片**立刻**变「✓ 你选择了…」—— 用 POST 返回体打本地补丁，不重拉 transcript、不写 entry（D140）；
 * 2. 409（换选另一项）显示「已经回答过（你选了…）」并把卡片落到**服务端那个答案**；
 * 3. 网络失败：按钮恢复可点 + 一行原因，再点一次能真的发出去；
 * 4. **真正的重入闸**：同一 tick 连点两下只发一次请求。原先这条只断言 `shouldSubmitDecision`，把
 *    `ChatMessageList` 里那个 `useRef<Set>` 删掉测试照样全绿（G-28）；现在闸在 `submitDecisionAnswer` 里，
 *    就是这条路径 —— 删了闸/删了接线，本文件会红。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

interface Outcome {
  kind: 'answered' | 'conflict' | 'failed';
  status: number;
  answer?: { optionId?: string; optionIds?: string[]; text?: string; at: number };
  patch?: { answer?: { optionId?: string; optionIds?: string[]; text?: string; at: number }; closedReason?: string };
  notice?: string;
  error?: string;
}

interface Gate {
  has(progressId: string): boolean;
  begin(progressId: string): boolean;
  end(progressId: string): void;
}

const { applyDecisionPatches, answerOutcome, createDecisionGate, submitDecisionAnswer } = await importWeb<{
  applyDecisionPatches: (entries: any[], patches: Record<string, any>) => any[];
  answerOutcome: (response: { status: number; body: unknown }, decision?: any) => Outcome;
  createDecisionGate: () => Gate;
  submitDecisionAnswer: (input: any) => Promise<Outcome | undefined>;
}>('lib/decisionAnswer');

const { toDecisionView } = await importWeb<{ toDecisionView: (entry: any) => any }>('lib/workDecision');
const { DecisionCard } = await importWeb<{ DecisionCard: any }>('features/board/DecisionCard');

const T0 = 1_700_000_000_000;

/** 主会话里的一张决定卡（`workId = dm:<会话>`，D148 §2）。 */
const decisionEntry = (over: Record<string, unknown> = {}): any => ({
  id: 'dec-1',
  conversationId: 'conv-1',
  kind: 'app.work-progress',
  role: 'work-progress',
  workId: 'dm:conv-1',
  progressKind: 'decision',
  text: '这版发布说明现在就发，还是等评审回来？',
  options: [
    { id: 'o1', label: '现在就发' },
    { id: 'o2', label: '等评审', recommended: true },
  ],
  allowCustom: true,
  ts: T0,
  seq: 1,
  ...over,
});

const view = () => toDecisionView(decisionEntry());

/** 一次点击；`post` 由用例决定（返回体 / 抛错）。 */
const submit = (options: {
  gate?: Gate;
  post: (answer: any) => Promise<{ status: number; body: unknown }>;
  answer?: { optionId?: string; text?: string };
  progressId?: string;
  decision?: any;
  onStart?: () => void;
  onOutcome?: (outcome: Outcome) => void;
}) =>
  submitDecisionAnswer({
    progressId: options.progressId ?? 'dec-1',
    decision: options.decision ?? view(),
    answer: options.answer ?? { optionId: 'o1' },
    gate: options.gate ?? createDecisionGate(),
    post: options.post,
    onStart: options.onStart,
    onOutcome: options.onOutcome,
  });

test('200：卡片立刻变「✓ 你选择了…」（本地补丁，不重拉、不写 entry）', async () => {
  const at = T0 + 17 * 60_000;
  let pending: boolean | undefined;
  const outcome = await submit({
    post: async () => ({ status: 200, body: { answer: { optionId: 'o1', at } } }),
    onStart: () => {
      pending = true;
    },
    onOutcome: () => {
      pending = false;
    },
  });
  assert.equal(outcome?.kind, 'answered');
  assert.deepEqual(outcome?.answer, { optionId: 'o1', at });
  assert.equal(pending, false, '「正在送出…」在返回体到手后结束');

  // 补丁盖上去 → 这一帧就是留痕（不需要刷新 / 切会话）。
  const patched = applyDecisionPatches([decisionEntry()], { 'dec-1': outcome?.patch });
  assert.equal(decisionEntry().answeredWith, undefined, '原始 entry 没有 answeredWith（平台不写 entry，D140）');
  assert.deepEqual(patched[0].answeredWith, { optionId: 'o1', at }, '只改渲染用的副本');

  const html = await renderUi(h(DecisionCard, { decision: toDecisionView(patched[0]) }));
  assert.match(html, /你选择了「现在就发」/);
  assert.match(html, /· \d{2}:\d{2}/, '时间用 HH:MM');
  assert.equal(html.includes('data-decision-option'), false, '按钮消失了');
  assert.equal(html.includes('data-decision-closed'), true);
});

test('409（换选另一项）：显示「已经回答过（你选了…）」，卡片落到服务端那个答案', async () => {
  const outcome = await submit({
    answer: { optionId: 'o1' },
    post: async () => ({ status: 409, body: { error: '已经回答过', answer: { optionId: 'o2', at: T0 + 60_000 } } }),
  });
  assert.equal(outcome?.kind, 'conflict');
  assert.equal(outcome?.notice, '已经回答过（你选择了「等评审」）');
  assert.deepEqual(outcome?.patch, { answer: { optionId: 'o2', at: T0 + 60_000 } });

  const patched = applyDecisionPatches([decisionEntry()], { 'dec-1': outcome?.patch });
  const html = await renderUi(h(DecisionCard, { decision: toDecisionView(patched[0]), notice: outcome?.notice }));
  assert.match(html, /你选择了「等评审」/, '卡片落到服务端那个答案，不是用户刚点的那个');
  assert.match(html, /已经回答过（你选择了「等评审」）/, '冲突文案写在卡片里');
  assert.equal(html.includes('data-decision-option'), false, '不再可点');
  assert.equal(html.includes('data-decision-notice'), true);
});

test('409（这轮工作已经结束）：卡片落到关闭态并写清原因', async () => {
  const outcome = await submit({
    post: async () => ({ status: 409, body: { error: '已关闭', closedReason: 'stopped' } }),
  });
  assert.equal(outcome?.kind, 'conflict');
  assert.equal(outcome?.notice, '已经关闭（这项工作已停止）');
  assert.deepEqual(outcome?.patch, { closedReason: 'stopped' });

  const patched = applyDecisionPatches([decisionEntry()], { 'dec-1': outcome?.patch });
  const html = await renderUi(h(DecisionCard, { decision: toDecisionView(patched[0]), notice: outcome?.notice }));
  assert.match(html, /已关闭 · 这项工作已停止/);
  assert.match(html, /已经关闭（这项工作已停止）/);
});

test('自由输入的 409：文案是「你写了「…」」', () => {
  const outcome = answerOutcome({ status: 409, body: { answer: { text: '先维持接口，下周再改', at: T0 } } }, view());
  assert.equal(outcome.kind, 'conflict');
  assert.equal(outcome.notice, '已经回答过（你写了「先维持接口，下周再改」）');
});

test('多选 200 与 409：optionIds 落到留痕并格式化全部已选项', async () => {
  const multiView = toDecisionView(decisionEntry({ multiSelect: true }));
  const ok = await submit({
    decision: multiView,
    answer: { optionIds: ['o1', 'o2'] } as any,
    post: async () => ({ status: 200, body: { answer: { optionIds: ['o1', 'o2'], at: T0 + 1000 } } }),
  });
  assert.equal(ok?.kind, 'answered');
  assert.deepEqual(ok?.answer, { optionIds: ['o1', 'o2'], at: T0 + 1000 });

  const conflict = answerOutcome(
    { status: 409, body: { answer: { optionIds: ['o1', 'o2'], at: T0 + 2000 } } },
    multiView,
  );
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.notice, '已经回答过（你选择了「现在就发」、「等评审」）');
  assert.deepEqual(conflict.patch, { answer: { optionIds: ['o1', 'o2'], at: T0 + 2000 } });

  const completed = answerOutcome({ status: 409, body: { closedReason: 'completed' } }, multiView);
  assert.equal(completed.kind, 'conflict');
  assert.equal(completed.notice, '已经关闭（这项工作已结束）');
  assert.deepEqual(completed.patch, { closedReason: 'completed' });
});

test('网络失败：一行原因 + 按钮恢复可点，再点一次真能发出去', async () => {
  const gate = createDecisionGate();
  let pending = false;
  const outcome = await submit({
    gate,
    post: async () => {
      throw new TypeError('Failed to fetch');
    },
    onStart: () => {
      pending = true;
    },
    onOutcome: () => {
      pending = false;
    },
  });
  assert.equal(outcome?.kind, 'failed');
  assert.equal(outcome?.status, 0);
  assert.equal(outcome?.notice, '没送出：连不上服务', '不把 Failed to fetch 甩给用户');
  assert.equal(outcome?.patch, undefined, '失败不改卡片状态');
  assert.equal(pending, false);
  assert.equal(gate.has('dec-1'), false, '闸释放了，按钮真的能点');

  // 卡片仍是「需要你决定」+ 一行错误。
  const html = await renderUi(h(DecisionCard, { decision: view(), pending: false, notice: outcome?.notice }));
  assert.equal(html.includes('data-decision-option'), true, '按钮还在、还能点');
  assert.match(html, /没送出：连不上服务/);
  assert.match(html, /role="alert"|data-decision-notice/);

  // 再点一次：同一个闸，这次发得出去。
  let calls = 0;
  const retried = await submit({
    gate,
    post: async () => {
      calls += 1;
      return { status: 200, body: { answer: { optionId: 'o1', at: T0 } } };
    },
  });
  assert.equal(calls, 1);
  assert.equal(retried?.kind, 'answered');
});

test('同一 tick 连点两下：只发一次请求（这就是原来的裸 ref 闸，G-28 反证点）', async () => {
  const gate = createDecisionGate();
  let calls = 0;
  let settle: (response: { status: number; body: unknown }) => void = () => {};
  const post = () => {
    calls += 1;
    return new Promise<{ status: number; body: unknown }>((resolve) => {
      settle = resolve;
    });
  };

  const first = submit({ gate, post, answer: { optionId: 'o1' } });
  const second = submit({ gate, post, answer: { optionId: 'o2' } });
  assert.equal(gate.has('dec-1'), true, '第一个请求在飞');

  assert.equal(await second, undefined, '同一个 tick 的第二次点击被闸挡下');
  assert.equal(calls, 1, '只发了一个请求');

  settle({ status: 200, body: { answer: { optionId: 'o1', at: T0 } } });
  const outcome = await first;
  assert.equal(outcome?.kind, 'answered');
  assert.equal(gate.has('dec-1'), false, '结束（成功）后闸释放');

  // 另一张卡不被前一张卡挡住。
  const other = await submit({
    gate,
    progressId: 'dec-2',
    post: async () => ({ status: 200, body: { answer: { optionId: 'o1', at: T0 } } }),
  });
  assert.equal(other?.kind, 'answered', '闸是按 progressId 分的');
});

test('闸：begin / has / end 的语义', () => {
  const gate = createDecisionGate();
  assert.equal(gate.has('dec-1'), false);
  assert.equal(gate.begin('dec-1'), true);
  assert.equal(gate.has('dec-1'), true);
  assert.equal(gate.begin('dec-1'), false, '第二下抢不到');
  gate.end('dec-1');
  assert.equal(gate.has('dec-1'), false);
  assert.equal(gate.begin('dec-1'), true, '放闸之后还能再点');
});

test('500 / 400：卡片仍可点，文案用服务端那句话（不重复「没送出」）', () => {
  const failed = answerOutcome({ status: 500, body: { error: '没送出' } }, view());
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.notice, '没送出');

  const bad = answerOutcome({ status: 400, body: { error: '没有这个选项' } }, view());
  assert.equal(bad.kind, 'failed');
  assert.equal(bad.notice, '没送出：没有这个选项');

  const noBody = answerOutcome({ status: 200, body: {} }, view());
  assert.equal(noBody.kind, 'failed', '返回体里没有答案就当没答上（卡片不会假留痕）');
});

test('补丁只动决定卡：没有补丁时原样返回同一个数组', () => {
  const entries = [decisionEntry(), { id: 'x', role: 'assistant', text: '你好', ts: T0, seq: 2 }];
  assert.equal(applyDecisionPatches(entries, {}), entries, '没有补丁不新建数组');

  const patched = applyDecisionPatches(entries, { 'dec-1': { answer: { optionId: 'o1', at: T0 } } });
  assert.notEqual(patched, entries);
  assert.equal(patched[1], entries[1], '其它 entry 原样复用');
  assert.equal(entries[0].answeredWith, undefined, '不改原数组里的 entry');
});

test('接线：组件走的是这条被测试驱动的路径（删掉闸 / 删掉补丁就红）', () => {
  const hookSource = readWebSource('features/chat/useDecisionAnswers.ts');
  assert.match(hookSource, /createDecisionGate\(\)/, '重入闸是被测试驱动的那个实现');
  assert.match(hookSource, /submitDecisionAnswer\(\{/, '回答走 submitDecisionAnswer');

  const listSource = readWebSource('features/chat/ChatMessageList.tsx');
  assert.match(listSource, /useDecisionAnswers/, '列表接入共享决定卡控制器');
  assert.match(listSource, /applyDecisionPatches\(entries, decisionPatches\)/, '渲染前盖上本地补丁');
  assert.equal(listSource.includes('answeringDecisionsRef'), false, '原来那个没被覆盖的裸 ref 闸已经删除');

  const areaSource = readWebSource('features/chat/ChatArea.tsx');
  assert.match(areaSource, /useDecisionAnswers/, 'ChatArea 提升决定卡状态供悬浮条与列表共享');
  assert.match(areaSource, /findLatestOpenDecision/, 'ChatArea 计算当前会话最新未决卡片');
  assert.match(areaSource, /ActiveDecisionBar/, 'ChatArea 渲染输入区上方悬浮待选择条');

  const eventsSource = readWebSource('app/useAppEvents.ts');
  assert.match(eventsSource, /decision_resolved/, 'SSE 消费 decision_resolved 跨端同步');

  const card = readWebSource('features/board/DecisionCard.tsx');
  assert.match(card, /notice\?: string/, '卡片有地方显示结果话');
  assert.match(card, /data-decision-notice/, '提示节点可被断言');

  const apiSource = readWebSource('lib/api/client.ts');
  assert.match(apiSource, /answers\?: WorkDecisionQuestionAnswer\[\]/, 'API 支持提交多题 answers');
});

test('多题决定卡 200 与 409：answers 落到留痕并正确格式化冲突文案', async () => {
  const multiQuestion = decisionEntry({
    id: 'dec-mq',
    text: '部署前需要确认两项',
    options: undefined,
    questions: [
      {
        id: 'q1',
        prompt: '目标环境',
        options: [
          { id: 'o1', label: '预发' },
          { id: 'o2', label: '生产' },
        ],
      },
      {
        id: 'q2',
        prompt: '回滚策略',
        options: [
          { id: 'o1', label: '自动回滚' },
          { id: 'o2', label: '人工确认' },
        ],
        multiSelect: true,
      },
    ],
  });
  const mqView = toDecisionView(multiQuestion);
  const serverAnswers = [
    { questionId: 'q1', optionId: 'o2' },
    { questionId: 'q2', optionIds: ['o1', 'o2'] },
  ];

  const ok = await submit({
    progressId: 'dec-mq',
    decision: mqView,
    answer: { answers: serverAnswers } as any,
    post: async () => ({ status: 200, body: { answer: { answers: serverAnswers, at: T0 + 3000 } } }),
  });
  assert.equal(ok?.kind, 'answered');
  assert.deepEqual(ok?.answer, { answers: serverAnswers, at: T0 + 3000 });

  const patched = applyDecisionPatches([multiQuestion], { 'dec-mq': ok?.patch });
  const html = await renderUi(h(DecisionCard, { decision: toDecisionView(patched[0]) }));
  assert.match(html, /1\. 目标环境 → 「生产」/);
  assert.match(html, /2\. 回滚策略 → 「自动回滚」、「人工确认」/);

  const conflict = answerOutcome(
    {
      status: 409,
      body: {
        error: '已经回答过',
        answer: {
          answers: [
            { questionId: 'q1', optionId: 'o1' },
            { questionId: 'q2', text: '保留快照两小时' },
          ],
          at: T0 + 4000,
        },
      },
    },
    mqView,
  );
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.notice, '已经回答过（1. 目标环境 → 「预发」；2. 回滚策略 → 「保留快照两小时」）');
});
