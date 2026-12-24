/**
 * 运行态进度不重复：顶部已有「进行中」徽标，只显示任务本身的真实进展。
 *
 * 现场：`assign.ts` 派发后写入 `progress = '已派发，正在开任务会话'`，之后没有代码覆盖它；
 * 任务详情、分身列表、协作列表的 running 分支又把它原样画成一行提示，于是同一条状态说了两遍。
 * 这里锁定三件事：
 *   1. `meaningfulProgress` 把派发阶段的流程占位当作「没有进展」；
 *   2. 三处 running 卡片整块不渲染这句话，具体进展（「第 3 轮」「正在读取文件」）照常显示；
 *   3. completed / failed / timeout / queued 的兜底文案不受这个过滤器影响。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

const { HandoffOutcomeCards, HandoffQueuedCard } = await importWeb<{
  HandoffOutcomeCards: any;
  HandoffQueuedCard: any;
}>('features/chat/handoff/HandoffOutcomeCards');
const { SubagentsSection } = await importWeb<{ SubagentsSection: any }>('features/inspector/SubagentsSection');
const { CollaborationsSection } = await importWeb<{ CollaborationsSection: any }>(
  'features/inspector/CollaborationsSection',
);
const { setSubagentRuns } = await importWeb<{ setSubagentRuns: (botId: string, runs: any[]) => void }>('store/state');
const { meaningfulProgress } = await importWeb<{ meaningfulProgress: (progress?: string | null) => string }>(
  'features/chat/handoff/handoffDescribe',
);

const T0 = 1_700_000_000_000;
const BOT = { id: 'bot-a', name: '平台维护' };
const PEER = { id: 'bot-b', name: 'AI对话采集' };

const task = (over: Record<string, unknown> = {}): any => ({
  id: 't1',
  title: '写周报',
  spec: '要什么',
  priority: 'normal',
  status: 'running',
  fromBotId: BOT.id,
  fromConversationId: '1',
  toBotId: PEER.id,
  conversationId: '2',
  taskConversationId: '3',
  runtimeTaskId: '12',
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
  ...over,
});

const subagentRun = (over: Record<string, unknown> = {}): any => ({
  id: 'sa-progress-1',
  botId: BOT.id,
  parentConversationId: '1',
  subagentConversationId: null,
  runtimeTaskId: null,
  continueOf: null,
  round: 1,
  title: '排查构建日志',
  spec: '检查构建输出',
  status: 'running',
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
  ...over,
});

const renderHandoff = (current: any): Promise<string> =>
  renderUi(h(HandoffOutcomeCards, { current, allBots: [BOT, PEER], onOpenBot: () => {} }));

const renderSubagents = (runs: any[]): Promise<string> => {
  setSubagentRuns(BOT.id, runs);
  return renderUi(
    h(SubagentsSection, {
      tasks: [],
      allBots: [BOT],
      activeBot: BOT,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );
};

const renderCollaborations = (tasks: any[]): Promise<string> =>
  renderUi(
    h(CollaborationsSection, {
      tasks,
      allBots: [BOT, PEER],
      activeBot: BOT,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

function textOf(node: any): string {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node) return '';
  if (node.props?.children !== undefined) return textOf(node.props.children);
  return node.children !== undefined ? textOf(node.children) : '';
}

/** 打开归档区，让 completed/failed 卡片真正进入 SSR 之外的渲染树。 */
function renderArchivedSubagents(runs: any[]): { text: string; cleanup: () => void } {
  setSubagentRuns(BOT.id, runs);
  const restore = installMinimalDom();
  const doc = (globalThis as any).document;
  Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
  const tree = renderElement(
    h(SubagentsSection, {
      tasks: [],
      allBots: [BOT],
      activeBot: BOT,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );
  const cleanup = () => {
    tree.unmount();
    restore();
    setSubagentRuns(BOT.id, []);
  };
  try {
    const toggle = tree.root
      .findAll((node: any) => node.type === 'button')
      .find((node: any) => textOf(node.props.children).includes('查看历史分身'));
    assert.ok(toggle, '归档开关应渲染');
    renderer.act(() => toggle.props.onClick());
    return { text: tree.json(), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

test('meaningfulProgress：派发阶段的流程占位一律返回空', () => {
  for (const text of [
    '已派发，正在开任务会话',
    '  已派发，正在开任务会话 \n',
    '已派发, 正在创建任务会话',
    '已派发，正在准备执行会话',
    '正在创建任务会话',
    '任务已派发，等待执行方接单',
    '已派发，正在执行',
    '已派发',
    '派发中',
  ]) {
    assert.equal(meaningfulProgress(text), '', `应过滤：${JSON.stringify(text)}`);
  }
});

test('meaningfulProgress：具体进展与「排队中」仍原样返回', () => {
  for (const text of [
    '第 3 轮 · 正在跑门禁',
    '排队中',
    '正在读取文件',
    '已派发 3 个子任务，正在并行处理',
    '正在创建迁移脚本',
    '正在等待你确认',
    '等待用户确认',
    '已通知你',
  ]) {
    assert.equal(meaningfulProgress(text), text, `不应过滤：${JSON.stringify(text)}`);
  }
});

test('HandoffOutcomeCards：running 下派发占位整块消失，具体进度保留', async () => {
  const generic = await renderHandoff(task({ progress: '已派发，正在开任务会话' }));
  assert.equal(generic.trim(), '', '派发占位没有信息量，整块提示条不渲染');

  const specific = await renderHandoff(task({ progress: '第 3 轮 · 正在跑门禁' }));
  assert.match(specific, /第 3 轮 · 正在跑门禁/);
  assert.match(specific, /animate-spin/);
});

test('SubagentsSection：running 下派发占位不渲染，具体进度仍显示', async () => {
  try {
    const html = await renderSubagents([
      subagentRun({ id: 'sa-generic', progress: '已派发，正在开任务会话' }),
      subagentRun({ id: 'sa-specific', title: '真实进展', progress: '第 3 轮 · 正在读取文件' }),
    ]);
    assert.match(html, /进行中/);
    assert.equal(html.includes('已派发，正在开任务会话'), false, '进行中卡片不应出现派发占位');
    assert.ok(html.includes('第 3 轮 · 正在读取文件'), '具体进展照旧可见');
    assert.equal((html.match(/lucide-activity/g) ?? []).length, 1, '只有具体进展那张卡有进度行');
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('CollaborationsSection：running 下派发占位不渲染，具体进度仍显示', async () => {
  const html = await renderCollaborations([
    task({ id: 't-generic', progress: '已派发，正在开任务会话' }),
    task({ id: 't-specific', progress: '第 3 轮 · 正在读取文件' }),
  ]);
  assert.match(html, /进行中/);
  assert.equal(html.includes('已派发，正在开任务会话'), false, '进行中协作卡片不应出现派发占位');
  assert.ok(html.includes('第 3 轮 · 正在读取文件'), '具体进展照旧可见');
  assert.equal((html.match(/lucide-activity/g) ?? []).length, 1, '只有具体进展那张卡有进度行');
});

test('HandoffOutcomeCards：completed / failed / timeout 的兜底文案不变', async () => {
  const completed = await renderHandoff(
    task({ status: 'completed', progress: '', result: '', completedAt: T0 + 1_000 }),
  );
  assert.match(completed, /任务执行结论/);
  assert.match(completed, /已顺利交付目标产物/);

  const failed = await renderHandoff(task({ status: 'failed', progress: '', error: '', completedAt: T0 + 1_000 }));
  assert.match(failed, /执行失败/);
  assert.match(failed, /执行遇到错误中断/);

  const timedOut = await renderHandoff(task({ status: 'timeout', progress: '', completedAt: T0 + 1_000 }));
  assert.match(timedOut, /执行超时/);
  assert.match(timedOut, /后台执行超出指定时限/);
});

test('HandoffQueuedCard / SubagentsSection / CollaborationsSection：queued 兜底文案不变', async () => {
  const queuedCard = await renderUi(h(HandoffQueuedCard));
  assert.match(queuedCard, /等待开始执行调度/);

  try {
    const subagents = await renderSubagents([subagentRun({ status: 'queued', progress: '' })]);
    assert.match(subagents, /排队中/);
    assert.match(subagents, /排队等待执行…/);
  } finally {
    setSubagentRuns(BOT.id, []);
  }

  const collaborations = await renderCollaborations([task({ status: 'queued', progress: '' })]);
  assert.match(collaborations, /排队中/);
  assert.match(collaborations, /排队等待协同执行…/);
});

test('SubagentsSection：归档卡片不再重复状态（右上角徽标已有，兜底行不再画）', () => {
  const { text, cleanup } = renderArchivedSubagents([
    subagentRun({ id: 'sa-done', status: 'completed', progress: '', completedAt: T0 + 1_000 }),
    subagentRun({ id: 'sa-failed', status: 'failed', progress: '', error: '', completedAt: T0 + 1_000 }),
  ]);
  try {
    // 用户口径：同一个状态不显示两次。右上角徽标算一次，下面那行兜底「已完成」删掉。
    assert.equal((text.match(/已完成/g) ?? []).length, 1, 'completed 卡片只在徽标里说一次「已完成」');
    assert.match(text, /执行中断或失败/);
  } finally {
    cleanup();
  }
});
