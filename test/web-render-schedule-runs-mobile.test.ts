/**
 * 移动端定时任务运行记录弹窗（`ScheduleRunsDialog`）单栏 master-detail 布局验收。
 *
 * 判据：
 * 1. 纯逻辑：`resolveInitialMobilePane` / `reconcileMobilePaneAfterLoad` / `stepRunSelection` 覆盖默认列表、直达详情、空列表与错误退回、上下翻页边界；
 * 2. 移动端列表态（未指定 `initialRunId`）：外层铺满屏（`inset-0 w-full h-[100dvh]`），主体不再是上下分栏（无 `max-h-44` 与 `flex-col` 堆叠），列表占满高度（`flex-1 block`），详情区靠 CSS `hidden sm:flex` 收起（桌面端仍并排显示）；
 * 3. 移动端详情态（传入 `initialRunId` 或切换进详情）：列表区靠 `hidden sm:block` 收起，详情区铺满高度并展示固定顶部的 `sm:hidden` 返回栏（「全部记录」+ `1 / 2` + 上/下一条翻页按钮）；
 * 4. 源码守卫（D237）：只靠 CSS 断点切布局，不读 `window.innerWidth` / `matchMedia`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  reconcileMobilePaneAfterLoad,
  resolveInitialMobilePane,
  stepRunSelection,
} = await importWeb<typeof import('../web/src/features/board/lib/scheduleRunsView.js')>('features/board/lib/scheduleRunsView');

const { ScheduleRunsDialog } = await importWeb<
  typeof import('../web/src/features/board/ScheduleRunsDialog.js')
>('features/board/ScheduleRunsDialog');

const BOT = {
  id: 'bot-ops',
  name: '平台维护',
  icon: 'code',
  color: 'slate',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
} as any;

const SCHEDULE = {
  id: 'sched-1',
  botId: 'bot-ops',
  title: '每半小时查 GitHub PR 与 Issue',
  prompt: '巡检仓库状态',
  kind: 'every',
  everyMs: 1_800_000,
  scheduleSummary: '每 30 分钟',
  timezone: 'Asia/Shanghai',
  enabled: true,
  deliver: true,
  deleteAfterRun: false,
  runCount: 12,
  createdAt: 1_763_000_000_000,
  updatedAt: 1_763_000_000_000,
  nextRunAt: 1_763_050_000_000,
  lastRunAt: 1_763_048_000_000,
  lastStatus: 'completed',
  runningRunId: null,
} as any;

const RUNS = [
  {
    id: 'run-new',
    scheduleId: 'sched-1',
    botId: 'bot-ops',
    status: 'completed',
    trigger: 'manual',
    scheduledAt: 1_763_047_314_000,
    startedAt: 1_763_047_314_000,
    completedAt: 1_763_047_374_000,
    notifiedAt: 1_763_047_374_000,
    result: '巡检：新 PR 1、新 issue 6。',
    turns: 3,
  },
  {
    id: 'run-old',
    scheduleId: 'sched-1',
    botId: 'bot-ops',
    status: 'cancelled',
    trigger: 'scheduled',
    scheduledAt: 1_762_900_969_000,
    startedAt: 1_762_900_969_000,
    completedAt: 1_762_900_987_000,
    notifiedAt: 1_762_900_987_000,
    result: '',
    turns: 1,
  },
] as any[];

function extractTag(html: string, marker: string): string {
  const idx = html.indexOf(marker);
  assert.ok(idx >= 0, `未找到标记：${marker}`);
  const start = html.lastIndexOf('<', idx);
  const end = html.indexOf('>', idx);
  assert.ok(start >= 0 && end > start, `未能提取包含 ${marker} 的标签`);
  return html.slice(start, end + 1);
}

function textOf(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

test('纯逻辑：移动端初始视图、空/错误兜底与详情页上下条切换', () => {
  assert.equal(resolveInitialMobilePane(null), 'list');
  assert.equal(resolveInitialMobilePane(undefined), 'list');
  assert.equal(resolveInitialMobilePane(''), 'list');
  assert.equal(resolveInitialMobilePane('run-new'), 'detail');

  assert.equal(reconcileMobilePaneAfterLoad('detail', true, false), 'detail');
  assert.equal(reconcileMobilePaneAfterLoad('list', true, false), 'list');
  assert.equal(reconcileMobilePaneAfterLoad('detail', false, false), 'list', '空列表退回列表视图');
  assert.equal(reconcileMobilePaneAfterLoad('detail', true, true), 'list', '加载报错退回列表视图');

  assert.equal(stepRunSelection(RUNS, 'run-new', -1), null, '已在最新一条时不能再向上翻');
  assert.equal(stepRunSelection(RUNS, 'run-new', 1), 'run-old');
  assert.equal(stepRunSelection(RUNS, 'run-old', -1), 'run-new');
  assert.equal(stepRunSelection(RUNS, 'run-old', 1), null, '已在最旧一条时不能再向下翻');
  assert.equal(stepRunSelection([], 'run-new', 1), null);
  assert.equal(stepRunSelection(RUNS, null, 1), null);
});

test('移动端默认进入列表态：占满全屏单栏展示列表，详情区靠 CSS hidden sm:flex 隐藏（桌面仍并排）', async () => {
  const html = await renderUi(
    h(ScheduleRunsDialog, {
      open: true,
      onOpenChange: () => {},
      schedule: SCHEDULE,
      allBots: [BOT],
      initialRuns: RUNS,
      onRunNow: async () => {},
    }),
  );
  const text = textOf(html);

  // 对话框主体在移动端铺满屏，桌面维持居中弹窗
  const dialogTag = extractTag(html, 'role="dialog"');
  assert.match(dialogTag, /\binset-0\b/);
  assert.match(dialogTag, /(?:^|[\s"])h-\[100dvh\](?=[\s"])/);
  assert.match(dialogTag, /\bsm:max-w-4xl\b/);

  // Body 处于列表态，不再使用上下堆叠
  const bodyTag = extractTag(html, 'data-schedule-runs-body=""');
  assert.match(bodyTag, /data-mobile-pane="list"/);
  assert.doesNotMatch(bodyTag, /\bflex-col\b/);

  // 列表区占满高度，没有旧的 max-h-44 截断
  const listTag = extractTag(html, 'data-schedule-runs-list=""');
  assert.match(listTag, /\bflex-1\b/);
  assert.match(listTag, /\bblock\b/);
  assert.match(listTag, /\bsm:w-64\b/);
  assert.doesNotMatch(listTag, /\bmax-h-44\b/);

  // 详情区在移动端隐藏、在桌面端 (>= sm) 保持并排显示
  const detailTag = extractTag(html, 'data-schedule-runs-detail=""');
  assert.match(detailTag, /\bhidden\b/);
  assert.match(detailTag, /\bsm:flex\b/);

  // 移动端列表提示与两条记录可见，立即运行按钮保留无障碍名称
  assert.ok(text.includes('执行记录（共 2 条）'));
  assert.ok(text.includes('点击查看详情'));
  assert.ok(html.includes('aria-label="立即运行"'));
});

test('移动端详情态（直达 initialRunId）：列表隐藏、详情铺满，顶部固定返回与上下条导航栏', async () => {
  const html = await renderUi(
    h(ScheduleRunsDialog, {
      open: true,
      onOpenChange: () => {},
      schedule: SCHEDULE,
      initialRunId: 'run-new',
      allBots: [BOT],
      initialRuns: RUNS,
      onRunNow: async () => {},
    }),
  );
  const text = textOf(html);

  const bodyTag = extractTag(html, 'data-schedule-runs-body=""');
  assert.match(bodyTag, /data-mobile-pane="detail"/);

  // 列表区在移动端隐藏、桌面仍显示
  const listTag = extractTag(html, 'data-schedule-runs-list=""');
  assert.match(listTag, /\bhidden\b/);
  assert.match(listTag, /\bsm:block\b/);

  // 详情区在移动端显示
  const detailTag = extractTag(html, 'data-schedule-runs-detail=""');
  assert.doesNotMatch(detailTag, /\bhidden\b/);
  assert.match(detailTag, /\bflex\b/);

  // 移动端详情顶部导航栏（仅 < sm 显示）
  const mobileBarTag = extractTag(html, 'data-schedule-runs-mobile-bar=""');
  assert.match(mobileBarTag, /\bsm:hidden\b/);
  assert.ok(html.includes('data-schedule-runs-back=""'));
  assert.ok(text.includes('全部记录'));
  assert.ok(text.includes('(2)'));
  assert.ok(text.includes('1 / 2'));

  // 第 1 条时「上一条记录」禁用、「下一条记录」可点
  const prevBtn = extractTag(html, 'aria-label="上一条记录"');
  const nextBtn = extractTag(html, 'aria-label="下一条记录"');
  assert.match(prevBtn, /\bdisabled=""/);
  assert.doesNotMatch(nextBtn, /\bdisabled=""/);

  // 结果摘要渲染正常
  assert.ok(text.includes('巡检：新 PR 1、新 issue 6。'));
});

test('源码守卫（D237）：不读 window.innerWidth / matchMedia，不回退到上下分栏', () => {
  const src = readWebSource('features/board/ScheduleRunsDialog.tsx');
  assert.doesNotMatch(src, /innerWidth|matchMedia/, '禁止用 JS 断点切换移动端布局');
  assert.doesNotMatch(src, /max-h-44/, '禁止恢复移动端列表 max-h-44 截断');
  assert.doesNotMatch(src, /flex-col sm:flex-row/, '禁止恢复移动端上下堆叠主体布局');
});
