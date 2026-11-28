/**
 * 现代交互式选择 UI 的纯逻辑与组件渲染测试：
 * 1. `toggleDecisionOption`（多选增删不改原数组）
 * 2. `resolveDecisionKeyAction`（1-9 快选、↑↓ 循环、Enter 确认、Escape 收起、输入框隔离）
 * 3. `DecisionCard`（单选/多选/keycap/description/推荐角标/留痕保留问题上下文）
 *
 * 输入框上方的「待你选择」悬浮条（`ActiveDecisionBar` / `findLatestOpenDecision`）已按产品决策移除，
 * 决策卡只在聊天流里展示与作答（见本文件末尾的反向断言）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, webSrcRoot } from './helpers/web.js';

const {
  answerText,
  buildMultiQuestionAnswers,
  CLOSED_TEXT,
  hasSelectModeHint,
  isDecisionOpen,
  isQuestionDraftComplete,
  nextQuestionStepAfterAnswer,
  orderDecisionOptionIds,
  resolveCustomDecisionSubmit,
  resolveDecisionKeyAction,
  stripMarkdownInline,
  toDecisionView,
  toggleDecisionOption,
  willCustomSubmitImmediately,
} = await importWeb<{
  answerText: (decision: any) => string;
  buildMultiQuestionAnswers: (questions: any[], drafts: Record<string, any>) => any[] | undefined;
  CLOSED_TEXT: Record<string, string>;
  hasSelectModeHint: (prompt: string) => boolean;
  isDecisionOpen: (decision: any) => boolean;
  isQuestionDraftComplete: (question: any, draft: any) => boolean;
  nextQuestionStepAfterAnswer: (questionsLength: number, currentStep: number) => number;
  orderDecisionOptionIds: (options: readonly { id: string }[], selected: readonly string[]) => string[];
  resolveCustomDecisionSubmit: (input: any) => any;
  resolveDecisionKeyAction: (input: any) => any;
  stripMarkdownInline: (text: string) => string;
  toDecisionView: (entry: any) => any;
  toggleDecisionOption: (selected: readonly string[], optionId: string) => string[];
  willCustomSubmitImmediately: (questions: any[], step: number, drafts: Record<string, any>) => boolean;
}>('lib/workDecision');

const { DecisionCard } = await importWeb<{ DecisionCard: any }>('features/board/DecisionCard');

const T0 = 1_700_000_000_000;

const decisionEntry = (over: Record<string, unknown> = {}): any => ({
  id: 'dec-1',
  conversationId: 'conv-1',
  kind: 'app.work-progress',
  role: 'work-progress',
  workId: 'dm:conv-1',
  progressKind: 'decision',
  text: '接下来怎么推进这批改动？',
  options: [
    { id: 'o1', label: '先跑单测', description: '快速验证关键路径' },
    { id: 'o2', label: '全量回归', description: '包含构建与 E2E', recommended: true },
    { id: 'o3', label: '先提交草稿 PR' },
  ],
  allowCustom: true,
  multiSelect: false,
  ts: T0,
  seq: 1,
  ...over,
});

test('toggleDecisionOption：纯函数增删选中项，不修改原数组', () => {
  const initial = ['o1'] as const;
  const added = toggleDecisionOption(initial, 'o2');
  assert.deepEqual(added, ['o1', 'o2']);
  assert.deepEqual(initial, ['o1']);

  const removed = toggleDecisionOption(added, 'o1');
  assert.deepEqual(removed, ['o2']);
  assert.deepEqual(added, ['o1', 'o2']);
});

test('orderDecisionOptionIds：无论点击顺序如何都按卡片选项顺序输出，保证服务端幂等一致', () => {
  const options = [{ id: 'o1' }, { id: 'o2' }, { id: 'o3' }];
  assert.deepEqual(orderDecisionOptionIds(options, ['o3', 'o1']), ['o1', 'o3']);
  assert.deepEqual(orderDecisionOptionIds(options, ['o2', 'o3', 'o1']), ['o1', 'o2', 'o3']);
  assert.deepEqual(orderDecisionOptionIds(options, ['o1', 'ghost', 'o1']), ['o1']);

  const cardSource = readWebSource('features/board/DecisionCard.tsx');
  assert.match(cardSource, /orderDecisionOptionIds\(options, selectedIds\)/, '多选提交按选项规范顺序');
  assert.match(cardSource, /keyCode === 229/, '兼容 Safari/CJK 输入法组合态');

  const hookSource = readWebSource('features/chat/useDecisionAnswers.ts');
  assert.match(hookSource, /setNotices\(\{\}\)/, '切换会话时清理残留错误提示');
});

test('CLOSED_TEXT.completed 与 answerText 单选/多选/文本格式化', () => {
  assert.equal(CLOSED_TEXT.completed, '这项工作已结束');
  const single = toDecisionView(decisionEntry({ answeredWith: { optionId: 'o1', at: T0 } }));
  assert.equal(answerText(single), '你选择了「先跑单测」');

  const multi = toDecisionView(decisionEntry({ multiSelect: true, answeredWith: { optionIds: ['o1', 'o3'], at: T0 } }));
  assert.equal(answerText(multi), '你选择了「先跑单测」、「先提交草稿 PR」');

  const fallback = toDecisionView(decisionEntry({ multiSelect: true, answeredWith: { optionIds: ['o1', 'missing-id'], at: T0 } }));
  assert.equal(answerText(fallback), '你选择了「先跑单测」、「missing-id」');
});

test('resolveDecisionKeyAction：数字键快选、方向键循环、Enter/Space/Escape 与输入隔离', () => {
  const base = {
    optionCount: 3,
    allowCustom: true,
    multiSelect: false,
    activeIndex: -1,
    customOpen: false,
    inTextInput: false,
    inCustomInput: false,
    isComposing: false,
    hasModifier: false,
    open: true,
  };

  // 单选数字键 1..3 直接选中，4 打开「其他…」
  assert.deepEqual(resolveDecisionKeyAction({ ...base, key: '1' }), { type: 'select-option', index: 0 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, key: '3' }), { type: 'select-option', index: 2 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, key: '4' }), { type: 'open-custom' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, key: '5' }), { type: 'none' });

  // 多选数字键切换选项，Space 切换当前聚焦，Enter 提交多选
  assert.deepEqual(resolveDecisionKeyAction({ ...base, multiSelect: true, key: '2' }), { type: 'toggle-option', index: 1 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, multiSelect: true, activeIndex: 1, key: ' ' }), { type: 'toggle-option', index: 1 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, multiSelect: true, activeIndex: 0, key: 'Enter' }), { type: 'submit-multi' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, multiSelect: true, activeIndex: 3, key: 'Enter' }), { type: 'open-custom' });

  // 方向键在 0..3（3 个选项 + 1 个自定义行）循环
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: -1, key: 'ArrowDown' }), { type: 'focus', index: 0 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: 3, key: 'ArrowDown' }), { type: 'focus', index: 0 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: -1, key: 'ArrowUp' }), { type: 'focus', index: 3 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: 0, key: 'ArrowUp' }), { type: 'focus', index: 3 });

  // 单选 Enter 确认聚焦项或打开自定义行
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: 1, key: 'Enter' }), { type: 'select-option', index: 1 });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: 3, key: 'Enter' }), { type: 'open-custom' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, activeIndex: -1, key: 'Enter' }), { type: 'none' });

  // Escape 收起自定义输入
  assert.deepEqual(resolveDecisionKeyAction({ ...base, customOpen: true, key: 'Escape' }), { type: 'close-custom' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, customOpen: false, key: 'Escape' }), { type: 'none' });

  // 普通文本输入框内（例如底部消息框）全部忽略
  assert.deepEqual(resolveDecisionKeyAction({ ...base, inTextInput: true, key: '1' }), { type: 'none' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, inTextInput: true, customOpen: true, key: 'Escape' }), { type: 'none' });

  // 本卡自定义输入框内仅放行 Escape / Enter
  assert.deepEqual(
    resolveDecisionKeyAction({ ...base, inTextInput: true, inCustomInput: true, customOpen: true, key: '1' }),
    { type: 'none' },
  );
  assert.deepEqual(
    resolveDecisionKeyAction({ ...base, inTextInput: true, inCustomInput: true, customOpen: true, key: 'Escape' }),
    { type: 'close-custom' },
  );
  assert.deepEqual(
    resolveDecisionKeyAction({ ...base, inTextInput: true, inCustomInput: true, customOpen: true, key: 'Enter' }),
    { type: 'submit-custom' },
  );

  // 输入法组合态、修饰键、非开放态忽略
  assert.deepEqual(resolveDecisionKeyAction({ ...base, isComposing: true, key: '1' }), { type: 'none' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, hasModifier: true, key: '1' }), { type: 'none' });
  assert.deepEqual(resolveDecisionKeyAction({ ...base, open: false, key: '1' }), { type: 'none' });
});

test('DecisionCard：垂直选项行、keycap 提示、progressId 属性与留痕保留问题', async () => {
  const openView = toDecisionView(decisionEntry());
  const html = await renderUi(h(DecisionCard, { decision: openView }));
  assert.match(html, /data-decision-card="dec-1"/);
  assert.match(html, /需要你选择/);
  assert.match(html, /1–4/);
  assert.match(html, /快选/);
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /role="radio"/);
  assert.match(html, /快速验证关键路径/);
  assert.match(html, /包含构建与 E2E/);
  assert.match(html, /推荐/);
  assert.match(html, /其他…/);

  const answeredView = toDecisionView(decisionEntry({ answeredWith: { optionId: 'o2', at: T0 + 120_000 } }));
  const answeredHtml = await renderUi(h(DecisionCard, { decision: answeredView, showId: true }));
  assert.match(answeredHtml, /data-decision-card="dec-1"/);
  assert.match(answeredHtml, /data-decision-closed/);
  assert.match(answeredHtml, /接下来怎么推进这批改动？/);
  assert.match(answeredHtml, /你选择了「全量回归」/);
  assert.match(answeredHtml, /#dec-1/);
});

const multiQuestionEntry = (over: Record<string, unknown> = {}): any =>
  decisionEntry({
    id: 'dec-mq-1',
    text: '发布前先确认两件事',
    options: undefined,
    questions: [
      {
        id: 'q1',
        prompt: '先部署哪个环境？',
        options: [
          { id: 'o1', label: 'Staging', recommended: true },
          { id: 'o2', label: 'Production' },
        ],
        multiSelect: false,
        allowCustom: true,
      },
      {
        id: 'q2',
        prompt: '需要跑哪些检查？',
        options: [
          { id: 'o1', label: '单元测试' },
          { id: 'o2', label: '集成测试' },
          { id: 'o3', label: '端到端回归' },
        ],
        multiSelect: true,
        allowCustom: true,
      },
    ],
    ...over,
  });

test('多题决定卡纯逻辑：isDecisionOpen / isQuestionDraftComplete / nextQuestionStepAfterAnswer / buildMultiQuestionAnswers / answerText', () => {
  const view = toDecisionView(multiQuestionEntry());
  assert.equal(view.questions.length, 2);
  assert.equal(view.questions[0].multiSelect, false);
  assert.equal(view.questions[0].allowCustom, true);
  assert.equal(view.questions[1].multiSelect, true);
  assert.equal(isDecisionOpen(view), true);
  assert.equal(isDecisionOpen(toDecisionView(multiQuestionEntry({ closedReason: 'completed' }))), false);

  assert.equal(isQuestionDraftComplete(view.questions[0], undefined), false);
  assert.equal(isQuestionDraftComplete(view.questions[0], { optionId: 'o1' }), true);
  assert.equal(isQuestionDraftComplete(view.questions[0], { text: '   ' }), false);
  assert.equal(isQuestionDraftComplete(view.questions[0], { text: ' 灰度 10% ' }), true);
  assert.equal(isQuestionDraftComplete(view.questions[1], { optionIds: [] }), false);
  assert.equal(isQuestionDraftComplete(view.questions[1], { optionIds: ['o3', 'o1'] }), true);

  assert.equal(nextQuestionStepAfterAnswer(2, 0), 1);
  assert.equal(nextQuestionStepAfterAnswer(2, 1), 1);
  assert.equal(nextQuestionStepAfterAnswer(3, 1), 2);

  // 未答完返回 undefined
  assert.equal(buildMultiQuestionAnswers(view.questions, { q1: { optionId: 'o1' } }), undefined);

  // 多选按选项规范顺序输出，自定义输入去首尾空白
  const built = buildMultiQuestionAnswers(view.questions, {
    q1: { text: '  只发布 Canary  ' },
    q2: { optionIds: ['o3', 'o1'] },
  });
  assert.deepEqual(built, [
    { questionId: 'q1', text: '只发布 Canary' },
    { questionId: 'q2', optionIds: ['o1', 'o3'] },
  ]);

  const answered = toDecisionView(
    multiQuestionEntry({
      answeredWith: {
        answers: built,
        at: T0 + 60_000,
      },
    }),
  );
  assert.equal(isDecisionOpen(answered), false);
  assert.equal(
    answerText(answered),
    '1. 先部署哪个环境？ → 「只发布 Canary」；2. 需要跑哪些检查？ → 「单元测试」、「端到端回归」',
  );
});

test('DecisionCard：多题向导渲染、自定义输入与留痕', async () => {
  const openView = toDecisionView(multiQuestionEntry());
  const html = await renderUi(h(DecisionCard, { decision: openView }));
  assert.match(html, /问题 1 \/ 2/);
  assert.match(html, /发布前先确认两件事/);
  assert.match(html, /data-decision-step-pill="1"/);
  assert.match(html, /data-decision-step-pill="2"/);
  assert.match(html, /先部署哪个环境？/);
  assert.match(html, /Staging/);
  assert.match(html, /其他…/);
  assert.match(html, /data-decision-custom/);
  assert.match(html, /data-decision-prev/);
  assert.match(html, /上一题/);
  assert.match(html, /data-decision-submit-all/);
  assert.match(html, /提交全部 \(0\/2\)/);

  const answeredView = toDecisionView(
    multiQuestionEntry({
      answeredWith: {
        answers: [
          { questionId: 'q1', optionId: 'o1' },
          { questionId: 'q2', text: '只跑冒烟脚本' },
        ],
        at: T0 + 120_000,
      },
    }),
  );
  const answeredHtml = await renderUi(h(DecisionCard, { decision: answeredView, showId: true }));
  assert.match(answeredHtml, /data-decision-closed/);
  assert.match(answeredHtml, /发布前先确认两件事/);
  assert.match(answeredHtml, /1\. 先部署哪个环境？ → 「Staging」/);
  assert.match(answeredHtml, /2\. 需要跑哪些检查？ → 「只跑冒烟脚本」/);
  assert.match(answeredHtml, /#dec-mq-1/);
});

test('DecisionCard：Markdown 渲染、单题 questions 去冗余、已答完整保留', async () => {
  assert.equal(
    stripMarkdownInline('**为什么**：问题出在 `xfwm4`\n\n**会不会再来**：会'),
    '为什么：问题出在 xfwm4 会不会再来：会',
  );
  assert.equal(stripMarkdownInline('* 第一项\n* 第二项\n* 第三项'), '第一项 第二项 第三项');
  assert.equal(stripMarkdownInline('### [文档](https://example.com) 说明'), '文档 说明');
  assert.equal(hasSelectModeHint('要不要做点预防？（可多选）'), true);
  assert.equal(hasSelectModeHint('要不要做点预防？ (单选)'), true);
  assert.equal(hasSelectModeHint('要不要做点预防？'), false);

  const singleQEntry = decisionEntry({
    id: 'dec-md-1',
    text: '**为什么**：问题出在 `xfwm4`\n\n**会不会再来**：会',
    options: undefined,
    questions: [
      {
        id: 'q1',
        prompt: '要不要做点预防？（可多选）',
        multiSelect: true,
        options: [
          {
            id: 'o1',
            label: '启用 `xfwm4` [守护](https://example.com)',
            description: '监听 **崩溃** 自动拉起',
            recommended: true,
          },
          { id: 'o2', label: '先不动，只观察' },
        ],
      },
    ],
  });

  const openHtml = await renderUi(h(DecisionCard, { decision: toDecisionView(singleQEntry) }));
  assert.match(openHtml, /<strong>为什么<\/strong>/);
  assert.match(openHtml, /<strong>会不会再来<\/strong>/);
  assert.match(openHtml, /<code>xfwm4<\/code>/);
  assert.match(openHtml, /<strong>崩溃<\/strong>/);
  assert.equal(openHtml.includes('<a '), false, '选项按钮内部不渲染嵌套 <a> 标签');
  assert.equal(openHtml.includes('问题 1 / 1'), false);
  assert.equal(openHtml.includes('data-decision-step-pill'), false);
  assert.equal(openHtml.includes('data-decision-prev'), false);
  assert.match(openHtml, /多选 · 需要你选择/);
  assert.match(openHtml, /data-decision-submit-all/);
  assert.match(openHtml, /确认选择/);
  assert.equal(
    openHtml.replace(/<[^>]+>/g, '').split('可多选').length - 1,
    1,
    '题目自带（可多选）时可见正文不再重复追加',
  );

  const answeredHtml = await renderUi(
    h(DecisionCard, {
      decision: toDecisionView({
        ...singleQEntry,
        answeredWith: { answers: [{ questionId: 'q1', optionIds: ['o1'] }], at: T0 + 60_000 },
      }),
    }),
  );
  assert.match(answeredHtml, /<strong>为什么<\/strong>/);
  assert.match(answeredHtml, /<p[^>]*>/);
  assert.match(answeredHtml, /<code>xfwm4<\/code>/);
  assert.equal(answeredHtml.includes('line-clamp-2'), false);

  const closedHtml = await renderUi(
    h(DecisionCard, {
      decision: toDecisionView({
        ...singleQEntry,
        closedReason: 'stopped',
      }),
    }),
  );
  assert.match(closedHtml, /<strong>为什么<\/strong>/);
  assert.match(closedHtml, /<p[^>]*>/);
  assert.equal(closedHtml.includes('line-clamp-2'), false);
});

test('单题 questions 卡片与自定义输入提交：直达提交、不留无用确定按钮', async () => {
  const singleSelectQEntry = decisionEntry({
    id: 'dec-sq-1',
    text: '不是 `.ssh/config` 的问题。',
    options: undefined,
    questions: [
      {
        id: 'q1',
        prompt: 'setlocale 警告怎么修？',
        multiSelect: false,
        options: [
          { id: 'o1', label: '远端生成 zh_CN.UTF-8', recommended: true },
          { id: 'o2', label: '不继承 locale 变量' },
        ],
      },
    ],
  });
  const singleView = toDecisionView(singleSelectQEntry);

  // 1. 单题单选 questions 卡片不渲染多余的「确认选择」底栏
  const cardHtml = await renderUi(h(DecisionCard, { decision: singleView }));
  assert.equal(cardHtml.includes('data-decision-submit-all'), false);
  assert.equal(cardHtml.includes('确认选择'), false);
  assert.match(cardHtml, /role="radiogroup"/);

  // 2. resolveCustomDecisionSubmit 与 willCustomSubmitImmediately
  assert.equal(willCustomSubmitImmediately([], 0, {}), true);
  assert.equal(willCustomSubmitImmediately(singleView.questions, 0, {}), true);
  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: [],
      step: 0,
      drafts: {},
      rawText: '  我自己修  ',
    }),
    { type: 'submit', answer: { text: '我自己修' } },
  );
  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: singleView.questions,
      step: 0,
      drafts: {},
      rawText: '  不是 SetEnv 的问题  ',
    }),
    {
      type: 'submit',
      answer: { answers: [{ questionId: 'q1', text: '不是 SetEnv 的问题' }] },
      drafts: { q1: { text: '不是 SetEnv 的问题' } },
    },
  );
  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: singleView.questions,
      step: 0,
      drafts: {},
      rawText: '   ',
    }),
    { type: 'noop' },
  );

  // 多题向导：第 1 题确定跳第 2 题；第 2 题若第 1 题已答则直接提交，若第 1 题未答则跳回第 1 题
  const mqQuestions = toDecisionView(multiQuestionEntry()).questions;
  assert.equal(willCustomSubmitImmediately(mqQuestions, 0, {}), false);
  assert.equal(willCustomSubmitImmediately(mqQuestions, 1, { q1: { optionId: 'o1' } }), true);
  assert.equal(willCustomSubmitImmediately(mqQuestions, 1, {}), false);

  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: mqQuestions,
      step: 0,
      drafts: {},
      rawText: 'Canary',
    }),
    { type: 'step', nextStep: 1, drafts: { q1: { text: 'Canary' } } },
  );
  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: mqQuestions,
      step: 1,
      drafts: { q1: { optionId: 'o1' } },
      rawText: '只跑单测',
    }),
    {
      type: 'submit',
      answer: {
        answers: [
          { questionId: 'q1', optionId: 'o1' },
          { questionId: 'q2', text: '只跑单测' },
        ],
      },
      drafts: { q1: { optionId: 'o1' }, q2: { text: '只跑单测' } },
    },
  );
  assert.deepEqual(
    resolveCustomDecisionSubmit({
      questions: mqQuestions,
      step: 1,
      drafts: {},
      rawText: '只跑单测',
    }),
    { type: 'step', nextStep: 0, drafts: { q2: { text: '只跑单测' } } },
  );

  const cardSource = readWebSource('features/board/DecisionCard.tsx');
  assert.match(cardSource, /resolveCustomDecisionSubmit/, '自定义提交走统一纯函数');
  assert.match(cardSource, /willCustomSubmitImmediately/, '自定义按钮文案与回车提示同步实际行为');
});

test('输入框上方的「待你选择」悬浮条已移除：展示层零残留，决策卡只在聊天流', () => {
  const removed = [
    'ActiveDecisionBar',
    'data-decision-dock',
    'data-decision-locate',
    'findLatestOpenDecision',
    '待你选择',
    '定位去选择',
    '去作答',
  ];
  const hits: string[] = [];
  for (const rel of fs.readdirSync(webSrcRoot, { recursive: true }) as string[]) {
    if (!/\.(ts|tsx|css)$/.test(rel)) continue;
    const text = fs.readFileSync(path.join(webSrcRoot, rel), 'utf8');
    for (const needle of removed) {
      if (text.includes(needle)) hits.push(`${rel}: ${needle}`);
    }
  }
  assert.deepEqual(hits, [], '提示条相关的组件 / 属性 / 纯函数 / 样式已全部删除');

  const areaSource = readWebSource('features/chat/ChatArea.tsx');
  assert.equal(/ActiveDecisionBar|findLatestOpenDecision/.test(areaSource), false, 'ChatArea 不再计算、不再渲染提示条');
  // 决策卡本身照旧在聊天流里渲染与作答（只删展示层，不动答题路径）
  const cardSource = readWebSource('features/board/DecisionCard.tsx');
  assert.match(cardSource, /data-decision-card/, '卡片保留 progressId 锚点');
  assert.match(cardSource, /resolveCustomDecisionSubmit/, '卡片照旧可自定义作答');
});
