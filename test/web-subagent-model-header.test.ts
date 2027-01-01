/**
 * 分身与跨 Bot 任务卡片的模型、思考等级与上下文大小展示测试：
 * 1. `subagentAsTask` 保留分身的 `model` / `thinkingLevel` / `contextTokens` / `contextWindow`（缺失时安全省略）；
 * 2. `resolveWorkModelLabel`（`resolveSubagentModelLabel`）/ `resolveWorkContextWindow` / `formatWorkContext` 正确解析目录、窗口与配色档位；
 * 3. `BotHandoffDialog` 顶部对分身与跨 Bot 任务统一渲染模型名、思考等级与上下文胶囊（无元数据历史行不误画）；
 * 4. `SubagentsSection`、`CollaborationsSection` 与时间线 `WorkCard`（跨 Bot 任务与分身）统一渲染对应元信息胶囊。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');
const { SubagentsSection } = await importWeb<{ SubagentsSection: any }>('features/inspector/SubagentsSection');
const { CollaborationsSection } = await importWeb<{ CollaborationsSection: any }>('features/inspector/CollaborationsSection');
const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { setSubagentRuns } = await importWeb<{ setSubagentRuns: (botId: string, runs: any[]) => void }>('store/state');
const {
  subagentAsTask,
  resolveSubagentModelLabel,
  resolveWorkModelLabel,
  resolveWorkContextWindow,
  formatWorkContext,
  meaningfulProgress,
} = await importWeb<{
  subagentAsTask: (run: any) => any;
  resolveSubagentModelLabel: (model: any, availableModels: any[]) => string;
  resolveWorkModelLabel: (model: any, availableModels: any[], acpAgents?: any[]) => string;
  resolveWorkContextWindow: (model: any, explicitWindow: number | undefined, availableModels: any[]) => number | undefined;
  formatWorkContext: (contextTokens: number | undefined, contextWindow: number | undefined) => {
    label: string;
    title: string;
    tone: 'neutral' | 'warn' | 'danger';
  } | null;
  meaningfulProgress: (progress?: string | null) => string;
}>('features/chat/handoff/handoffDescribe');

const T0 = 1_700_000_000_000;
const BOT = {
  id: 'bot-dev',
  name: 'pi-bot·Dev',
  title: '开发',
  avatar: { color: '#3b82f6' },
};
const PEER = {
  id: 'bot-ops',
  name: '运维工程师',
  title: '运维',
  avatar: { color: '#10b981' },
};

const CATALOG = [
  {
    id: 'cpa/gpt-5.4',
    name: 'GPT-5.4',
    provider: 'team-gateway',
    contextWindow: 128_000,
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

const baseBoardTask = (over: Record<string, unknown> = {}) => ({
  id: 't_board_task_1',
  title: '核对线上监控阈值',
  spec: '检查告警指标与阈值配置',
  priority: 'normal',
  status: 'running',
  fromBotId: BOT.id,
  fromConversationId: '1',
  toBotId: PEER.id,
  conversationId: '2',
  taskConversationId: '3',
  runtimeTaskId: '12',
  depth: 1,
  progress: '正在检查配置文件',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
  ...over,
});

test('subagentAsTask 与元数据解析辅助函数：保留模型/等级/上下文并正确计算档位', () => {
  const plain = subagentAsTask(baseSubagentRun());
  assert.equal('model' in plain, false);
  assert.equal('thinkingLevel' in plain, false);
  assert.equal('contextTokens' in plain, false);
  assert.equal('contextWindow' in plain, false);

  const enriched = subagentAsTask(
    baseSubagentRun({
      model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
      contextTokens: 24_500,
      contextWindow: 128_000,
    }),
  );
  assert.deepEqual(enriched.model, { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' });
  assert.equal(enriched.thinkingLevel, 'high');
  assert.equal(enriched.contextTokens, 24_500);
  assert.equal(enriched.contextWindow, 128_000);

  assert.equal(resolveWorkModelLabel(enriched.model, CATALOG), 'GPT-5.4');
  assert.equal(resolveSubagentModelLabel(enriched.model, CATALOG), 'GPT-5.4');
  assert.equal(
    resolveWorkModelLabel({ provider: 'custom', modelId: 'local-qwen-32b' }, CATALOG),
    'local-qwen-32b',
  );
  assert.equal(resolveWorkModelLabel(undefined, CATALOG), '');

  assert.equal(resolveWorkContextWindow(enriched.model, undefined, CATALOG), 128_000);
  assert.equal(resolveWorkContextWindow(enriched.model, 64_000, CATALOG), 64_000);

  assert.equal(formatWorkContext(undefined, 128_000), null);
  assert.equal(formatWorkContext(0, 128_000), null);
  assert.deepEqual(formatWorkContext(24_500, 128_000), {
    label: '24.5k / 128k',
    title: '上下文已用 24.5k / 128k（19%）',
    tone: 'neutral',
  });
  assert.deepEqual(formatWorkContext(80_000, 100_000), {
    label: '80.0k / 100k',
    title: '上下文已用 80.0k / 100k（80%）',
    tone: 'warn',
  });
  assert.deepEqual(formatWorkContext(90_000, 100_000), {
    label: '90.0k / 100k',
    title: '上下文已用 90.0k / 100k（90%）',
    tone: 'danger',
  });
  assert.deepEqual(formatWorkContext(12_300, undefined), {
    label: '12.3k',
    title: '上下文已用 12.3k tokens',
    tone: 'neutral',
  });
});

test('BotHandoffDialog：分身与跨 Bot 任务顶部统一展示模型、思考等级与上下文大小；历史无元数据行不显示', async () => {
  const subagentTask = subagentAsTask(
    baseSubagentRun({
      model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
      contextTokens: 24_500,
      contextWindow: 128_000,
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
  const headerStart = html.indexOf('data-handoff-header=""');
  const metaStart = html.indexOf('data-handoff-meta=""');
  assert.ok(headerStart > 0, '顶部 Header 须标记 data-handoff-header');
  assert.ok(metaStart > headerStart, '信息块 data-handoff-meta 须位于顶部 Header 内第一行之后');
  const dialogOpenEnd = html.indexOf('>', html.indexOf('role="dialog"'));
  const srOnlyTitleMatch = /<h2[^>]*class="sr-only"[^>]*>[^<]+<\/h2>/.exec(html.slice(dialogOpenEnd, headerStart));
  assert.ok(srOnlyTitleMatch, 'Dialog.Title sr-only 须保留在 Header 之前作为无障碍标题');
  assert.ok(srOnlyTitleMatch[0].includes('pi-bot·Dev · 任务执行'), 'sr-only 标题文案不变');
  const metaHtmlEnd = html.indexOf('class="chat-stream', metaStart);
  assert.ok(metaHtmlEnd > metaStart, 'data-handoff-meta 须位于滚动主体之前');
  const row1Html = html.slice(headerStart, metaStart);
  const metaHtml = html.slice(metaStart, metaHtmlEnd);
  assert.match(row1Html, /data-avatar-container=""/, '头像须位于第一行');
  assert.match(row1Html, /pi-bot·Dev · 任务执行/, '执行方标题须位于第一行');
  assert.match(row1Html, /已完成/, '状态徽标须位于第一行');
  assert.match(row1Html, /aria-label="关闭控制台"/, '关闭按钮须位于第一行右侧');
  assert.equal(row1Html.includes('data-testid="handoff-model-badge"'), false, '模型胶囊不应再挤在第一行');
  assert.equal(row1Html.includes('data-testid="handoff-thinking-badge"'), false, '思考胶囊不应再挤在第一行');
  assert.equal(row1Html.includes('data-testid="handoff-context-badge"'), false, '上下文胶囊不应再挤在第一行');
  assert.equal(row1Html.includes('任务 #'), false, '任务号不应再挤在第一行');
  assert.match(metaHtml, /data-testid="handoff-model-badge"/);
  assert.match(metaHtml, /title="team-gateway\/cpa\/gpt-5\.4"/);
  assert.match(metaHtml, /GPT-5\.4/);
  assert.match(metaHtml, /data-testid="handoff-thinking-badge"/);
  assert.match(metaHtml, />High</);
  assert.match(metaHtml, /data-testid="handoff-context-badge"/);
  assert.match(metaHtml, />24\.5k \/ 128k</);
  assert.match(metaHtml, /任务 #sa_header_00/, '任务号与标题须在独立信息块内');

  const assignmentHtml = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: baseBoardTask({
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'medium',
        contextTokens: 90_000,
        contextWindow: 100_000,
      }),
      fromBot: BOT,
      toBot: PEER,
      allBots: [BOT, PEER],
      availableModels: CATALOG,
    }),
  );
  const assignHeaderStart = assignmentHtml.indexOf('data-handoff-header=""');
  const assignMetaStart = assignmentHtml.indexOf('data-handoff-meta=""');
  assert.ok(assignHeaderStart > 0 && assignMetaStart > assignHeaderStart);
  const assignMetaEnd = assignmentHtml.indexOf('class="chat-stream', assignMetaStart);
  assert.ok(assignMetaEnd > assignMetaStart);
  const assignRow1Html = assignmentHtml.slice(assignHeaderStart, assignMetaStart);
  const assignMetaHtml = assignmentHtml.slice(assignMetaStart, assignMetaEnd);
  assert.match(assignRow1Html, /运维工程师 · 任务执行/, '跨 Bot 任务第一行仍展示执行方与任务执行');
  assert.match(assignRow1Html, /执行中/, '跨 Bot 任务第一行展示状态徽标');
  assert.equal(assignRow1Html.includes('data-testid="handoff-model-badge"'), false, '跨 Bot 模型胶囊不挤在第一行');
  assert.equal(assignRow1Html.includes('任务 #'), false, '跨 Bot 任务号不挤在第一行');
  assert.equal(assignRow1Html.includes('data-testid="work-detail-elapsed"'), false, '跨 Bot 耗时胶囊不挤在第一行');
  assert.match(assignMetaHtml, /data-testid="work-detail-elapsed"/, '进行中任务的耗时须位于 meta 信息块内');
  assert.match(assignMetaHtml, /data-testid="handoff-model-badge"/);
  assert.match(assignMetaHtml, /GPT-5\.4/);
  assert.match(assignMetaHtml, /data-testid="handoff-thinking-badge"/);
  assert.match(assignMetaHtml, />Medium</);
  assert.match(assignMetaHtml, /data-testid="handoff-context-badge"/);
  assert.match(assignMetaHtml, />90\.0k \/ 100k</);
  assert.match(assignMetaHtml, /text-rose-700/, '>85% 使用高危红色档位');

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
  assert.match(legacyHtml, /data-handoff-meta=""/, '无元数据时仍保留任务号/标题信息块');
  assert.equal(legacyHtml.includes('data-testid="handoff-model-badge"'), false);
  assert.equal(legacyHtml.includes('data-testid="handoff-thinking-badge"'), false);
  assert.equal(legacyHtml.includes('data-testid="handoff-context-badge"'), false);

  const legacyAssignmentHtml = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: baseBoardTask(),
      fromBot: BOT,
      toBot: PEER,
      allBots: [BOT, PEER],
      availableModels: CATALOG,
    }),
  );
  assert.match(legacyAssignmentHtml, /data-handoff-meta=""/, '跨 Bot 历史无元数据时仍保留任务号/标题信息块');
  assert.equal(legacyAssignmentHtml.includes('data-testid="handoff-model-badge"'), false);
  assert.equal(legacyAssignmentHtml.includes('data-testid="handoff-thinking-badge"'), false);
  assert.equal(legacyAssignmentHtml.includes('data-testid="handoff-context-badge"'), false);
});

test('SubagentsSection：分身卡片展示执行模型、思考等级与上下文大小，不再重复渲染「私有分身」与当前 Bot 名', async () => {
  setSubagentRuns(BOT.id, [
    baseSubagentRun({
      id: 'sa_card_0001',
      status: 'running',
      progress: '正在检查构建输出',
      model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
      thinkingLevel: 'high',
      contextTokens: 24_500,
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
    assert.match(html, /title="team-gateway\/cpa\/gpt-5\.4"/);
    assert.match(html, /GPT-5\.4/);
    assert.equal((html.match(/data-testid="subagent-card-thinking-badge"/g) ?? []).length, 1);
    assert.match(html, />High</);
    assert.equal((html.match(/data-testid="subagent-card-context-badge"/g) ?? []).length, 1);
    assert.match(html, />24\.5k \/ 128k</, '缺 contextWindow 时应回落模型目录 128k');
    assert.ok(html.includes('#0001'));
    assert.ok(html.includes('#0002'));
  } finally {
    setSubagentRuns(BOT.id, []);
  }
});

test('CollaborationsSection：跨智能体协作卡片展示模型、思考等级与上下文大小；历史无元数据行不渲染', async () => {
  const html = await renderUi(
    h(CollaborationsSection, {
      tasks: [
        baseBoardTask({
          id: 't_collab_meta_1',
          model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
          thinkingLevel: 'medium',
          contextTokens: 78_000,
          contextWindow: 128_000,
        }),
        baseBoardTask({
          id: 't_collab_legacy_2',
          title: '历史任务',
        }),
      ],
      allBots: [BOT, PEER],
      activeBot: BOT,
      availableModels: CATALOG,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  assert.equal((html.match(/data-testid="collab-card-model-badge"/g) ?? []).length, 1);
  assert.match(html, /GPT-5\.4/);
  assert.equal((html.match(/data-testid="collab-card-thinking-badge"/g) ?? []).length, 1);
  assert.match(html, />Medium</);
  assert.equal((html.match(/data-testid="collab-card-context-badge"/g) ?? []).length, 1);
  assert.match(html, />78\.0k \/ 128k</);
  assert.match(html, /text-amber-700/, '60%-85% 应使用琥珀色预警档位');
});

test('WorkCard：时间线卡片在跨 Bot 任务与分身场景分别展示模型、思考等级与上下文大小', async () => {
  const crossCard = {
    taskId: 't_board_task_1',
    direction: 'inbound',
    peerBotId: BOT.id,
    title: '核对线上监控阈值',
    status: 'running',
    latest: '正在检查配置文件',
    stages: [],
  };
  const crossHtml = await renderUi(
    h(WorkCard, {
      card: crossCard,
      task: baseBoardTask({
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'high',
        contextTokens: 32_000,
        contextWindow: 128_000,
      }),
      peerBot: BOT,
      allBots: [BOT, PEER],
      availableModels: CATALOG,
    }),
  );
  assert.match(crossHtml, /data-testid="work-card-model-badge"/);
  assert.match(crossHtml, /GPT-5\.4/);
  assert.match(crossHtml, /data-testid="work-card-thinking-badge"/);
  assert.match(crossHtml, />High</);
  assert.match(crossHtml, /data-testid="work-card-context-badge"/);
  assert.match(crossHtml, />32\.0k \/ 128k</);

  const subagentCard = {
    taskId: 'sa_header_001',
    direction: 'subagent',
    title: '排查 subagent 模型透传',
    status: 'completed',
    latest: '完成',
    stages: [],
  };
  const subHtml = await renderUi(
    h(WorkCard, {
      card: subagentCard,
      subagentRun: baseSubagentRun({
        model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
        thinkingLevel: 'low',
        contextTokens: 16_000,
        contextWindow: 128_000,
      }),
      allBots: [BOT, PEER],
      availableModels: CATALOG,
    }),
  );
  assert.match(subHtml, /data-testid="work-card-model-badge"/);
  assert.match(subHtml, /data-testid="work-card-thinking-badge"/);
  assert.match(subHtml, />Low</);
  assert.match(subHtml, /data-testid="work-card-context-badge"/);
  assert.match(subHtml, />16\.0k \/ 128k</);

  const legacyHtml = await renderUi(
    h(WorkCard, {
      card: crossCard,
      task: baseBoardTask(),
      peerBot: BOT,
      allBots: [BOT, PEER],
      availableModels: CATALOG,
    }),
  );
  assert.equal(legacyHtml.includes('data-testid="work-card-model-badge"'), false);
  assert.equal(legacyHtml.includes('data-testid="work-card-thinking-badge"'), false);
  assert.equal(legacyHtml.includes('data-testid="work-card-context-badge"'), false);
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
      model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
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

test('Fix 3: resolveWorkModelLabel 解析 acp:<agentId> 模型显示名，formatThreadEntry 投影 app.acp-reply telemetry', async () => {
  const acpAgents = [
    {
      id: 'cc-remote',
      name: 'CC Remote',
      models: [{ id: 'opus', name: 'Opus 5.6' }],
    },
  ];
  assert.equal(
    resolveWorkModelLabel({ provider: 'acp:cc-remote', modelId: 'opus' }, CATALOG, acpAgents),
    'Opus 5.6',
  );
  assert.equal(
    resolveWorkModelLabel({ provider: 'acp:cc-remote', modelId: 'opus' }, CATALOG),
    'opus',
  );

  const { formatThreadEntry } = await import('../src/runtime/live-view/entries.js');
  const formatted = formatThreadEntry(
    {
      id: 'e-acp-1',
      kind: 'app.acp-reply',
      data: {
        text: 'hello',
        agentId: 'cc-remote',
        model: 'opus',
        durationMs: 2500,
        ttftMs: 500,
        toolCallCount: 2,
        usage: { input: 1000, output: 100, cacheRead: 3000, cacheWrite: 0 },
      },
      createdAt: T0,
    } as never,
    {
      conversationId: 'conv-1',
      attachmentsFor: () => undefined,
      dispatchToolName: 'send_task',
    },
  );
  assert.equal(formatted?.role, 'assistant');
  assert.equal(formatted?.telemetry?.model, 'opus');
  assert.equal(formatted?.telemetry?.provider, 'acp:cc-remote');
  assert.equal(formatted?.telemetry?.inputTokens, 4000);
  assert.equal(formatted?.telemetry?.outputTokens, 100);
  assert.equal(formatted?.telemetry?.cacheReadTokens, 3000);
  assert.equal(formatted?.telemetry?.cacheHitRatio, 0.75);
  assert.equal(formatted?.telemetry?.tokensPerSecond, 50);
  assert.equal(formatted?.telemetry?.durationMs, 2500);
  assert.equal(formatted?.telemetry?.ttftMs, 500);
  assert.equal(formatted?.telemetry?.toolCallCount, 2);
});

test('Fix 4 UI: BotHandoffDialog / ChatArea 仅在 supportsSteering === true 时启用 steer 按钮条件', async () => {
  const { readWebSource } = await import('./helpers/web.js');
  const chatAreaSrc = readWebSource('features/chat/ChatArea.tsx');
  const composerDockSrc = readWebSource('features/chat/area/ChatComposerDock.tsx');
  const dialogSrc = readWebSource('features/chat/BotHandoffDialog.tsx');
  assert.match(chatAreaSrc, /a\.id === activeBot\.acpAgentId && a\.supportsSteering === true/);
  assert.match(composerDockSrc, /onSteerQueue=\{canSteerQueue \? onSteerQueue : undefined\}/);
  assert.match(dialogSrc, /a\.id === executorBot\.acpAgentId && a\.supportsSteering === true/);
  assert.match(dialogSrc, /onSteerQueue=\{canSteerQueue \? handleSteerQueue : undefined\}/);
});


