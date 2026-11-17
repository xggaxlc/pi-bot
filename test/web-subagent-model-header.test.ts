/**
 * 分身详情顶部（`BotHandoffDialog`）模型与思考等级展示测试：
 * 1. `subagentAsTask` 保留分身的 `model` / `thinkingLevel`（缺失时安全省略）；
 * 2. `resolveSubagentModelLabel` 优先按模型目录格式化名称，未命中目录时退回 `modelId`；
 * 3. `BotHandoffDialog` 顶部在分身场景渲染模型名与思考等级胶囊，非分身工单与缺失元数据历史行不误画。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');
const { SubagentsSection } = await importWeb<{ SubagentsSection: any }>('features/inspector/SubagentsSection');
const { setSubagentRuns } = await importWeb<{ setSubagentRuns: (botId: string, runs: any[]) => void }>('store/state');
const { subagentAsTask, resolveSubagentModelLabel, meaningfulProgress } = await importWeb<{
  subagentAsTask: (run: any) => any;
  resolveSubagentModelLabel: (model: any, availableModels: any[]) => string;
  meaningfulProgress: (progress?: string | null) => string;
}>('features/chat/handoff/handoffDescribe');

const T0 = 1_700_000_000_000;
const BOT = {
  id: 'bot-dev',
  name: 'pi-bot·Dev',
  title: '开发',
  avatar: { color: '#3b82f6' },
};

const CATALOG = [
  {
    id: 'cpa/gpt-5.4',
    name: 'GPT-5.4',
    provider: 'magpie',
    thinkingLevels: ['low', 'medium', 'high'],
  },
];

const baseSubagentRun = (over: Record<string, unknown> = {}) => ({
  id: 'sa_header_001',
  botId: BOT.id,
  parentConversationId: '1',
  subagentConversationId: null,
  runtimeTaskId: null,
  continueOf: null,
  round: 1,
  title: '排查 subagent 模型透传',
  spec: '检查参数透传与头部展示',
  status: 'completed',
  progress: '已完成',
  result: '完成',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: T0,
  ...over,
});

test('subagentAsTask 与 resolveSubagentModelLabel：透传模型配置并格式化显示名', () => {
  const plain = subagentAsTask(baseSubagentRun());
  assert.equal('model' in plain, false);
  assert.equal('thinkingLevel' in plain, false);

  const enriched = subagentAsTask(
    baseSubagentRun({
      model: { provider: 'magpie', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
    }),
  );
  assert.deepEqual(enriched.model, { provider: 'magpie', modelId: 'cpa/gpt-5.4' });
  assert.equal(enriched.thinkingLevel, 'high');

  assert.equal(resolveSubagentModelLabel(enriched.model, CATALOG), 'GPT-5.4（cpa）');
  assert.equal(
    resolveSubagentModelLabel({ provider: 'custom', modelId: 'local-qwen-32b' }, CATALOG),
    'local-qwen-32b',
  );
  assert.equal(resolveSubagentModelLabel(undefined, CATALOG), '');
});

test('BotHandoffDialog：分身详情顶部展示当前模型与思考等级；非分身与历史无元数据行不显示', async () => {
  const subagentTask = subagentAsTask(
    baseSubagentRun({
      model: { provider: 'magpie', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
    }),
  );

  const html = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: subagentTask,
      fromBot: BOT,
      toBot: BOT,
      allBots: [BOT],
      availableModels: CATALOG,
    }),
  );

  assert.match(html, /role="dialog"/);
  assert.match(html, /data-testid="subagent-model-badge"/);
  assert.match(html, /title="magpie\/cpa\/gpt-5\.4"/);
  assert.match(html, /GPT-5\.4（cpa）/);
  assert.match(html, /data-testid="subagent-thinking-badge"/);
  assert.match(html, />High</);

  const legacyHtml = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: subagentAsTask(baseSubagentRun()),
      fromBot: BOT,
      toBot: BOT,
      allBots: [BOT],
      availableModels: CATALOG,
    }),
  );
  assert.equal(legacyHtml.includes('data-testid="subagent-model-badge"'), false);
  assert.equal(legacyHtml.includes('data-testid="subagent-thinking-badge"'), false);

  const assignmentHtml = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: {
        ...subagentTask,
        id: 't_board_task_1',
      },
      fromBot: BOT,
      toBot: BOT,
      allBots: [BOT],
      availableModels: CATALOG,
    }),
  );
  assert.equal(assignmentHtml.includes('data-testid="subagent-model-badge"'), false);
  assert.equal(assignmentHtml.includes('data-testid="subagent-thinking-badge"'), false);
});

test('SubagentsSection：分身卡片展示执行模型与思考等级，不再重复渲染「私有分身」与当前 Bot 名', async () => {
  setSubagentRuns(BOT.id, [
    baseSubagentRun({
      id: 'sa_card_0001',
      status: 'running',
      progress: '正在检查构建输出',
      model: { provider: 'magpie', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
    }),
    baseSubagentRun({
      id: 'sa_card_0002',
      status: 'queued',
      progress: '排队中',
    }),
  ]);

  try {
    const html = await renderUi(
      h(SubagentsSection, {
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        availableModels: CATALOG,
        defaultOpen: true,
        onSelectTask: () => {},
      }),
    );

    assert.equal(html.includes('私有分身'), false, '卡片不应再渲染冗余的「私有分身」徽标');
    // BOT.name 只允许在区块副标题（「pi-bot·Dev 的并行子任务」）出现一次，不能在卡片内重复出现
    assert.equal((html.match(/pi-bot·Dev/g) ?? []).length, 1, '卡片内不应重复当前 Bot 名称');

    assert.equal((html.match(/data-testid="subagent-card-model-badge"/g) ?? []).length, 1);
    assert.match(html, /title="magpie\/cpa\/gpt-5\.4"/);
    assert.match(html, /GPT-5\.4（cpa）/);
    assert.equal((html.match(/data-testid="subagent-card-thinking-badge"/g) ?? []).length, 1);
    assert.match(html, />High</);
    assert.ok(html.includes('#0001'));
    assert.ok(html.includes('#0002'));
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('SubagentsSection：默认折叠但标题栏仍展示当前运行中的分身与进行中徽标', async () => {
  setSubagentRuns(BOT.id, [
    baseSubagentRun({
      id: 'sa_collapsed_1',
      title: '核对线上构建日志',
      status: 'running',
    }),
    baseSubagentRun({
      id: 'sa_collapsed_2',
      title: '历史已完成任务',
      status: 'completed',
    }),
  ]);

  try {
    const html = await renderUi(
      h(SubagentsSection, {
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        availableModels: CATALOG,
        onSelectTask: () => {},
      }),
    );

    assert.match(html, /data-inspector-section="subagents"[\s\S]*aria-expanded="false"/, '后台分身默认折叠');
    assert.ok(html.includes('正在执行：核对线上构建日志'), '折叠态标题栏应显示运行中的分身标题');
    assert.ok(html.includes('1 进行中'), '折叠态徽标应显示进行中数量');
    assert.equal(html.includes('查看执行过程'), false, '折叠时不渲染展开态卡片正文');
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('SubagentsSection：进行中卡片不重复展示「执行中」或兜底占位块，仅保留具体 progress', async () => {
  setSubagentRuns(BOT.id, [
    baseSubagentRun({
      id: 'sa_generic_1',
      title: 'Review 外部 PR #381',
      status: 'running',
      progress: '执行中',
      model: { provider: 'magpie', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'max',
    }),
    baseSubagentRun({
      id: 'sa_generic_2',
      title: '旧占位词任务',
      status: 'running',
      progress: '后台执行中',
    }),
    baseSubagentRun({
      id: 'sa_empty_3',
      title: '空进度任务',
      status: 'running',
      progress: '',
    }),
  ]);

  try {
    const html = await renderUi(
      h(SubagentsSection, {
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        availableModels: CATALOG,
        defaultOpen: true,
        onSelectTask: () => {},
      }),
    );

    assert.match(html, /进行中/, '卡片右上角与区块标题保留「进行中」状态');
    assert.equal(html.includes('执行中'), false, '卡片内不应再出现冗余的「执行中」状态块');
    assert.equal(html.includes('后台执行中'), false, '卡片内不应出现「后台执行中」');
    assert.equal(html.includes('正在后台处理中'), false, '卡片内不应出现「正在后台处理中…」兜底块');
    assert.equal(html.includes('lucide-activity'), false, '无具体进度时不渲染心跳进度行');
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('SubagentsSection：进行中卡片有具体 progress 时仍展示；meaningfulProgress 过滤通用占位词', async () => {
  assert.equal(meaningfulProgress('执行中'), '');
  assert.equal(meaningfulProgress('后台执行中'), '');
  assert.equal(meaningfulProgress('  \n '), '');
  assert.equal(meaningfulProgress('正在检查构建输出'), '正在检查构建输出');

  setSubagentRuns(BOT.id, [
    baseSubagentRun({
      id: 'sa_real_prog',
      title: '构建验证',
      status: 'running',
      progress: '正在检查构建输出',
    }),
  ]);

  try {
    const html = await renderUi(
      h(SubagentsSection, {
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        availableModels: CATALOG,
        defaultOpen: true,
        onSelectTask: () => {},
      }),
    );

    assert.ok(html.includes('正在检查构建输出'), '具体 progress 照旧可见');
    assert.ok(html.includes('lucide-activity'), '有具体 progress 时保留心跳图标');
    assert.equal(html.includes('执行中'), false);
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});


