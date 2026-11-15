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
const { subagentAsTask, resolveSubagentModelLabel } = await importWeb<{
  subagentAsTask: (run: any) => any;
  resolveSubagentModelLabel: (model: any, availableModels: any[]) => string;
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
