import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  ScheduleModelField,
  formatScheduleModelSummary,
  formatResolvedScheduleModel,
  normalizeAcpThinkingOptions,
  reconcileAcpThinkingOnModelChange,
  reconcileNativeThinkingOnModelChange,
  resolveScheduleEffectiveModel,
} = await importWeb<{
  ScheduleModelField: any;
  formatScheduleModelSummary: (target: any, t: any) => string;
  formatResolvedScheduleModel: (resolved: any, t: any) => {
    summary: string;
    compact: string;
    sourceTag: string | null;
    sourceDetail: string;
    tooltip: string;
  };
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
  resolveScheduleEffectiveModel: (params: {
    schedule: any;
    bot?: any;
    availableModels?: any[];
    acpAgents?: any[];
    globalDefaultModel?: string | null;
  }) => any;
}>('features/board/ScheduleModelField');

const { ScheduledTasksSection } = await importWeb<{
  ScheduledTasksSection: any;
}>('features/inspector/ScheduledTasksSection');

const { setLocalePreference } = await importWeb<{
  setLocalePreference: (pref: string) => void;
}>('lib/i18n');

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
}>('features/settings/lib/scheduleTab');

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

test('resolveScheduleEffectiveModel: 原生与 ACP 生效口径（覆写/跟随 Bot/全局默认/缺失降级/clamp 与中间档）', () => {
  const models = [
    ...NATIVE_MODELS,
    {
      provider: 'openai',
      id: 'gpt-4o-mini',
      name: 'GPT-4o mini',
      reasoning: true,
      thinkingLevels: ['off', 'low', 'medium'],
    },
    {
      provider: 'anthropic',
      id: 'claude-5',
      name: '',
      reasoning: true,
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  ];

  // 1. 原生：任务覆写模型 + 思考等级，按模型支持档位 clamp（high -> medium）
  const pinnedBoth = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ model: { provider: 'openai', modelId: 'gpt-4o-mini' }, thinkingLevel: 'high' }),
    bot: NATIVE_BOT,
    availableModels: models,
  });
  assert.equal(pinnedBoth.modelDisplay, 'GPT-4o mini');
  assert.equal(pinnedBoth.modelRefText, 'openai/gpt-4o-mini');
  assert.equal(pinnedBoth.thinkingLevel, 'medium');
  assert.equal(pinnedBoth.modelSource, 'schedule');
  assert.equal(pinnedBoth.thinkingSource, 'schedule');
  assert.equal(pinnedBoth.hasOverride, true);
  assert.equal(formatResolvedScheduleModel(pinnedBoth, t).compact, 'GPT-4o mini · Medium');
  assert.equal(formatResolvedScheduleModel(pinnedBoth, t).sourceTag, '任务指定');

  // 2. 原生：仅覆写模型，思考跟随 Bot 并按目标模型 clamp（Bot=high, gpt-4o-mini max=medium）
  const pinnedModelOnly = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ model: { provider: 'openai', modelId: 'gpt-4o-mini' } }),
    bot: { ...NATIVE_BOT, thinkingLevel: 'high' },
    availableModels: models,
  });
  assert.equal(pinnedModelOnly.thinkingLevel, 'medium');
  assert.equal(pinnedModelOnly.modelSource, 'schedule');
  assert.equal(pinnedModelOnly.thinkingSource, 'bot');
  assert.equal(pinnedModelOnly.hasOverride, true);
  assert.match(formatResolvedScheduleModel(pinnedModelOnly, t).tooltip, /任务指定模型/);

  // 3. 原生：仅覆写思考，模型跟随 Bot；Bot 无 model 则回退全局默认
  const pinnedThinkGlobal = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ thinkingLevel: 'high' }),
    bot: { id: 'bot-no-model', name: '无模型助手' },
    availableModels: models,
    globalDefaultModel: 'openai/gpt-4o-mini',
  });
  assert.equal(pinnedThinkGlobal.modelDisplay, 'GPT-4o mini');
  assert.equal(pinnedThinkGlobal.modelSource, 'global');
  assert.equal(pinnedThinkGlobal.thinkingLevel, 'medium');
  assert.equal(pinnedThinkGlobal.thinkingSource, 'schedule');
  assert.equal(pinnedThinkGlobal.hasOverride, true);
  assert.match(formatResolvedScheduleModel(pinnedThinkGlobal, t).tooltip, /思考等级由任务指定.*模型跟随全局默认/);

  // 4. 原生：跟随 Bot 默认且 Bot 无 thinkingLevel -> 取模型目录支持档位的中间档（与后端 effectiveThinkingLevel 同式）
  // ['off', 'low', 'medium', 'high'] length=4 -> index Math.floor((4-1)/2)=1 -> 'low'
  const followBotMiddle4 = resolveScheduleEffectiveModel({
    schedule: makeSchedule(),
    bot: { id: 'bot-mid', name: 'Mid', model: { provider: 'fake', modelId: 'model-a' } },
    availableModels: models,
  });
  assert.equal(followBotMiddle4.thinkingLevel, 'low');
  assert.equal(followBotMiddle4.modelSource, 'bot');
  assert.equal(followBotMiddle4.thinkingSource, 'auto');
  assert.equal(followBotMiddle4.hasOverride, false);
  assert.equal(formatResolvedScheduleModel(followBotMiddle4, t).sourceTag, '跟随 Bot');

  // ['low', 'medium', 'high', 'xhigh', 'max'] length=5 -> index 2 -> 'high'; 无 name 回退 provider/modelId
  const followBotMiddle5 = resolveScheduleEffectiveModel({
    schedule: makeSchedule(),
    bot: { id: 'bot-mid5', name: 'Mid5', model: { provider: 'anthropic', modelId: 'claude-5' } },
    availableModels: models,
  });
  assert.equal(followBotMiddle5.modelDisplay, 'anthropic/claude-5');
  assert.equal(followBotMiddle5.thinkingLevel, 'high');

  // 5. 原生：Bot 无模型，回退全局默认
  const followGlobal = resolveScheduleEffectiveModel({
    schedule: makeSchedule(),
    bot: { id: 'bot-g', name: 'Global' },
    availableModels: models,
    globalDefaultModel: 'openai/gpt-4o-mini',
  });
  assert.equal(followGlobal.modelDisplay, 'GPT-4o mini');
  assert.equal(followGlobal.modelSource, 'global');
  assert.equal(followGlobal.thinkingLevel, 'low'); // ['off', 'low', 'medium'] middle=1 -> 'low'
  assert.equal(formatResolvedScheduleModel(followGlobal, t).sourceTag, '跟随全局');

  // 6. 原生：Bot 与全局默认都空 -> 占位「跟随全局默认」，不留空白，不重复 sourceTag
  const followNone = resolveScheduleEffectiveModel({
    schedule: makeSchedule(),
    bot: { id: 'bot-empty', name: 'Empty' },
    availableModels: models,
    globalDefaultModel: '',
  });
  assert.equal(followNone.modelSource, 'none');
  const followNoneFmt = formatResolvedScheduleModel(followNone, t);
  assert.equal(followNoneFmt.compact, '跟随全局默认');
  assert.equal(followNoneFmt.summary, '跟随全局默认');
  assert.equal(followNoneFmt.sourceTag, null);

  // 7. 原生：模型目录拿不到且无显式 thinkingLevel -> 降级「自动」，不捏造 Medium
  const missingCatalog = resolveScheduleEffectiveModel({
    schedule: makeSchedule(),
    bot: { id: 'bot-nocat', name: 'NoCat', model: { provider: 'openai', modelId: 'gpt-4o-mini' } },
    availableModels: [],
  });
  assert.equal(missingCatalog.modelDisplay, 'openai/gpt-4o-mini');
  assert.equal(missingCatalog.thinkingLevel, undefined);
  assert.equal(formatResolvedScheduleModel(missingCatalog, t).compact, 'openai/gpt-4o-mini · 自动');

  // 8. ACP：任务覆写
  const acpOverride = resolveScheduleEffectiveModel({
    schedule: makeSchedule({
      botId: ACP_BOT.id,
      model: { provider: 'acp:codex-acp', modelId: 'gemini-4-neon' },
      modelName: 'Gemini 4 Neon',
      thinkingLevel: 'high',
    }),
    bot: ACP_BOT,
    acpAgents: ACP_AGENTS,
  });
  assert.equal(acpOverride.modelDisplay, 'Gemini 4 Neon');
  assert.equal(acpOverride.modelRefText, 'acp:codex-acp/gemini-4-neon');
  assert.equal(acpOverride.thinkingLevel, 'high');
  assert.equal(acpOverride.hasOverride, true);

  // 9. ACP：跟随 Bot 优先 acpModelPin，其次目录 name，最后 id
  const acpPinnedName = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ botId: ACP_BOT.id }),
    bot: {
      ...ACP_BOT,
      acpModelPin: { agentId: 'codex-acp', id: 'gemini-4-neon', name: 'Neon Pinned' },
    },
    acpAgents: ACP_AGENTS,
  });
  assert.equal(acpPinnedName.modelDisplay, 'Neon Pinned');
  assert.equal(acpPinnedName.thinkingLevel, 'low');
  assert.equal(acpPinnedName.hasOverride, false);

  const acpFallbackId = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ botId: ACP_BOT.id }),
    bot: { ...ACP_BOT, acpModel: 'unknown-acp-id', acpThinkingLevel: 'high' },
    acpAgents: [{ ...ACP_AGENTS[0], models: [], thinkingLevels: [] }],
  });
  assert.equal(acpFallbackId.modelDisplay, 'unknown-acp-id');
  assert.equal(acpFallbackId.thinkingLevel, 'high');

  // 10. ACP：模型不支持思考（thinkingLevels: []）时不显示思考等级
  const acpNoThink = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ botId: ACP_BOT.id }),
    bot: { ...ACP_BOT, acpModel: 'flash-no-think', acpThinkingLevel: 'high' },
    acpAgents: ACP_AGENTS,
  });
  assert.equal(acpNoThink.thinkingUnsupported, true);
  assert.equal(acpNoThink.thinkingLevel, undefined);
  assert.equal(formatResolvedScheduleModel(acpNoThink, t).compact, 'Flash No Think');

  // 11. ACP：任务指定的思考等级不被支持时回退 Bot 的 acpThinkingLevel（对齐 backend routine-model.ts）
  const acpUnsupportedOverride = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ botId: ACP_BOT.id, thinkingLevel: 'max' }),
    bot: { ...ACP_BOT, acpThinkingLevel: 'low' },
    acpAgents: [{
      ...ACP_AGENTS[0],
      models: [{ id: 'strict-model', name: 'Strict', thinkingLevels: [{ id: 'low', name: 'Low' }] }],
      thinkingLevels: [{ id: 'low', name: 'Low' }],
    }],
  });
  // resolveThinkingValue('max', [{id:'low'}]) falls back to 'low', so align with bot/agent strictly:
  const acpUnresolvable = resolveScheduleEffectiveModel({
    schedule: makeSchedule({ botId: ACP_BOT.id, model: { provider: 'acp:codex-acp', modelId: 'gemini-4-neon' }, thinkingLevel: 'off' }),
    bot: { ...ACP_BOT, acpThinkingLevel: 'high' },
    acpAgents: [{
      ...ACP_AGENTS[0],
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinkingLevels: [{ id: 'high', name: 'High' }] }],
      thinkingLevels: [{ id: 'high', name: 'High' }],
    }],
  });
  assert.ok(acpUnsupportedOverride.thinkingLevel === 'low');
  assert.equal(acpUnresolvable.thinkingLevel, 'high');
});

test('resolveScheduleEffectiveModel: 全局默认按后端顺序解析，目录里没有时不冒充生效模型', () => {
  const models = [
    { provider: 'magpie', id: 'cpa/grok-4.7', name: 'Grok 4.7', reasoning: true, thinkingLevels: ['low', 'high'] },
  ];
  const resolveGlobal = (globalDefaultModel: string, availableModels: any[] = models) =>
    resolveScheduleEffectiveModel({
      schedule: makeSchedule(),
      bot: { id: 'bot-g', name: 'Global' },
      availableModels,
      globalDefaultModel,
    });

  assert.equal(resolveGlobal('magpie/cpa/grok-4.7').modelRefText, 'magpie/cpa/grok-4.7');
  assert.equal(resolveGlobal('cpa/grok-4.7').modelRefText, 'magpie/cpa/grok-4.7');

  const stale = resolveGlobal('openai/gone');
  assert.equal(stale.modelSource, 'none');
  assert.equal(formatResolvedScheduleModel(stale, t).tooltip, '跟随全局默认');

  assert.equal(resolveGlobal('openai-codex/gpt-x').modelRefText, 'openai-codex/gpt-x');
  assert.equal(resolveGlobal('openai/gone', []).modelRefText, 'openai/gone');
});

test('formatResolvedScheduleModel: 未生效的思考覆写不标「任务指定」，来源说明与实际一致', () => {
  const acpWith = (thinkingLevels: any[], schedule: any) =>
    formatResolvedScheduleModel(
      resolveScheduleEffectiveModel({
        schedule: makeSchedule({ botId: ACP_BOT.id, ...schedule }),
        bot: { ...ACP_BOT, acpModel: 'm', acpModelPin: undefined, acpThinkingLevel: 'max' },
        acpAgents: [{ ...ACP_AGENTS[0], models: [{ id: 'm', name: 'M', thinkingLevels }], thinkingLevels: [] }],
      }),
      t,
    );

  const noThinking = acpWith([], { thinkingLevel: 'high' });
  assert.equal(noThinking.compact, 'M');
  assert.equal(noThinking.sourceTag, '跟随 Bot');

  const dropped = acpWith([{ id: 'max', name: 'Max' }], { thinkingLevel: 'low' });
  assert.equal(dropped.compact, 'M · Max');
  assert.equal(dropped.sourceTag, '跟随 Bot');

  const applied = acpWith([{ id: 'low', name: 'Low' }], { thinkingLevel: 'low' });
  assert.equal(applied.sourceTag, '任务指定');

  const noModel = formatResolvedScheduleModel(
    resolveScheduleEffectiveModel({
      schedule: makeSchedule({ thinkingLevel: 'high' }),
      bot: { id: 'bot-empty', name: 'Empty' },
      globalDefaultModel: '',
    }),
    t,
  );
  assert.equal(noModel.sourceTag, '任务指定');
  assert.match(noModel.sourceDetail, /模型跟随全局默认/);
});

test('ScheduledTasksSection 与 ScheduleDetailModal：每张卡显示生效模型与思考等级且与弹窗口径一致', async () => {
  const noop = () => {};
  const asyncNoop = async () => {};
  const models = [
    ...NATIVE_MODELS,
    {
      provider: 'openai',
      id: 'gpt-4o-mini',
      name: 'GPT-4o mini',
      reasoning: true,
      thinkingLevels: ['off', 'low', 'medium'],
    },
  ];
  const followSchedule = makeSchedule({ id: 's-follow', title: '跟随卡片' });
  const pinnedSchedule = makeSchedule({
    id: 's-pinned',
    title: '指定卡片',
    model: { provider: 'openai', modelId: 'gpt-4o-mini' },
    thinkingLevel: 'high',
  });
  const sectionHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [followSchedule, pinnedSchedule],
      activeBot: NATIVE_BOT,
      availableModels: models,
      globalDefaultModel: 'openai/gpt-4o-mini',
      defaultOpen: true,
      onCreateClick: noop,
      onViewClick: noop,
      onEditClick: noop,
      onOpenRuns: noop,
      onToggleEnabled: asyncNoop,
      onRunNow: asyncNoop,
      onCancelRun: asyncNoop,
      onDelete: asyncNoop,
    }),
  );
  assert.match(sectionHtml, /data-schedule-model-row="s-follow"/);
  assert.match(sectionHtml, /data-schedule-model-row="s-pinned"/);
  assert.match(sectionHtml, /Model Alpha<\/span><span data-schedule-model-thinking=""[^>]*>· Medium<\/span>/);
  assert.match(sectionHtml, /跟随 Bot/);
  assert.match(sectionHtml, /GPT-4o mini<\/span><span data-schedule-model-thinking=""[^>]*>· Medium<\/span>/);
  assert.match(sectionHtml, /任务指定/);
  assert.match(sectionHtml, /title="Model Alpha（思考：Medium） · fake\/model-a · 跟随 Bot 默认"/);
  assert.match(sectionHtml, /title="GPT-4o mini（思考：Medium） · openai\/gpt-4o-mini · 任务指定"/);

  // 弹窗与卡片口径一致
  const detailFollowHtml = await renderUi(
    h(ScheduleDetailModal, {
      open: true,
      onOpenChange: noop,
      schedule: followSchedule,
      bot: NATIVE_BOT,
      availableModels: models,
      globalDefaultModel: 'openai/gpt-4o-mini',
    }),
  );
  assert.match(detailFollowHtml, /Model Alpha（思考：Medium）/);
  assert.match(detailFollowHtml, /fake\/model-a/);
  assert.match(detailFollowHtml, /跟随 Bot 默认/);

  // 全局回退与空占位
  const globalSectionHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [makeSchedule({ id: 's-global', botId: 'bot-g' })],
      activeBot: { id: 'bot-g', name: 'GlobalBot' },
      availableModels: models,
      globalDefaultModel: 'openai/gpt-4o-mini',
      defaultOpen: true,
      onCreateClick: noop,
      onViewClick: noop,
      onEditClick: noop,
      onOpenRuns: noop,
      onToggleEnabled: asyncNoop,
      onRunNow: asyncNoop,
      onCancelRun: asyncNoop,
      onDelete: asyncNoop,
    }),
  );
  assert.match(globalSectionHtml, /GPT-4o mini<\/span><span data-schedule-model-thinking=""[^>]*>· Low<\/span>/);
  assert.match(globalSectionHtml, /跟随全局/);

  const emptyGlobalHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [makeSchedule({ id: 's-empty', botId: 'bot-e' })],
      activeBot: { id: 'bot-e', name: 'EmptyBot' },
      availableModels: models,
      globalDefaultModel: '',
      defaultOpen: true,
      onCreateClick: noop,
      onViewClick: noop,
      onEditClick: noop,
      onOpenRuns: noop,
      onToggleEnabled: asyncNoop,
      onRunNow: asyncNoop,
      onCancelRun: asyncNoop,
      onDelete: asyncNoop,
    }),
  );
  assert.match(emptyGlobalHtml, /跟随全局默认/);

  // 三语文案校验
  try {
    setLocalePreference('zh-Hant');
    const hantResolved = resolveScheduleEffectiveModel({
      schedule: followSchedule,
      bot: NATIVE_BOT,
      availableModels: models,
    });
    assert.equal(formatResolvedScheduleModel(hantResolved, t).sourceTag, '跟隨 Bot');
    setLocalePreference('en');
    assert.equal(formatResolvedScheduleModel(hantResolved, t).sourceTag, 'Bot default');
    assert.equal(
      formatResolvedScheduleModel(
        resolveScheduleEffectiveModel({
          schedule: makeSchedule({ botId: 'bot-e' }),
          bot: { id: 'bot-e', name: 'Empty' },
          availableModels: models,
          globalDefaultModel: '',
        }),
        t,
      ).compact,
      'Follow global default',
    );
  } finally {
    setLocalePreference('zh-Hans');
  }
});
