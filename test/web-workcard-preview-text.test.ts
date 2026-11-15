/**
 * 工作卡折叠态那句「最新」是**纯文本一行**（用户反馈：卡片摘要把 markdown 符号裸露出来）。
 *
 * 现场：`分身回执：## PR #358 合并验证结论：可以安全合并 **基线** - \`merge-base\`: …`。回执正文本来就是给模型 /
 * 时间线渲染器看的 markdown，折叠态那一行只截一句话，符号在那儿只是噪音。
 *
 * 只在**显示**这一步剥（`stripMarkdownInline`）：`stages[].summary`、标题、状态判定都不动——判定只认结构化字段，
 * 显示才谈得上排版。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => any;
}>('lib/workCard');

const T0 = 1_700_000_000_000;

const entry = (over: Record<string, unknown>): any => ({
  id: `e-${over.seq ?? 1}`,
  conversationId: 'conv-1',
  ts: T0,
  seq: 1,
  ...over,
});

/** 分身回执：正文是 markdown（真实回执的形状）。 */
const subagentReply = (text: string): any =>
  entry({
    kind: 'app.bot-message',
    role: 'bot-message',
    taskId: 'sa1',
    direction: 'reply',
    notice: 'subagent-done',
    text,
  });

const onlyCard = (entries: any[]) => {
  const layout = buildWorkCardLayout(entries, []);
  assert.equal(layout.cards.length, 1);
  return layout.cards[0];
};

test('分身回执的 markdown 在折叠摘要里被剥成纯文本', () => {
  const card = onlyCard([
    subagentReply('［分身 #sa1 完成] 修 4 个 UX 问题\n\n## 结论\n\n**基线** 没问题，`merge-base` 已经核过'),
  ]);

  assert.equal(card.latest.includes('**'), false, '不再裸露加粗符号');
  assert.equal(card.latest.includes('`'), false, '不再裸露行内代码符号');
  assert.equal(card.latest.includes('##'), false, '不再裸露标题符号');
  assert.match(card.latest, /分身回执：/, '阶段名照旧加上');
  assert.match(card.latest, /基线 没问题/, '正文保留，只去掉符号');
  assert.equal(card.latest.includes('\n'), false, '折叠态永远是一行');
});

test('列表符号、链接、删除线同样剥掉', () => {
  const card = onlyCard([
    subagentReply('［分身 #sa1 完成] 改评审意见\n\n- 第一点 [见 PR](https://example.com/pull/1)\n- ~~旧结论~~ 已作废'),
  ]);

  assert.equal(card.latest.includes('](http'), false, '链接只剩文字');
  assert.equal(card.latest.includes('- 第'), false, '列表符号不再裸露');
  assert.equal(card.latest.includes('~~'), false);
  assert.match(card.latest, /第一点 见 PR/);
});

test('展开态的阶段正文保持原文（剥符号只发生在折叠态那一行）', () => {
  const card = onlyCard([subagentReply('［分身 #sa1 完成] 标题\n\n**粗** 正文')]);
  assert.match(card.stages[0].text, /\*\*粗\*\*/, '展开态交给 markdown 渲染器，别先吃掉符号');
});

test('表头剥掉的两种开头：生产是半角 `[`，全角 `［` 只来自 D233 降级', () => {
  // 夹具必须自己证明不是同一串：全角 `［` 与半角 `[` 在很多字体里几乎长得一样，肉眼复核靠不住。
  const product = '[分身 #sa1 完成] 修 4 个 UX 问题\n\n正文第一句';
  const degraded = '［分身 #sa1 完成] 修 4 个 UX 问题\n\n正文第一句';
  assert.equal(product.charCodeAt(0), 0x5b, '生产夹具必须是半角 `[`（0x5b）——prompts/events/*-header-*.md 的首字节');
  assert.equal(degraded.charCodeAt(0), 0xff3b, '全角夹具必须是 `［`（0xff3b）');
  assert.notEqual(product, degraded, '两条夹具不能是同一串');

  assert.equal(onlyCard([subagentReply(product)]).latest, '分身回执：正文第一句', '生产形状（半角）');
  assert.equal(
    onlyCard([subagentReply(degraded)]).latest,
    '分身回执：正文第一句',
    'D233 降级过的正文（全角，防御性）',
  );
});

test('工单交付回执卡（app.task-card）的摘要同样剥 markdown', () => {
  const card = onlyCard([
    entry({
      kind: 'app.task-card',
      role: 'task-card',
      taskId: 't1',
      title: '写周报',
      status: 'completed',
      cardDirection: 'inbound',
      phase: 'delivered',
      summary: '## 结论\n\n**已合并** `main` 上的第 3 个提交',
    }),
  ]);

  assert.match(card.latest, /交付回执：结论 已合并 main 上的第 3 个提交/);
  assert.equal(card.latest.includes('**'), false);
  assert.equal(card.latest.includes('##'), false);
});

test('长正文截断成一行（折叠态不撑高卡片）', () => {
  const long = '结论：' + '很长的正文。'.repeat(80);
  const card = onlyCard([subagentReply(`［分身 #sa1 完成] 修 4 个 UX 问题\n\n${long}`)]);

  assert.equal(card.latest.includes('\n'), false, '永远一行');
  assert.ok(card.latest.length <= 180, `折叠摘要不该超过一行（实际 ${card.latest.length}）`);
  assert.match(card.latest, /…$/, '截断处有省略号，不是硬切');
});
