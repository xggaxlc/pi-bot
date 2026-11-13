/**
 * R-09（W-j 全局定时任务页 / D199）的口径。
 *
 * 基座是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`：不跑 effect、不处理点击），
 * 所以这里分两层测：
 * - **显示**：直接喂 `ScheduleTableView` 一个状态（三态 + 展开态进、HTML 出），不需要 jsdom、不模拟点击。
 * - **什么时候发请求**、`paused` 那条按钮写什么：都在 `lib/scheduleRun` 的纯函数 / store 里。测试把
 *   `globalThis.fetch` 换成记账桩，按 **url + method + body** 数请求 —— 「一次动作只打一次路由」
 *   「展开前没有 `/runs`」是可数的，而不是注释里的承诺。
 *
 * 四条反控（写错就红，突变对照见 PR）：
 * 1. `paused` 那张卡的按钮必须是「恢复」，激活的那张是「暂停」（写反最容易，也最容易让用户点错）。
 * 2. 每条动作（暂停 / 恢复 / 立即运行）= **恰好一次**请求；失败写进错误行，不许空 `catch`。
 * 3. 进页面只拉列表，`/api/schedules/:id/runs` **只在展开时**拉，且恰好一次（收起 / 再展开不重拉）。
 * 4. 送达方式只显示一行字：`PATCH` 的 patch 里没有 `deliver`，所以页面上没有它的控件（不做假 UI）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ScheduleTab, ScheduleTableView } = await importWeb<{ ScheduleTab: any; ScheduleTableView: any }>(
  'features/settings/ScheduleTab',
);

const lib = await importWeb<{
  EMPTY_SCHEDULE_TAB: any;
  createScheduleTabStore: (deps?: any) => any;
  scheduleDeliverLabel: (deliver?: string | null) => string;
  scheduleLastLabel: (task: any) => string;
  scheduleNextLabel: (task: any) => string;
  scheduleStateLabel: (task: any) => string;
  scheduleToggleLabel: (enabled: boolean) => string;
}>('lib/scheduleTab');

const BOTS = [
  { id: 'bot-dj7z', name: '豆见' },
  { id: 'bot-gc2k', name: 'AI对话采集' },
];

/** 一条计划（字段与 `GET /api/schedules` 逐字对齐，时间都用 UTC 时间戳）。 */
const plan = (over: Record<string, unknown> = {}): any => ({
  id: 's1',
  botId: 'bot-dj7z',
  title: '晨间巡检',
  prompt: '巡检一遍并汇报',
  kind: 'cron',
  cronExpr: '0 9 * * 1-5',
  everyMs: null,
  atMs: null,
  timezone: 'Asia/Shanghai',
  scheduleSummary: '每周一至周五 09:00',
  enabled: true,
  deleteAfterRun: false,
  deliver: 'card',
  runningRunId: null,
  runtimeTaskId: null,
  nextRunAt: Date.UTC(2026, 10, 13, 1, 0),
  lastRunAt: Date.UTC(2026, 10, 12, 1, 0),
  lastStatus: 'completed',
  lastResult: '',
  lastError: '',
  runCount: 12,
  consecutiveFailures: 0,
  createdBy: 'user',
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

/** 唯一一条 `paused` 的：`enabled: false` 且 `nextRunAt` 已被后端清空。 */
const PAUSED = plan({
  id: 's2',
  botId: 'bot-gc2k',
  title: '周报汇总',
  scheduleSummary: '每周五 18:00',
  cronExpr: '0 18 * * 5',
  enabled: false,
  nextRunAt: null,
  runCount: 3,
  lastStatus: 'failed',
});

/** 单次计划：还没跑过，仍启用。 */
const ONESHOT = plan({
  id: 's3',
  title: '一次性提醒',
  kind: 'at',
  cronExpr: '',
  scheduleSummary: '2026-11-14 08:00',
  atMs: Date.UTC(2026, 10, 14, 0, 0),
  nextRunAt: Date.UTC(2026, 10, 14, 0, 0),
  runCount: 0,
  lastRunAt: null,
  lastStatus: null,
});

const RUN = {
  id: 'r1',
  scheduleId: 's1',
  botId: 'bot-dj7z',
  trigger: 'scheduled',
  status: 'completed',
  scheduledAt: Date.UTC(2026, 10, 12, 1, 0),
  workerConversationId: 'c9',
  runtimeTaskId: 't9',
  startedAt: Date.UTC(2026, 10, 12, 1, 0),
  completedAt: Date.UTC(2026, 10, 12, 1, 4),
  result: '都正常',
  error: '',
  notifiedAt: Date.UTC(2026, 10, 12, 1, 4),
};

const stateOf = (over: Record<string, unknown> = {}): any => ({
  ...lib.EMPTY_SCHEDULE_TAB,
  status: 'ready',
  plans: [plan(), PAUSED, ONESHOT],
  ...over,
});

const render = (state: any): Promise<string> =>
  renderUi(h(ScheduleTableView, { state, bots: BOTS }));

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/** 某一张卡自己的 HTML：从它的行标记切到下一张卡的行标记（最后一张切到结尾）。 */
const rowHtml = (html: string, title: string): string => {
  const at = html.indexOf(title);
  assert.ok(at >= 0, `页面上找不到「${title}」：${html.slice(0, 400)}`);
  const start = html.lastIndexOf('data-testid="schedule-row"', at);
  const next = html.indexOf('data-testid="schedule-row"', at);
  return html.slice(start, next < 0 ? html.length : next);
};

interface Call {
  url: string;
  method: string;
  body: any;
}

/**
 * 把 `globalThis.fetch` 换成记账桩（`lib/api` 的 `api()` 在调用时读全局 `fetch`，所以能拦到真请求）。
 * `respond` 拿到这一条调用，返回 `{ status, body }`；抛错 = 网络失败。
 */
function stubFetch(respond: (call: Call) => { status: number; body: any }): {
  calls: Call[];
  restore: () => void;
} {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  (globalThis as any).fetch = async (url: any, init: any = {}) => {
    const call: Call = {
      url: String(url),
      method: String(init.method ?? 'GET').toUpperCase(),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const { status, body } = respond(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return {
    calls,
    restore: () => {
      (globalThis as any).fetch = original;
    },
  };
}

test('三条计划都列出来：标题 / Bot / 计划 / 下次触发 / 上次执行 / 累计次数 / 状态', async () => {
  const html = await render(stateOf());

  assert.equal(countOf(html, 'data-testid="schedule-row"'), 3, '三条计划就是三张卡');
  for (const title of ['晨间巡检', '周报汇总', '一次性提醒']) {
    assert.ok(html.includes(title), `少了一条：${title}`);
  }

  const active = rowHtml(html, '晨间巡检');
  assert.ok(active.includes('豆见'), '跨 Bot 的总表要写清是哪只 Bot 的计划');
  assert.ok(active.includes('每周一至周五 09:00'), '计划那一列用服务端给的 scheduleSummary');
  assert.ok(active.includes('0 9 * * 1-5'), 'cron 计划把表达式也露出来');
  assert.ok(active.includes('下次触发'));
  assert.ok(active.includes('11月13日 09:00'), `下次触发要按计划时区显示：${active}`);
  assert.ok(active.includes('12 次'), '累计次数');
  assert.ok(active.includes('启用中'));

  const paused = rowHtml(html, '周报汇总');
  assert.ok(paused.includes('已暂停'));
  assert.ok(paused.includes('—（已暂停）'), '停用后后端清空了 nextRunAt，页面不许拿旧值假装还在排队');
  assert.ok(paused.includes('3 次'));
  assert.ok(paused.includes('没完成'), '上次执行要说结果（failed → 没完成）');

  assert.ok(rowHtml(html, '一次性提醒').includes('启用中'), '还没跑过的单次计划仍是启用中');
});

test('状态词：执行中 > 启用中 > 单次已执行 > 已暂停', () => {
  assert.equal(lib.scheduleStateLabel({ enabled: true, kind: 'cron', runCount: 0, runningRunId: 'r1' }), '执行中');
  assert.equal(lib.scheduleStateLabel({ enabled: true, kind: 'cron', runCount: 0, runningRunId: null }), '启用中');
  assert.equal(lib.scheduleStateLabel({ enabled: false, kind: 'at', runCount: 1, runningRunId: null }), '单次已执行');
  assert.equal(lib.scheduleStateLabel({ enabled: false, kind: 'cron', runCount: 9, runningRunId: null }), '已暂停');
});

test('下次触发 / 上次执行：没跑过就说没跑过，停用就不编下一次', () => {
  assert.equal(lib.scheduleLastLabel({ lastRunAt: null, lastStatus: null, timezone: 'Asia/Shanghai' }), '从未执行');
  assert.equal(lib.scheduleNextLabel({ enabled: false, nextRunAt: 1, timezone: 'Asia/Shanghai' }), '—（已暂停）');
  assert.ok(
    lib.scheduleLastLabel({ lastRunAt: Date.UTC(2026, 10, 12, 1, 0), lastStatus: 'failed', timezone: 'Asia/Shanghai' })
      .includes('没完成'),
  );
});

test('paused 那条的按钮是「恢复」，激活的那条是「暂停」', async () => {
  const html = await render(stateOf());

  const paused = rowHtml(html, '周报汇总');
  assert.ok(paused.includes('>恢复</span>'), `已暂停的计划必须写「恢复」：${paused}`);
  assert.ok(!paused.includes('>暂停</span>'), '已暂停的计划不许再写「暂停」（写反了就是点一下继续停）');

  const active = rowHtml(html, '晨间巡检');
  assert.ok(active.includes('>暂停</span>'), '启用中的计划写「暂停」');
  assert.ok(!active.includes('>恢复</span>'));

  // 文案由一个纯函数决定，两处都对（组件、单测）用的是同一句。
  assert.equal(lib.scheduleToggleLabel(false), '恢复');
  assert.equal(lib.scheduleToggleLabel(true), '暂停');
});

test('三条动作各只打一次对应路由：暂停 / 恢复 / 立即运行', async () => {
  const stub = stubFetch((call) => {
    if (call.url.endsWith('/run')) return { status: 200, body: { ok: true, schedule: plan(), run: RUN } };
    return { status: 200, body: plan({ enabled: call.body?.enabled === true }) };
  });
  try {
    // 暂停：PATCH /api/schedules/:id，body 只有 enabled: false。一次动作 = 一次请求（不重拉列表）。
    const pauseStore = lib.createScheduleTabStore();
    await pauseStore.start();
    const before = stub.calls.length;
    await pauseStore.act('s1', 'pause');
    assert.equal(stub.calls.length - before, 1, '暂停只发一次请求（列表靠返回值就地更新，不重拉）');
    const pauseCall = stub.calls[stub.calls.length - 1];
    assert.equal(pauseCall.url, '/api/schedules/s1');
    assert.equal(pauseCall.method, 'PATCH');
    assert.deepEqual(pauseCall.body, { enabled: false });
    assert.equal(pauseStore.get().busyId, null);
    assert.equal(pauseStore.get().actionError, null);

    // 恢复：同一条 PATCH，只把 enabled 换成 true。
    const resumeStore = lib.createScheduleTabStore();
    const mark = stub.calls.length;
    await resumeStore.act('s1', 'resume');
    assert.equal(stub.calls.length - mark, 1, '恢复只发一次请求');
    assert.equal(stub.calls[stub.calls.length - 1].method, 'PATCH');
    assert.deepEqual(stub.calls[stub.calls.length - 1].body, { enabled: true });

    // 立即运行：POST …/run，没有 body。
    const runStore = lib.createScheduleTabStore();
    const mark2 = stub.calls.length;
    await runStore.act('s1', 'run');
    assert.equal(stub.calls.length - mark2, 1, '立即运行只发一次请求');
    assert.equal(stub.calls[stub.calls.length - 1].url, '/api/schedules/s1/run');
    assert.equal(stub.calls[stub.calls.length - 1].method, 'POST');
    assert.equal(stub.calls[stub.calls.length - 1].body, undefined);
  } finally {
    stub.restore();
  }
});

test('动作失败：错误行写服务端那句话（不许空 catch），别的卡不受牵连', async () => {
  const stub = stubFetch(() => ({ status: 500, body: { error: '定时任务不存在' } }));
  try {
    const store = lib.createScheduleTabStore();
    await store.start();
    await store.act('s1', 'pause');

    assert.equal(stub.calls.length, 2, '一次列表 + 一次动作；失败不重试、不重拉列表');
    assert.deepEqual(store.get().actionError, { id: 's1', text: '定时任务不存在' }, '失败原因要留下来');
    assert.equal(store.get().busyId, null, '失败也要把按钮放回可用');

    const html = await render({ ...stateOf(), actionError: store.get().actionError });
    const row = rowHtml(html, '晨间巡检');
    assert.ok(row.includes('data-testid="schedule-action-error"'), '失败要有一行可断言的错误');
    assert.ok(row.includes('定时任务不存在'), '错误行写服务端那句话');
    assert.ok(!rowHtml(html, '周报汇总').includes('schedule-action-error'), '别的卡不该跟着报错');
  } finally {
    stub.restore();
  }
});

test('动作失败、错误没有正文时也要有一句人话（不是空行）', async () => {
  const store = lib.createScheduleTabStore({
    act: async () => {
      throw new Error('');
    },
  });
  await store.act('s1', 'run');
  assert.equal(store.get().actionError?.text, '立即运行失败');
});

test('送达方式只展示、不给控件：`PATCH` 的 patch 里没有 deliver', async () => {
  const html = await render(stateOf());

  assert.ok(rowHtml(html, '晨间巡检').includes('只写一张卡片'), '新建计划默认 `card`');
  assert.ok(!html.includes('<select'), '没有任何下拉（送达方式后端改不了）');
  assert.ok(!html.includes('data-testid="schedule-deliver"'), '不画假控件');
  // 每张卡就三颗按钮：暂停/恢复、立即运行、运行记录。
  assert.equal(countOf(html, 'data-testid="schedule-toggle"'), 3);
  assert.equal(countOf(html, 'data-testid="schedule-run"'), 3);
  assert.equal(countOf(html, 'data-testid="schedule-runs-toggle"'), 3);

  const wake = await render(stateOf({ plans: [plan({ deliver: 'wake' })] }));
  assert.ok(wake.includes('写完卡片再叫醒 Bot'), '旧计划的 `wake` 要显示成另一句');
  assert.equal(lib.scheduleDeliverLabel('card'), '只写一张卡片');
});

test('运行记录只在展开时拉：进页面 0 条，展开后恰好 1 条', async () => {
  const stub = stubFetch((call) =>
    call.url.includes('/runs') ? { status: 200, body: [RUN] } : { status: 200, body: [plan(), PAUSED, ONESHOT] },
  );
  const runsCalls = () => stub.calls.filter((call) => call.url.includes('/runs'));
  try {
    const store = lib.createScheduleTabStore();
    await store.start();
    assert.equal(stub.calls.length, 1, '进页面只拉一次列表');
    assert.equal(runsCalls().length, 0, '进页面一条 /runs 都不许拉');
    assert.equal(store.get().expandedId, null, '默认全收起');

    await store.toggleRuns('s1');
    assert.equal(runsCalls().length, 1, '展开恰好拉一次');
    assert.equal(runsCalls()[0].url, '/api/schedules/s1/runs?limit=30');
    assert.equal(runsCalls()[0].method, 'GET');
    assert.equal(store.get().expandedId, 's1');
    assert.equal(store.get().runs.s1.status, 'ready');
    assert.equal(store.get().runs.s1.runs.length, 1);

    await store.toggleRuns('s1'); // 收起
    assert.equal(runsCalls().length, 1, '收起不发请求');
    assert.equal(store.get().expandedId, null);

    await store.toggleRuns('s1'); // 再展开
    assert.equal(runsCalls().length, 1, '同一份记录用缓存，不重拉');

    await store.toggleRuns('s2'); // 换一张卡
    assert.equal(runsCalls().length, 2, '换一张卡才拉第二条');
    assert.equal(runsCalls()[1].url, '/api/schedules/s2/runs?limit=30');
  } finally {
    stub.restore();
  }
});

test('运行记录的三态：加载中 / 读失败 / 有记录；收起时一条都不画', async () => {
  const loading = await render(stateOf({ expandedId: 's1' }));
  assert.ok(rowHtml(loading, '晨间巡检').includes('data-testid="schedule-runs-loading"'));

  const failed = await render(
    stateOf({ expandedId: 's1', runs: { s1: { status: 'error', runs: [], error: '读取运行记录失败' } } }),
  );
  assert.ok(rowHtml(failed, '晨间巡检').includes('data-testid="schedule-runs-error"'));
  assert.ok(rowHtml(failed, '晨间巡检').includes('读取运行记录失败'));

  const ready = await render(stateOf({ expandedId: 's1', runs: { s1: { status: 'ready', runs: [RUN], error: '' } } }));
  const listed = rowHtml(ready, '晨间巡检');
  assert.ok(listed.includes('data-testid="schedule-runs"'));
  assert.ok(listed.includes('已完成'), '运行状态用 `reportStatusLabel` 的词');
  assert.ok(listed.includes('定时'), '手动 / 定时要能分清');

  const empty = await render(stateOf({ expandedId: 's1', runs: { s1: { status: 'ready', runs: [], error: '' } } }));
  assert.ok(rowHtml(empty, '晨间巡检').includes('还没有运行记录'));

  const collapsed = await render(stateOf());
  assert.equal(countOf(collapsed, 'data-testid="schedule-runs"'), 0, '收起时一条运行记录都不在页面上');
  assert.equal(countOf(collapsed, 'data-testid="schedule-runs-loading"'), 0);
});

test('空列表：一句人话，不画空壳表格', async () => {
  const html = await render({ ...lib.EMPTY_SCHEDULE_TAB, status: 'ready', plans: [] });

  assert.ok(html.includes('data-testid="schedule-empty"'));
  assert.ok(html.includes('还没有任何定时计划'));
  assert.ok(html.includes('新建') || html.includes('聊天里说'), '空态要指一条明路');
  assert.equal(countOf(html, 'data-testid="schedule-row"'), 0);
  assert.ok(!html.includes('<table'), '空态不画表');
  assert.ok(!html.includes('data-testid="schedule-error"'), '空不是错');
});

test('列表读失败：错误行 + 重新读取，不画列表', async () => {
  const html = await render({ ...lib.EMPTY_SCHEDULE_TAB, status: 'error', listError: '读取定时任务失败' });

  assert.ok(html.includes('data-testid="schedule-error"'));
  assert.ok(html.includes('读取定时任务失败'));
  assert.ok(html.includes('重新读取'));
  assert.equal(countOf(html, 'data-testid="schedule-row"'), 0);
  assert.ok(!html.includes('data-testid="schedule-empty"'), '读失败不是空态');
});

test('列表读失败也走 store 的那一句（服务端 500 → 页面一句人话）', async () => {
  const stub = stubFetch(() => ({ status: 500, body: { error: '数据库忙' } }));
  try {
    const store = lib.createScheduleTabStore();
    await store.start();
    assert.equal(store.get().status, 'error');
    assert.equal(store.get().listError, '数据库忙');
    assert.deepEqual(store.get().plans, []);
  } finally {
    stub.restore();
  }
});

const { TABS } = await importWeb<{ TABS: Array<{ id: string; label: string }> }>('features/settings/modal/tabs');
const { TabSkeleton } = await importWeb<{ TabSkeleton: any }>('features/settings/modal/TabSkeleton');

test('页签接线：独立懒加载 chunk + Suspense，不静态 import；hash 路由认得这个页签', async () => {
  const modal = readWebSource('features/settings/SettingsModal.tsx');
  const tabContent = readWebSource('features/settings/modal/SettingsTabContent.tsx');
  const route = readWebSource('store/route.ts');

  assert.match(
    tabContent,
    /const ScheduleTab = lazy\(\(\) => import\('\.\.\/ScheduleTab'\)\.then\(\(m\) => \(\{ default: m\.ScheduleTab \}\)\)\);/,
    '必须走 React.lazy（否则整张总表进设置弹窗那个 chunk，最大懒加载体积顶到预算硬线）',
  );
  for (const src of [modal, tabContent]) {
    assert.doesNotMatch(src, /import\s*\{[^}]*\bScheduleTab\b[^}]*\}\s*from/, '不许静态 import');
  }
  assert.match(tabContent, /<Suspense fallback=\{<TabSkeleton label="正在读定时任务…" \/>\}>/);
  assert.ok(tabContent.includes('<ScheduleTab bots={form.bots} />'), '总表挂在 schedule 页签里');
  assert.ok(
    TABS.some((item) => item.id === 'schedule' && item.label === '定时任务'),
    'TABS 里要有一项 schedule',
  );
  assert.ok(route.includes("'schedule'"), 'SETTINGS_TABS 也要有一项，否则 #/b/<id>/settings/schedule 回不来');

  const skeletonHtml = await renderUi(h(TabSkeleton, { label: '正在读定时任务…' }));
  assert.ok(skeletonHtml.includes('role="status"') && skeletonHtml.includes('正在读定时任务…'));
});

test('容器能静态渲染（SSR 不炸），首帧是加载态且不发请求', async () => {
  const stub = stubFetch(() => ({ status: 200, body: [] }));
  try {
    const html = await renderUi(h(ScheduleTab, { bots: BOTS }));
    assert.ok(html.includes('data-testid="schedule-section"'));
    assert.ok(html.includes('正在读定时任务'), '首帧是加载态');
    assert.equal(stub.calls.length, 0, 'SSR 不跑 effect：渲染本身不发请求');
  } finally {
    stub.restore();
  }
});
