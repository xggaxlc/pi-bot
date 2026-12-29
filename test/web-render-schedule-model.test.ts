import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  ScheduleModelField,
  formatScheduleModelSummary,
  normalizeAcpThinkingOptions,
  reconcileAcpThinkingOnModelChange,
  reconcileNativeThinkingOnModelChange,
} = await importWeb<{
  ScheduleModelField: any;
  formatScheduleModelSummary: (target: any, t: any) => string;
  normalizeAcpThinkingOptions: (options: any[]) => { id: string; label: string }[];
  reconcileAcpThinkingOnModelChange: (
    nextId: string,
    nextName: string,
    currentThinking: string,
    botBaseModelId: string,
    botPinnedName: string | undefined,
    acpModels: any[],
    agentThinkingLevels: any[],
  ) => string;
  reconcileNativeThinkingOnModelChange: (
    nextRef: string,
    currentThinking: string,
    botModelInfo: any,
    availableModels: any[],
  ) => string;
}>('features/board/ScheduleModelField');

const { ScheduleDetailModal } = await importWeb<{
  ScheduleDetailModal: any;
}>('features/board/ScheduleDetailModal');

const { ScheduleRunsDialog } = await importWeb<{
  ScheduleRunsDialog: any;
}>('features/board/ScheduleRunsDialog');

const { ScheduleTableView } = await importWeb<{
  ScheduleTableView: any;
}>('features/settings/ScheduleTab');

const { EMPTY_SCHEDULE_TAB } = await importWeb<{
  EMPTY_SCHEDULE_TAB: any;
}>('lib/scheduleTab');

const { t } = await importWeb<{ t: (key: string, params?: Record<string, unknown>) => string }>('lib/i18n');

const NATIVE_MODELS = [
  {
    provider: 'fake',
    id: 'model-a',
    name: 'Model Alpha',
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  {
    provider: 'fake',
    id: 'model-plain',
    name: 'Plain Model',
    reasoning: false,
    thinkingLevels: ['off'],
  },
];

const NATIVE_BOT = {
  id: 'bot-native',
  name: '原生助手',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'model-a' },
  thinkingLevel: 'medium',
};

const ACP_AGENTS = [
  {
    id: 'codex-acp',
    name: 'Codex ACP',
    description: '',
    enabled: true,
    configured: true,
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
      {
        id: 'flash-no-think',
        name: 'Flash No Think',
        thinkingLevels: [],
      },
    ],
    thinkingLevels: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
  },
];

const ACP_BOT = {
  id: 'bot-acp',
  name: 'ACP 助手',
  icon: 'robot',
  color: 'blue',
  group: 'default',
  soul: '',
  acpAgentId: 'codex-acp',
  acpModel: 'gemini-4-neon',
  acpThinkingLevel: 'low',
};

function makeSchedule(over: Record<string, unknown> = {}): any {
  return {
    id: 's1',
    botId: 'bot-native',
    title: '晨间巡检',
    prompt: '巡检一遍',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    everyMs: null,
    atMs: null,
    timezone: 'Asia/Shanghai',
    scheduleSummary: '每天 09:00',
    enabled: true,
    deleteAfterRun: false,
    deliver: 'if_needed',
    context: 'fresh',
    runningRunId: null,
    checkRunId: null,
    runtimeTaskId: null,
    nextRunAt: Date.UTC(2026, 11, 30, 1, 0),
    lastRunAt: Date.UTC(2026, 11, 29, 1, 0),
    lastStatus: 'completed',
    lastResult: '',
    lastError: '',
    runCount: 3,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

test('ScheduleModelField: 原生 Bot 跟随默认、显式覆盖、无推理模型禁用思考、直接 legend 子节点与不可用 ARIA', async () => {
  const followHtml = await renderUi(
    h(ScheduleModelField, {
      bot: NATIVE_BOT,
      modelValue: '',
      modelName: '',
      thinkingValue: '',
      availableModels: NATIVE_MODELS,
      acpAgents: [],
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(followHtml, /<fieldset[^>]*><legend class="sr-only">执行模型与思考等级<\/legend>/);
  assert.match(followHtml, /执行模型/);
  assert.match(followHtml, /跟随 Bot 默认（Model Alpha · fake）/);
  assert.match(followHtml, /跟随 Bot 默认（Medium）/);
  assert.equal(followHtml.includes('恢复跟随 Bot 默认'), false, '无覆盖时不显示重置按钮');
  assert.equal(followHtml.includes('role="status"'), false, '默认态不报不可用警告');

  const overrideHtml = await renderUi(
    h(ScheduleModelField, {
      bot: NATIVE_BOT,
      modelValue: 'fake/model-plain',
      modelName: '',
      thinkingValue: '',
      availableModels: NATIVE_MODELS,
      acpAgents: [],
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(overrideHtml, /恢复跟随 Bot 默认/);
  assert.match(overrideHtml, /Plain Model · fake/);
  assert.match(overrideHtml, /当前模型不支持调节思考等级/);
  assert.match(overrideHtml, /<select[^>]*name="thinkingLevel"[^>]*disabled=""/);

  const missingHtml = await renderUi(
    h(ScheduleModelField, {
      bot: NATIVE_BOT,
      modelValue: 'fake/removed-model',
      modelName: '',
      thinkingValue: 'high',
      availableModels: NATIVE_MODELS,
      acpAgents: [],
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(missingHtml, /role="status"/);
  assert.match(missingHtml, /fake\/removed-model/);
  assert.match(missingHtml, /不可用/);
  assert.match(missingHtml, /<button[^>]*aria-invalid="true"[^>]*aria-describedby="[^"]+"[^>]*>/);
});

test('ScheduleModelField: ACP Bot 模型下拉、不支持思考的模型、不可用警告与 providerMismatch', async () => {
  const acpHtml = await renderUi(
    h(ScheduleModelField, {
      bot: ACP_BOT,
      modelValue: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon',
      thinkingValue: 'high',
      availableModels: NATIVE_MODELS,
      acpAgents: ACP_AGENTS,
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(acpHtml, /<fieldset[^>]*><legend class="sr-only">执行模型与思考等级<\/legend>/);
  assert.match(acpHtml, /<select[^>]*name="model"/);
  assert.match(acpHtml, /Gemini 4 Neon \(gemini-4-neon\)/);
  assert.match(acpHtml, /value="high"[^>]*selected=""/);
  assert.equal(acpHtml.includes('role="status"'), false);

  const noThinkHtml = await renderUi(
    h(ScheduleModelField, {
      bot: ACP_BOT,
      modelValue: 'flash-no-think',
      modelName: 'Flash No Think',
      thinkingValue: '',
      availableModels: NATIVE_MODELS,
      acpAgents: ACP_AGENTS,
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(noThinkHtml, /<select[^>]*name="thinkingLevel"[^>]*disabled=""/);
  assert.match(noThinkHtml, /当前模型不支持调节思考等级/);

  const unavailableAcpHtml = await renderUi(
    h(ScheduleModelField, {
      bot: ACP_BOT,
      modelValue: 'ghost-acp-model',
      modelName: 'Ghost Model',
      thinkingValue: '',
      availableModels: NATIVE_MODELS,
      acpAgents: ACP_AGENTS,
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(unavailableAcpHtml, /role="status"/);
  assert.match(unavailableAcpHtml, /aria-invalid="true"/);
  assert.match(unavailableAcpHtml, /Ghost Model/);

  // 即使 acpModels 为空，providerMismatch 也必须报不可用警告
  const mismatchHtml = await renderUi(
    h(ScheduleModelField, {
      bot: ACP_BOT,
      modelValue: 'fake/model-a',
      modelName: '',
      thinkingValue: '',
      providerMismatch: true,
      availableModels: NATIVE_MODELS,
      acpAgents: [{ ...ACP_AGENTS[0], models: [] }],
      onModelChange: () => {},
      onThinkingChange: () => {},
    }),
  );
  assert.match(mismatchHtml, /role="status"/);
  assert.match(mismatchHtml, /aria-invalid="true"/);
  assert.match(mismatchHtml, /fake\/model-a/);
});

test('ScheduleModelField 纯函数：思考选项归一化与切回跟随 Bot 默认时对齐/清空', () => {
  assert.deepEqual(
    normalizeAcpThinkingOptions([
      { id: 'High', name: 'High' },
      { id: 'high', name: 'Duplicate' },
      { id: 'ultra', name: 'Ultra' },
      { id: 'low', name: '' },
    ]),
    [
      { id: 'high', label: 'High' },
      { id: 'low', label: 'low' },
    ],
  );

  assert.equal(
    reconcileNativeThinkingOnModelChange('', 'high', NATIVE_MODELS[1], NATIVE_MODELS),
    '',
    '切回无推理 Bot 默认模型时必须清空思考等级',
  );
  assert.equal(
    reconcileNativeThinkingOnModelChange('', 'max', NATIVE_MODELS[0], NATIVE_MODELS),
    'high',
    '切回支持范围更窄的 Bot 默认模型时必须钳制思考等级',
  );

  assert.equal(
    reconcileAcpThinkingOnModelChange(
      '',
      '',
      'xhigh',
      'gemini-4-neon',
      'Gemini 4 Neon',
      ACP_AGENTS[0].models,
      ACP_AGENTS[0].thinkingLevels,
    ),
    '',
    'ACP 切回 Bot 默认模型时若当前思考等级不被支持必须清空',
  );
  assert.equal(
    reconcileAcpThinkingOnModelChange(
      '',
      '',
      'high',
      'gemini-4-neon',
      'Gemini 4 Neon',
      ACP_AGENTS[0].models,
      ACP_AGENTS[0].thinkingLevels,
    ),
    'high',
  );
});

test('formatScheduleModelSummary 与 ScheduleDetailModal 展示默认与覆盖模型', async () => {
  assert.equal(formatScheduleModelSummary({}, t), '跟随 Bot 默认');
  assert.equal(formatScheduleModelSummary({ thinkingLevel: 'high' }, t), '跟随 Bot 模型（思考：High）');
  assert.equal(
    formatScheduleModelSummary({ model: { provider: 'fake', modelId: 'model-a' } }, t),
    'fake/model-a',
  );
  assert.equal(
    formatScheduleModelSummary(
      { model: { provider: 'acp:codex', modelId: 'gemini-4-neon' }, modelName: 'Gemini 4 Neon', thinkingLevel: 'low' },
      t,
    ),
    'Gemini 4 Neon（思考：Low）',
  );

  const detailDefaultHtml = await renderUi(
    h(ScheduleDetailModal, {
      open: true,
      onOpenChange: () => {},
      schedule: makeSchedule(),
      bot: NATIVE_BOT,
    }),
  );
  const detailOverrideHtml = await renderUi(
    h(ScheduleDetailModal, {
      open: true,
      onOpenChange: () => {},
      schedule: makeSchedule({
        model: { provider: 'fake', modelId: 'model-a' },
        thinkingLevel: 'high',
      }),
      bot: NATIVE_BOT,
    }),
  );
  assert.ok(detailDefaultHtml.length > 0, 'ScheduleDetailModal SSR 应渲染出弹窗内容');
  assert.match(detailDefaultHtml, /执行模型/);
  assert.match(detailDefaultHtml, /跟随 Bot 默认/);
  assert.match(detailOverrideHtml, /fake\/model-a（思考：High）/);
});

test('ScheduleTableView 与 ScheduleRunsDialog 展示模型与思考等级标签', async () => {
  const tableHtml = await renderUi(
    h(ScheduleTableView, {
      state: {
        ...EMPTY_SCHEDULE_TAB,
        status: 'ready',
        plans: [
          makeSchedule({ id: 'plain' }),
          makeSchedule({
            id: 'pinned',
            title: '夜间复核',
            model: { provider: 'fake', modelId: 'model-a' },
            thinkingLevel: 'high',
          }),
        ],
      },
      bots: [NATIVE_BOT],
    }),
  );
  assert.match(tableHtml, /fake\/model-a · High/);

  const runsHtml = await renderUi(
    h(ScheduleRunsDialog, {
      open: true,
      onOpenChange: () => {},
      schedule: makeSchedule(),
      allBots: [NATIVE_BOT],
      initialRuns: [
        {
          id: 'sr-1',
          scheduleId: 's1',
          botId: 'bot-native',
          trigger: 'manual',
          status: 'completed',
          scheduledAt: null,
          workerConversationId: 'sched:sr-1',
          runtimeTaskId: 't1',
          startedAt: Date.UTC(2026, 11, 29, 1, 0),
          completedAt: Date.UTC(2026, 11, 29, 1, 1),
          result: 'ok',
          error: '',
          notifiedAt: null,
          model: { provider: 'fake', modelId: 'model-a' },
          thinkingLevel: 'low',
        },
      ],
      initialMobilePane: 'detail',
    }),
  );
  assert.ok(runsHtml.length > 0, 'ScheduleRunsDialog SSR 应渲染出弹窗内容');
  assert.match(runsHtml, /fake\/model-a · Low/);
});
