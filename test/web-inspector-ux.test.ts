/**
 * 工作台四项 UX 优化回归测试：
 * 1. 定时任务：卡片突出重点信息并提供只读详情入口（ScheduleDetailModal 完整展示执行指令与配置）；
 * 2. 可用技能：CapabilitiesSection 入口、技能标签及 +N 更多均已可点击，打开可搜/可筛选的 BotSkillsModal；
 * 3. 系统提示词 & 本轮提示词：折叠行左侧只保留展开 chevron，去除重复装饰 icon；
 * 4. 移动端运行指标：3 项保持一排（data-cols="3"），窄容器自动切换 shortLabel（缓存 / 首字 / 速度）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const LONG_PROMPT = [
  '【定时任务：dw-mini 夜间巡检】',
  '判定标准见 ~/ops-scripts/README.md 第 3 节。',
  '步骤：1. 执行 ~/ops-scripts/check-disk.sh；',
  '2. 检查服务健康状态并汇总异常；',
  '3. 若无异常则静默结束。',
].join('\n');

const SCHEDULE = {
  id: 'sched-1',
  botId: BOT.id,
  title: 'dw-mini 夜间巡检 (每日 23:30)',
  prompt: LONG_PROMPT,
  kind: 'cron',
  cronExpr: '30 23 * * *',
  everyMs: null,
  atMs: null,
  timezone: 'Asia/Shanghai',
  scheduleSummary: '每天 23:30',
  enabled: true,
  deleteAfterRun: false,
  runningRunId: null,
  runtimeTaskId: null,
  routineTaskId: null,
  nextRunAt: Date.now() + 2 * 3600_000,
  lastRunAt: Date.now() - 24 * 3600_000,
  lastStatus: 'completed',
  lastResult: '磁盘使用率 42%，全部服务健康。',
  lastError: '',
  runCount: 22,
  consecutiveFailures: 0,
  createdBy: 'bot',
  createdAt: 1,
  updatedAt: 1,
  deliver: 'if_needed',
  context: 'fresh',
};

const noop = () => {};
const asyncNoop = async () => {};

test('1. 工作台定时任务卡片突出重点且可点开只读详情弹窗完整阅读指令', async () => {
  const { ScheduledTasksSection } = await importWeb<{ ScheduledTasksSection: any }>(
    'features/inspector/ScheduledTasksSection',
  );
  const { ScheduleDetailModal } = await importWeb<{ ScheduleDetailModal: any }>(
    'features/board/ScheduleDetailModal',
  );

  // 本地存储展开以测试展开态卡片
  const sectionHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [SCHEDULE],
      activeBot: BOT,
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

  assert.ok(sectionHtml.includes('查看定时任务「dw-mini 夜间巡检 (每日 23:30)」详情'));
  assert.ok(sectionHtml.includes('查看详情'));
  assert.ok(sectionHtml.includes('每天 23:30'));
  assert.ok(sectionHtml.includes('共 22 次'));
  // 卡片进一步精简：指令预览、原始 cron 与时区全部收进详情弹窗，点卡查看完整内容
  assert.equal(sectionHtml.includes('任务内容'), false);
  assert.equal(sectionHtml.includes('判定标准见'), false);
  assert.equal(sectionHtml.includes('30 23 * * *'), false);
  assert.equal(sectionHtml.includes('Asia/Shanghai'), false);

  const detailHtml = await renderUi(
    h(ScheduleDetailModal, {
      open: true,
      onOpenChange: noop,
      schedule: SCHEDULE,
      bot: BOT,
      onEdit: noop,
      onOpenRuns: noop,
      onToggleEnabled: asyncNoop,
      onRunNow: asyncNoop,
      onCancelRun: asyncNoop,
    }),
  );

  assert.ok(detailHtml.includes('role="dialog"'));
  assert.ok(detailHtml.includes('dw-mini 夜间巡检 (每日 23:30)'));
  assert.ok(detailHtml.includes('3. 若无异常则静默结束。'), '详情弹窗应完整展示多行指令，不截断');
  assert.ok(detailHtml.includes('30 23 * * *'));
  assert.ok(detailHtml.includes('Asia/Shanghai'));
  assert.ok(detailHtml.includes('有问题才通知'));
  assert.ok(detailHtml.includes('磁盘使用率 42%，全部服务健康。'));
  assert.ok(detailHtml.includes('执行记录'));
  assert.ok(detailHtml.includes('编辑'));
});

test('2. 可用技能支持点击查看全部技能与单个技能详情（BotSkillsModal）', async () => {
  const { CapabilitiesSection } = await importWeb<{ CapabilitiesSection: any }>(
    'features/inspector/CapabilitiesSection',
  );
  const { BotSkillsModal } = await importWeb<{ BotSkillsModal: any }>(
    'features/dialogs/BotSkillsModal',
  );

  const capabilitiesSource = readWebSource('features/inspector/CapabilitiesSection.tsx');
  assert.match(capabilitiesSource, /aria-label=(?:"查看可用技能列表"|\{t\('ws\.cap\.viewSkillsAria'\)\})/);
  assert.match(capabilitiesSource, /openSkillsModal\(/);

  const catalog = {
    botId: BOT.id,
    private: [
      {
        name: 'my-private-skill',
        description: '私有技能完整描述用于回归验证',
        source: 'bot' as const,
        hidden: false,
        dir: '/tmp/bots/bot-a/skills/my-private-skill',
      },
    ],
    shared: Array.from({ length: 10 }, (_, idx) => ({
      name: `shared-skill-${idx + 1}`,
      description: `共享技能 ${idx + 1} 描述`,
      source: 'agents' as const,
      hidden: false,
      dir: `/tmp/.agents/skills/shared-skill-${idx + 1}`,
    })),
    counts: { private: 1, shared: 10, indexVisible: 11 },
    roots: {
      private: '/tmp/bots/bot-a/skills',
      shared: '/tmp/data/skills',
      agents: '/tmp/.agents/skills',
      builtin: '/tmp/repo/skills',
    },
  };

  // 测试 BotSkillsModal 默认渲染私有与共享技能，并能预展开指定技能
  const modalHtml = await renderUi(
    h(BotSkillsModal, {
      open: true,
      onOpenChange: noop,
      activeBot: BOT,
      initialCatalog: catalog,
      initialSelectedSkill: { source: 'agents', name: 'shared-skill-9' },
    }),
  );

  assert.ok(modalHtml.includes('role="dialog"'));
  assert.ok(modalHtml.includes('可用技能'));
  assert.ok(modalHtml.includes('全部 11'));
  assert.ok(modalHtml.includes('私有 1'));
  assert.ok(modalHtml.includes('共享 10'));
  assert.ok(modalHtml.includes('my-private-skill'));
  assert.ok(modalHtml.includes('shared-skill-9'));
  assert.ok(modalHtml.includes('shared-skill-10'));
  assert.ok(modalHtml.includes('aria-label="搜索可用技能"'));
  // 被点中的 shared-skill-9 默认展开（展示目录路径）
  assert.match(
    modalHtml,
    /data-skill-key="agents:shared-skill-9"[^>]*aria-expanded="true"/,
    '从预览胶囊点击的技能应在弹窗中默认展开',
  );
  assert.ok(modalHtml.includes('/tmp/.agents/skills/shared-skill-9'));

  // 确认 SkillRow 折叠态保持 line-clamp-1（不被 display: block 覆盖）
  const skillRowSrc = readWebSource('features/settings/SkillRow.tsx');
  assert.match(skillRowSrc, /expanded \? 'block line-clamp-none' : 'line-clamp-1'/);

  // 确认 CapabilitiesSection 的渲染输出正常挂载且包含可点击按钮
  const sectionHtml = await renderUi(
    h(CapabilitiesSection, {
      activeBot: BOT,
      conversationId: 'conv-1',
      defaultOpen: true,
    }),
  );
  assert.ok(sectionHtml.includes('aria-label="查看可用技能列表"'));
});

test('3. PromptPreviewSection 去掉系统/本轮提示词左侧多余装饰图标', async () => {
  const src = readWebSource('features/inspector/PromptPreviewSection.tsx');
  assert.doesNotMatch(src, /<Terminal\b/, '系统提示词不再渲染 Terminal 重复图标');
  assert.doesNotMatch(src, /<FileText\b/, '本轮提示词不再渲染 FileText 重复图标');
  assert.match(src, /\[&::-webkit-details-marker\]:hidden/, '兼容隐藏 Safari 默认展开三角');
});

test('4. RuntimeMetricsSlot 保持 1 排 3 列并提供窄容器缩写标签', async () => {
  const { RuntimeMetricsSlot } = await importWeb<{ RuntimeMetricsSlot: any }>(
    'features/extensions/RuntimeMetricsSlot',
  );

  const html = await renderUi(
    h(RuntimeMetricsSlot, {
      cards: [
        {
          key: 'perf:cache:0',
          extId: 'perf-metrics',
          id: 'runtime-cache-hit',
          label: '缓存命中率',
          shortLabel: '缓存',
          icon: 'cache',
          meta: '209.9k',
          value: '99.7%',
          tone: 'success',
        },
        {
          key: 'perf:ttft:1',
          extId: 'perf-metrics',
          id: 'runtime-ttft',
          label: '首字耗时',
          shortLabel: '首字',
          icon: 'timer',
          meta: 'TTFT',
          value: '5.7s',
          tone: 'neutral',
        },
        {
          key: 'perf:tps:2',
          extId: 'perf-metrics',
          id: 'runtime-tps',
          label: '输出速度',
          shortLabel: '速度',
          icon: 'flame',
          meta: 'TPS',
          value: '97.0',
          unit: 'tok/s',
          tone: 'neutral',
          spanFullOnTwoCol: true,
        },
      ],
    }),
  );

  assert.ok(html.includes('data-cols="3"'));
  assert.ok(html.includes('runtime-metric-label-full'));
  assert.ok(html.includes('runtime-metric-label-short'));
  assert.ok(html.includes('>缓存命中率<') && html.includes('>缓存<'));
  assert.ok(html.includes('>首字耗时<') && html.includes('>首字<'));
  assert.ok(html.includes('>输出速度<') && html.includes('>速度<'));

  // `spanFullOnTwoCol` 契约（#568 收口）：不得硬编码 `runtime-tps`，只按属性在 2 列布局占满整行
  assert.ok(html.includes('data-span-full="true"'), 'spanFullOnTwoCol 卡片应输出 data-span-full');
  const indexCss = readWebSource('index.css');
  assert.match(
    indexCss,
    /\.runtime-metrics-grid\[data-cols="2"\]\s*>\s*\[data-span-full="true"\]\s*\{\s*grid-column:\s*1 \/ -1;/,
    '2 列布局下 data-span-full 卡片占满整行',
  );
  assert.doesNotMatch(
    indexCss,
    /\[data-ui="runtime-tps"\]/,
    'span 规则不得按指标 id 硬编码',
  );
});

test('5. ScheduledTasksSection 空态去掉冗余引导语并保持新建按钮单行对齐', async () => {
  const { ScheduledTasksSection } = await importWeb<{ ScheduledTasksSection: any }>(
    'features/inspector/ScheduledTasksSection',
  );

  const collapsedHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [],
      activeBot: BOT,
      defaultOpen: false,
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
  assert.ok(collapsedHtml.includes('暂无定时计划'));
  assert.equal(collapsedHtml.includes('支持 Cron'), false, '折叠态不应再包含「支持 Cron ...」引导语');

  const emptyOpenHtml = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [],
      activeBot: BOT,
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
  assert.equal(emptyOpenHtml.includes('支持 Cron、固定间隔、单次提醒'), false, '展开空态不应再出现「支持 Cron、固定间隔、单次提醒」');
  assert.ok(emptyOpenHtml.includes('暂无定时任务'));
  assert.ok(emptyOpenHtml.includes('新建'));
});
