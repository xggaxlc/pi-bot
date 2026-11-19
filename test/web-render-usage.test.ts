/**
 * R-03（G-7 用量视图 / D193）的显示口径。
 *
 * 基座是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`：不跑 effect、不处理点击），
 * 所以这里测的是**纯展示**那一层 `UsageTableView`（三态进、HTML 出）。连服务的 `UsageSection` 只多一个
 * `useEffect` + `api()`，挂的就是这个组件，显示口径一模一样。
 *
 * 四条口径各有用例，其中三条是**反控**（写错就红）：
 * 1. `cacheHitRatio: null`（零分母）→ `—`，页面上**不许出现 `0%`**。零分母不是零命中。
 * 2. `estimated: 1` 的行必须有「估算」标记，精确行不许有。
 * 3. 500 `usage_unavailable` 只给「稍后重试」，页面上**不许出现** `SQLITE_` / `no such table` / 表名。
 * 4. 400 `invalid_range` 给对应那句，不许串到 500 的文案上。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';
import { findLazyWirings, findMounts, findStaticImports } from './helpers/web-ast.js';

const { UsageTableView } = await importWeb<{ UsageTableView: any }>('features/settings/UsageSection');
const usageLib = await importWeb<{
  formatCacheHitRatio: (ratio: number | null | undefined) => string;
  formatTtft: (ttftMs: number | null | undefined) => { value: string; unit: 'ms' | 's' } | null;
  formatUsageCost: (value: number) => string;
  formatUsageTokens: (value: number) => string;
  usageErrorText: (code?: string) => string;
  USAGE_ERROR_TEXT: Record<string, string>;
}>('lib/usage');

const BOTS = [
  { id: 'bot-dj7z', name: '豆见' },
  { id: 'bot-gc2k', name: 'AI对话采集' },
];

const FILTERS = { from: '', to: '', botId: '' };

/** 一行数字列（缺省是一行「精确值、有缓存命中」的数据）；`totalTokens` 照服务端口径现算，不手填。 */
const counters = (over: Record<string, unknown> = {}): any => {
  const merged: any = {
    input: 1_200,
    output: 340,
    cacheRead: 8_000,
    cacheWrite: 120,
    cost: 0.0123,
    calls: 3,
    estimated: 0,
    cacheHitRatio: 8_000 / 9_320,
    ...over,
  };
  merged.totalTokens = merged.input + merged.output + merged.cacheRead + merged.cacheWrite;
  return merged;
};

const row = (day: string, over: Record<string, unknown> = {}): any => ({ day, ...counters(over) });

/** 与 `sumUsageCounters()` 同一个口径：求和后再算两个派生值（不是各行比例的均值）。 */
const totalOf = (rows: any[]): any => {
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0, estimated: 0 };
  for (const item of rows) {
    sum.input += item.input;
    sum.output += item.output;
    sum.cacheRead += item.cacheRead;
    sum.cacheWrite += item.cacheWrite;
    sum.cost += item.cost;
    sum.calls += item.calls;
    sum.estimated = Math.max(sum.estimated, item.estimated);
  }
  const prompt = sum.input + sum.cacheRead + sum.cacheWrite;
  return {
    ...sum,
    totalTokens: sum.input + sum.output + sum.cacheRead + sum.cacheWrite,
    cacheHitRatio: prompt > 0 ? sum.cacheRead / prompt : null,
  };
};

const payloadOf = (rows: any[]): any => ({
  timezone: 'Asia/Shanghai',
  from: rows.length > 0 ? rows[rows.length - 1].day : '2026-11-06',
  to: rows.length > 0 ? rows[0].day : '2026-11-12',
  rows,
  total: totalOf(rows),
});

const render = (view: any): Promise<string> =>
  renderUi(h(UsageTableView, { view, bots: BOTS, filters: FILTERS }));

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/**
 * 某一行自己的 HTML（从那个 `<tr>` 到它的 `</tr>`）。
 *
 * `needle` 按 `>${needle}` 找：标题里也有「2026-11-12 ~」这种字样，直接 `indexOf(day)` 会命中标题、切错行。
 */
const rowHtml = (html: string, needle: string): string => {
  const at = html.indexOf(`>${needle}`);
  assert.ok(at >= 0, `页面上找不到 ${needle} 这一行：${html.slice(0, 400)}`);
  const start = html.lastIndexOf('<tr', at);
  const end = html.indexOf('</tr>', at);
  return html.slice(start, end);
};

/** 7 天，倒序（服务端 `ORDER BY day DESC`）；只有 11-09 那天有一笔是估的。 */
const DAYS = ['2026-11-12', '2026-11-11', '2026-11-10', '2026-11-09', '2026-11-08', '2026-11-07', '2026-11-06'];
const WEEK = DAYS.map((day, index) =>
  row(day, {
    input: 1_000 + index * 100,
    cacheRead: 4_000,
    cost: 0.5,
    calls: index + 1,
    estimated: index === 3 ? 1 : 0,
    cacheHitRatio: 4_000 / 5_050,
  }),
);

test('正常数据：7 行按天倒序、8 列、底部合计行', async () => {
  const payload = payloadOf(WEEK);
  const html = await render({ status: 'ready', payload });
  const total = payload.total as any;

  assert.equal(countOf(html, 'data-testid="usage-row"'), 7, '应当渲染出 7 行');
  // 倒序：越新的日期越靠前（服务端已排好，前端只按给到的顺序画）。
  const positions = DAYS.map((day) => html.indexOf(`>${day}`));
  assert.ok(positions.every((at) => at >= 0), `7 天都要出现：${JSON.stringify(positions)}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '行序必须与接口一致（倒序）');

  // 合计行：第一列写「合计」，数字列是各行相加（不是最后一行的值）。
  const totalRow = rowHtml(html, '合计');
  assert.ok(totalRow.includes('data-testid="usage-total"'), '底部必须有合计行');
  assert.equal(countOf(html, '</th>'), 8, '列数：日期 / 输入 / 输出 / 缓存读 / 缓存写 / 调用次数 / 花费 / 缓存命中率');
  for (const label of ['日期', '输入', '输出', '缓存读', '缓存写', '调用次数', '花费', '缓存命中率']) {
    assert.ok(html.includes(`>${label}</th>`), `表头缺列：${label}`);
  }
  assert.ok(totalRow.includes(usageLib.formatUsageTokens(total.input)), `合计行的输入列应当是 ${total.input}`);
  assert.ok(totalRow.includes(usageLib.formatUsageTokens(total.calls)), `合计行的调用次数应当是 ${total.calls}`);
  assert.ok(totalRow.includes(usageLib.formatUsageCost(total.cost)), '合计行的花费应当是各行相加');
  assert.ok(totalRow.includes(usageLib.formatCacheHitRatio(total.cacheHitRatio)), '合计行的命中率用求和后的分子分母重算');
});

test('估算标记：`estimated: 1` 的那一行有，精确行没有', async () => {
  const html = await render({ status: 'ready', payload: payloadOf(WEEK) });

  assert.equal(countOf(html, 'data-testid="usage-estimated"'), 1, '7 行里只有一天是估的');
  assert.ok(rowHtml(html, '2026-11-09').includes('估算'), 'estimated: 1 的行必须带「估算」');
  for (const day of ['2026-11-12', '2026-11-11', '2026-11-10']) {
    assert.ok(!rowHtml(html, day).includes('估算'), `${day} 是实报，不许带「估算」`);
  }
  assert.ok(html.includes('估算'), '页面上要能看见「估算」这两个字');
});

test('零分母：`cacheHitRatio: null` 显示 `—`，页面上不许出现 `0%`', async () => {
  // 两天都有调用、但 cacheRead 与 prompt 都是 0（供应商没报缓存字段）→ 分母 0 → null。
  const rows = [
    row('2026-11-12', { input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatio: null }),
    row('2026-11-11', { input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatio: null }),
  ];
  const html = await render({ status: 'ready', payload: payloadOf(rows) });

  // 两行 + 合计行，三处都必须是 —（合计行的分母同样是 0）。
  assert.equal(countOf(html, '—'), 3, '行与合计行的命中率都该是 —');
  assert.ok(!html.includes('0%'), `零分母不是零命中，页面上不许出现 0%：${html}`);
});

test('命中率：`0` 是真的 0%（一次没命中），只有 `null` 才是 —；部分命中不四舍五入成 0.0% 或 100.0%', () => {
  assert.equal(usageLib.formatCacheHitRatio(null), '—');
  assert.equal(usageLib.formatCacheHitRatio(undefined), '—');
  assert.equal(usageLib.formatCacheHitRatio(0), '0.0%');
  assert.equal(usageLib.formatCacheHitRatio(0.8), '80.0%');
  assert.equal(usageLib.formatCacheHitRatio(1), '100.0%');
  assert.equal(usageLib.formatCacheHitRatio(0.9996), '99.96%');
  assert.equal(usageLib.formatCacheHitRatio(0.99999), '99.99%');
  assert.equal(usageLib.formatCacheHitRatio(0.0004), '0.04%');
  assert.equal(usageLib.formatCacheHitRatio(0.00001), '0.01%');

  assert.equal(usageLib.formatTtft(null), null);
  assert.equal(usageLib.formatTtft(0), null);
  assert.deepEqual(usageLib.formatTtft(380), { value: '380', unit: 'ms' });
  assert.deepEqual(usageLib.formatTtft(1420), { value: '1.4', unit: 's' });
});

test('空态：没有数据给一句人话，不画空表', async () => {
  const html = await render({ status: 'ready', payload: payloadOf([]) });

  assert.ok(html.includes('data-testid="usage-empty"'), '空态要有一个可断言的标记');
  assert.ok(html.includes('这段时间没有用量记录'), '空态文案');
  assert.ok(!html.includes('<table'), '不许渲染空表');
  assert.ok(!html.includes('data-testid="usage-total"'), '空态没有合计行');
});

test('500 `usage_unavailable`：只说「稍后重试」，SQLite 原文一个字都不许进页面', async () => {
  const html = await render({ status: 'error', code: 'usage_unavailable' });

  assert.ok(html.includes('data-testid="usage-error"'), '错误态要有一个可断言的标记');
  assert.ok(html.includes('稍后重试'), '500 要提示稍后重试');
  // 反控：服务端把 SQLite 原文咽下去了（D191 / G-16），前端也不许自己造一个。
  for (const forbidden of ['SQLITE_', 'no such table', 'usage_daily', 'SQLITE_BUSY']) {
    assert.ok(!html.includes(forbidden), `页面上不许出现 ${forbidden}：${html}`);
  }
  assert.ok(!html.includes('<table'), '错误态不许画空表');
  assert.ok(!html.includes('data-testid="usage-empty"'), '错误不是空态');
});

test('400 `invalid_range`：给对应那句，不许串到 500 的文案上', async () => {
  const html = await render({ status: 'error', code: 'invalid_range' });

  assert.ok(html.includes('开始日期不能晚于结束日期'), '400 的人话按 code 来');
  assert.ok(!html.includes('稍后重试'), '400 不是「稍后重试」那种失败');
  assert.ok(!html.includes('data-testid="usage-empty"'), '参数错不是空态');
});

test('错误码：四种码各不相同，未知码 / 没有码走兜底', () => {
  const text = usageLib.USAGE_ERROR_TEXT;
  assert.deepEqual(Object.keys(text).sort(), ['invalid_from', 'invalid_range', 'invalid_to', 'usage_unavailable']);
  assert.equal(new Set(Object.values(text)).size, 4, '四种码要是四句不同的人话');
  assert.equal(usageLib.usageErrorText('invalid_from'), text.invalid_from);
  assert.equal(usageLib.usageErrorText('invalid_to'), text.invalid_to);
  assert.equal(usageLib.usageErrorText('something_else'), usageLib.usageErrorText(undefined));
  assert.ok(usageLib.usageErrorText(undefined).includes('稍后重试'));
});

test('加载态：一句话，不占版式', async () => {
  const html = await render({ status: 'loading' });

  assert.ok(html.includes('data-testid="usage-loading"'));
  assert.ok(html.includes('正在读用量…'));
  assert.ok(!html.includes('<table'));
  assert.ok(!html.includes('data-testid="usage-error"'));
});

const { TABS } = await importWeb<{ TABS: Array<{ id: string; label: string }> }>('features/settings/modal/tabs');

test('页签数守卫：`TABS` 13 项（12 → 13 新增 `extensions`「功能扩展」页签），用量仍挂在 `data` 页签里', () => {
  // 11 → 12 是 R-09 / D199 的「定时任务」；12 → 13 曾是 R-10 的「记忆」（后移除回到 12）；
  // 12 → 13 现为 Feature Extensions 的「功能扩展」（extensions）。
  // 新增页签必须先改这条断言并在 PR 里写明从几到几。
  assert.equal(TABS.length, 13, '页签数变了：要么是误加，要么请同步改这条断言并写明从几到几');
  const ids = TABS.map((item) => item.id);
  assert.ok(ids.includes('data'), 'data 页签还在');
  assert.ok(ids.includes('extensions'), 'extensions 页签在位');
  assert.ok(!ids.includes('usage'), '没有新增 usage 页签');

  // D226：用量区块挂在 data 页签的 DataTab 里（不是 SettingsTabContent 的早退分支里）。
  const [usageMount] = findMounts('features/settings/modal/DataTab.tsx', 'UsageSection');
  assert.ok(usageMount !== undefined, '用量区块挂在 data 页签里');
  assert.ok(
    (usageMount.fallback ?? '').includes('正在读用量'),
    `data 页签里用量区块的兜底那句没了：${usageMount.fallback ?? '（没有 Suspense）'}`,
  );
});

test('懒加载接线：用量视图是独立 chunk，不是设置弹窗的静态依赖', () => {
  const section = readWebSource('features/settings/UsageSection.tsx');
  const DATA_TAB = 'features/settings/modal/DataTab.tsx';

  // D226：接线用 AST 看（哪条 lazy、指向哪个模块、外面有没有 Suspense），不再钉那一行源码的排版。
  const wiring = findLazyWirings(DATA_TAB).find((item) => item.tag === 'UsageSection');
  assert.ok(wiring !== undefined, '必须走 React.lazy（否则表格进设置弹窗那个 chunk，最大懒加载体积顶到预算硬线）');
  assert.equal(wiring.module, 'features/settings/UsageSection', '懒加载的模块路径');
  assert.equal(wiring.exportName, 'UsageSection', '.then 里取的具名导出');

  const statics = ['features/settings/SettingsModal.tsx', 'features/settings/modal/SettingsTabContent.tsx', DATA_TAB].flatMap(
    (file) =>
      findStaticImports(file).filter((statement) => !statement.typeOnly && statement.names.includes('UsageSection')),
  );
  assert.deepEqual(statics, [], '不许静态 import UsageSection（那它就进了设置弹窗的 chunk）');

  const [usageMount] = findMounts(DATA_TAB, 'UsageSection');
  assert.ok(usageMount?.suspense === true, 'lazy 组件外面必须有 Suspense（chunk 还没下完时给一行字）');
  assert.equal(usageMount.bareFallback, false, 'Suspense 要有真兜底，不能是空 fallback');

  // 展示层不发请求：请求只在连服务的那一层（`api(` 只出现在 UsageSection 里）。
  assert.equal(countOf(section, 'api<UsagePayload>'), 1, '只有连服务那层发一次请求');
  assert.match(section, /data-testid="usage-table"/);
});
