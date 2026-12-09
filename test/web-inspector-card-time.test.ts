/**
 * 工作台卡片时间（2026-11）：「后台分身」与「智能体协作」卡片不再显示「刚刚 / N 分钟前」，改成绝对时间。
 *
 * 背景：这两张卡片是长驻的，而任务运行中每来一次 progress 都会刷新 `updatedAt`，旧实现
 * `formatRelativeTime(task.updatedAt || task.createdAt)` 于是永远渲染「刚刚」——看起来像坏了，
 * 也读不出这活是什么时候开的。口径收到 `handoffDescribe.workCardTimeLabel` 一处。
 *
 * 判据：
 * 1. `workCardTimeLabel`：运行中 / 排队中取 `createdAt`（何时开始，不随进度抖动）；
 *    已归档取 `completedAt`（何时结束），缺失退回 `updatedAt`（最后一次活动＝收尾时刻）；没有时间戳返回空串。
 * 2. 两张卡片真渲染（SSR）出来的时间文本就是绝对时间（`formatTime`：今天 HH:mm / M月D日 HH:mm）：
 *    同一份数据（`updatedAt` = 现在、`createdAt` = 20 分钟前）下含「刚刚」「分钟前」「小时前」即回归。
 * 3. 负对照：把旧实现原样搬进测试，同样的输入确实返回「刚刚」——证明第 2 条能变红，不是恒真断言。
 * 4. 工作台面板目录里不再有第三份相对时间实现；聊天时间线的「刚刚」保持原样（另一套语义，liveClock 驱动）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, webSrcRoot } from './helpers/web.js';

// 中文时间断言必须显式锁定 zh-Hans，不能依赖机器浏览器语言。
const i18nForTest = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
i18nForTest.setLocalePreference('zh-Hans');

const { SubagentsSection } = await importWeb<{ SubagentsSection: any }>('features/inspector/SubagentsSection');
const { CollaborationsSection } = await importWeb<{ CollaborationsSection: any }>(
  'features/inspector/CollaborationsSection',
);
const { setSubagentRuns } = await importWeb<{ setSubagentRuns: (botId: string, runs: any[]) => void }>('store/state');
const { formatTime, workCardTimeLabel } = await importWeb<{
  formatTime: (ts?: number) => string;
  workCardTimeLabel: (task: any) => string;
}>('features/chat/handoff/handoffDescribe');

const NOW = Date.now();
/** 20 分钟前开的活：卡片该显示这个时刻，而不是「刚刚」。 */
const CREATED = NOW - 20 * 60 * 1000;

const BOT = { id: 'bot-dev', name: 'pi-bot·Dev', title: '开发', avatar: { color: '#3b82f6' } };
const PEER = { id: 'bot-ops', name: '运维工程师', title: '运维', avatar: { color: '#10b981' } };

const subagentRun = (over: Record<string, unknown> = {}) => ({
  id: 'sa_time_0001',
  botId: BOT.id,
  title: '检查构建输出',
  spec: '检查构建输出',
  status: 'running',
  progress: '正在检查构建输出',
  parentConversationId: 'conv-parent',
  createdAt: CREATED,
  updatedAt: NOW,
  ...over,
});

const boardTask = (over: Record<string, unknown> = {}) => ({
  id: 't_collab_time_1',
  title: '跨智能体任务',
  spec: '跨智能体任务',
  priority: 'normal',
  status: 'running',
  fromBotId: BOT.id,
  toBotId: PEER.id,
  conversationId: 'conv-parent',
  progress: '正在执行',
  createdAt: CREATED,
  updatedAt: NOW,
  ...over,
});

/** 从 SSR 结果里取某个 `data-testid` 节点的文本（去掉水合注释锚点）。 */
function textOfTestId(html: string, testId: string): string {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '');
  const matched = cleaned.match(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`));
  assert.ok(matched, `找不到 data-testid="${testId}"`);
  return matched![1].trim();
}

/** 旧实现原样搬过来（负对照用，不要在产品代码里复活它）。 */
function legacyFormatRelativeTime(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}

test('workCardTimeLabel：运行中取 createdAt，归档取 completedAt（缺失退回 updatedAt），没有时间戳返回空串', () => {
  // 运行中：进度在刷 updatedAt，但卡片显示的是「何时开始」
  assert.equal(workCardTimeLabel({ status: 'running', createdAt: CREATED, updatedAt: NOW }), formatTime(CREATED));
  assert.equal(workCardTimeLabel({ status: 'queued', createdAt: CREATED, updatedAt: NOW }), formatTime(CREATED));
  // 归档：优先完成时刻
  const completedAt = NOW - 60_000;
  assert.equal(
    workCardTimeLabel({ status: 'completed', createdAt: CREATED, updatedAt: NOW, completedAt }),
    formatTime(completedAt),
  );
  // 归档但没 completedAt（历史数据）：退回最后一次活动
  assert.equal(workCardTimeLabel({ status: 'failed', createdAt: CREATED, updatedAt: NOW }), formatTime(NOW));
  // 完全没有时间戳
  assert.equal(workCardTimeLabel({ status: 'running' }), '');
});

test('负对照：旧实现同样输入返回「刚刚」，新口径不会（证明下面的渲染断言能变红）', () => {
  const card = { status: 'running', createdAt: CREATED, updatedAt: NOW };
  assert.equal(legacyFormatRelativeTime(card.updatedAt || card.createdAt), '刚刚');
  assert.notEqual(workCardTimeLabel(card), '刚刚');
});

test('SubagentsSection：运行中的分身卡片渲染绝对时间，不是「刚刚」', async () => {
  setSubagentRuns(BOT.id, [subagentRun()]);
  try {
    const html = await renderUi(
      h(SubagentsSection, {
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        availableModels: [],
        defaultOpen: true,
        onSelectTask: () => {},
      }),
    );

    const shown = textOfTestId(html, 'subagent-card-time');
    assert.equal(shown, formatTime(CREATED), '卡片时间应等于 createdAt 对应的绝对时间');
    assert.match(shown, /^今天 \d{2}:\d{2}$|^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/, '必须是绝对时间格式');
    assert.doesNotMatch(html, /刚刚|分钟前|小时前/, '卡片上不得再出现相对时间');
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('CollaborationsSection：运行中的协作卡片渲染绝对时间，不是「刚刚」', async () => {
  const html = await renderUi(
    h(CollaborationsSection, {
      tasks: [boardTask(), boardTask({ id: 't_collab_time_2', status: 'queued', progress: '排队中' })],
      allBots: [BOT, PEER],
      activeBot: BOT,
      availableModels: [],
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  const shown = textOfTestId(html, 'collab-card-time');
  assert.equal(shown, formatTime(CREATED), '卡片时间应等于 createdAt 对应的绝对时间');
  assert.equal((html.match(/data-testid="collab-card-time"/g) ?? []).length, 2, '两张卡片各有一个时间');
  assert.doesNotMatch(html, /刚刚|分钟前|小时前/, '卡片上不得再出现相对时间');
});

test('工作台面板不再有相对时间实现；聊天时间线的「刚刚」保持原样', () => {
  const inspectorDir = path.join(webSrcRoot, 'features/inspector');
  const sources = fs
    .readdirSync(inspectorDir)
    .filter((name) => name.endsWith('.tsx') || name.endsWith('.ts'))
    .map((name) => ({ name, source: fs.readFileSync(path.join(inspectorDir, name), 'utf8') }));

  for (const { name, source } of sources) {
    assert.equal(source.includes("'刚刚'"), false, `${name} 不应再有相对时间文案`);
    assert.equal(source.includes('分钟前'), false, `${name} 不应再有相对时间文案`);
    assert.equal(source.includes('formatRelativeTime'), false, `${name} 不应再有本地相对时间实现`);
  }

  // 两张卡片都走共享口径（避免以后又各自复制一份）
  for (const name of ['SubagentsSection.tsx', 'CollaborationsSection.tsx']) {
    const source = sources.find((entry) => entry.name === name)!.source;
    assert.match(source, /workCardTimeLabel\(task\)/, `${name} 应通过 workCardTimeLabel 取时间`);
  }

  // 聊天侧「刚刚」是另一套语义（60s 内 + liveClock 驱动），明确保持不动
  assert.match(readWebSource('features/chat/entry/rowModel'), /return translate\('chat\.row\.justNow'\)/);
  assert.equal(readWebSource('features/chat/entry/rowModel').includes('formatRelativeTime'), false);
});
