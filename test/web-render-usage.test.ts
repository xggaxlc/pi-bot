/**
 * G-7 用量页签（`UsageTab` / `UsageChart`）的显示口径、趋势计算与接线断言。
 *
 * 基座是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`：不跑 effect、不处理点击），
 * 所以这里测的是**纯展示**那一层 `UsageTabView` / `UsageChart`（三态进、HTML 出）与纯函数工具。连服务的 `UsageTab`
 * 只多一个 `useEffect` + `api()`，挂的就是这个组件，显示口径一模一样。
 *
 * 三条反控（写错就红）：
 * 1. `cacheHitRatio: null`（零分母）→ `—`，页面上**不许出现 `0%`**（含汇总条、图表、表格）。零分母不是零命中。
 * 2. 500 `usage_unavailable` 只给「稍后重试」，页面上**不许出现** `SQLITE_` / `no such table` / 表名。
 * 3. 400 `invalid_range` 给对应那句，不许串到 500 的文案上。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';
import { findMounts, findStaticImports } from './helpers/web-ast.js';
import { assertSettingsTabWiring } from './helpers/settings-tabs.js';

// 中文时间断言必须显式锁定 zh-Hans，不能依赖机器浏览器语言。
const i18nForTest = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
i18nForTest.setLocalePreference('zh-Hans');

const { UsageTab, UsageTabView } = await importWeb<{ UsageTab: any; UsageTabView: any }>(
  'features/settings/UsageTab',
);
const { UsageChart } = await importWeb<{ UsageChart: any }>('features/settings/UsageChart');
const usageLib = await importWeb<{
  buildLineSegments: <T>(items: readonly T[], getValue: (item: T) => number | null | undefined) => any[];
  buildUsageChartSeries: (payload: any) => any[];
  formatCacheHitRatio: (ratio: number | null | undefined) => string;
  formatCompactTokens: (value: number) => string;
  formatShortChartDay: (day: string) => string;
  formatTtft: (ttftMs: number | null | undefined) => { value: string; unit: 'ms' | 's' } | null;
  formatUsageTokens: (value: number) => string;
  niceAxisScale: (maxValue: number, options?: { tickCount?: number; minStep?: number }) => { max: number; ticks: number[] };
  shiftUsageDay: (day: string, deltaDays: number) => string;
  usageErrorText: (code?: string) => string;
  USAGE_ERROR_TEXT: Record<string, string>;
}>('features/settings/lib/usage');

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
    calls: 3,
    cacheHitRatio: 8_000 / 9_320,
    ...over,
  };
  merged.totalTokens = merged.input + merged.output + merged.cacheRead + merged.cacheWrite;
  return merged;
};

const row = (day: string, over: Record<string, unknown> = {}): any => ({ day, ...counters(over) });

/** 与 `sumUsageCounters()` 同一个口径：求和后再算两个派生值（不是各行比例的均值）。 */
const totalOf = (rows: any[]): any => {
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
  for (const item of rows) {
    sum.input += item.input;
    sum.output += item.output;
    sum.cacheRead += item.cacheRead;
    sum.cacheWrite += item.cacheWrite;
    sum.calls += item.calls;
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

const render = (view: any, extra: Record<string, unknown> = {}): Promise<string> =>
  renderUi(h(UsageTabView, { view, bots: BOTS, filters: FILTERS, ...extra }));

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/** 截取明细表 HTML，避免图表或标题里的相同日期/文字干扰行序断言。 */
const tableHtmlOf = (html: string): string => {
  const start = html.indexOf('data-testid="usage-table"');
  assert.ok(start >= 0, '找不到 usage-table');
  const end = html.indexOf('</table>', start);
  return html.slice(start, end);
};

/** 表格内某一行自己的 HTML（从 `<tr>` 到 `</tr>`）。 */
const rowHtml = (html: string, needle: string): string => {
  const tableHtml = tableHtmlOf(html);
  const at = tableHtml.indexOf(`>${needle}`);
  assert.ok(at >= 0, `表格里找不到 ${needle} 这一行：${tableHtml.slice(0, 400)}`);
  const start = tableHtml.lastIndexOf('<tr', at);
  const end = tableHtml.indexOf('</tr>', at);
  return tableHtml.slice(start, end);
};

/** 7 天，倒序（服务端 `ORDER BY day DESC`），含千万/十亿级体量验证 B/M 展示。 */
const DAYS = ['2026-11-12', '2026-11-11', '2026-11-10', '2026-11-09', '2026-11-08', '2026-11-07', '2026-11-06'];
const WEEK = DAYS.map((day, index) =>
  row(day, {
    input: 8_746_959 + index * 1_000_000,
    output: 1_236_972,
    cacheRead: 195_247_104,
    cacheWrite: 0,
    calls: 1_985 + index * 100,
    cacheHitRatio: 0.957,
  }),
);

test('大数单位格式化：B / M / K 与进位边界不出现 1000K / 1000M', () => {
  assert.equal(usageLib.formatCompactTokens(0), '0');
  assert.equal(usageLib.formatCompactTokens(-10), '0');
  assert.equal(usageLib.formatCompactTokens(Number.NaN), '0');
  assert.equal(usageLib.formatCompactTokens(340), '340');
  assert.equal(usageLib.formatCompactTokens(999.6), '1K');
  assert.equal(usageLib.formatCompactTokens(1_200), '1.2K');
  assert.equal(usageLib.formatCompactTokens(12_340), '12.3K');
  assert.equal(usageLib.formatCompactTokens(699_681), '700K');
  assert.equal(usageLib.formatCompactTokens(999_900), '1M');
  assert.equal(usageLib.formatCompactTokens(8_746_959), '8.75M');
  assert.equal(usageLib.formatCompactTokens(68_644_735), '68.6M');
  assert.equal(usageLib.formatCompactTokens(195_247_104), '195M');
  assert.equal(usageLib.formatCompactTokens(999_900_000), '1B');
  assert.equal(usageLib.formatCompactTokens(1_378_356_992), '1.38B');
  assert.equal(usageLib.formatCompactTokens(12_345_678_901), '12.3B');
});

test('正常数据：汇总条 + 趋势图 + 7 行按天倒序、8 列（总计在前）、仅 B/M 简写与精确 tooltip、底部合计行', async () => {
  const payload = payloadOf(WEEK);
  const html = await render({ status: 'ready', payload });
  const total = payload.total as any;

  // 汇总条 + 趋势图同时存在
  assert.ok(html.includes('data-testid="usage-summary"'), '应当渲染汇总指标条');
  assert.ok(html.includes('data-testid="usage-chart"'), '应当渲染趋势图表');
  assert.ok(html.includes('<svg'), '趋势图应当渲染 SVG');
  assert.ok(html.includes(usageLib.formatCompactTokens(total.totalTokens)), '汇总条展示总 Token（B/M 简写）');

  // 去掉「简写 / 完整数值」切换控件，统一展示 M/B 简写
  assert.ok(!html.includes('完整数值'), '不应存在「完整数值」切换按钮');
  assert.ok(!html.includes('简写 (B/M)'), '不应存在「简写 (B/M)」切换按钮');
  assert.ok(!html.includes('数值显示单位'), '不应存在数值显示单位切换控件');

  // 表格：7 行倒序 + 8 列（总计在日期之后、输入之前）+ 底部合计
  const tableHtml = tableHtmlOf(html);
  assert.equal(countOf(tableHtml, 'data-testid="usage-row"'), 7, '应当渲染出 7 行');
  const positions = DAYS.map((day) => tableHtml.indexOf(`>${day}`));
  assert.ok(positions.every((at) => at >= 0), `7 天都要出现在表格中：${JSON.stringify(positions)}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '行序必须与接口一致（倒序）');

  const expectedCols = ['日期', '总计', '输入', '输出', '缓存读', '缓存写', '调用次数', '缓存命中率'];
  assert.equal(countOf(tableHtml, '</th>'), expectedCols.length, '列数：日期 / 总计 / 输入 / 输出 / 缓存读 / 缓存写 / 调用次数 / 缓存命中率');
  const headPositions = expectedCols.map((label) => tableHtml.indexOf(`>${label}</th>`));
  assert.ok(headPositions.every((at) => at >= 0), `表头缺列：${JSON.stringify(headPositions)}`);
  assert.deepEqual([...headPositions].sort((a, b) => a - b), headPositions, '表头「总计」必须紧跟「日期」并排在「输入」之前');

  // 数据行：当日总计在输入前面，M/B 简写 + title 保留完整数值
  const firstDay = WEEK[0]!;
  const firstDayRow = rowHtml(html, firstDay.day);
  const firstDayTotalCompact = usageLib.formatCompactTokens(firstDay.totalTokens);
  const firstDayInputCompact = usageLib.formatCompactTokens(firstDay.input);
  assert.ok(firstDayRow.includes(`>${firstDayTotalCompact}</td>`), `当日总计应为简写 ${firstDayTotalCompact}`);
  assert.ok(firstDayRow.includes(usageLib.formatUsageTokens(firstDay.totalTokens)), '当日总计 title 应保留精确千分位数字');
  assert.ok(
    firstDayRow.indexOf(`>${firstDayTotalCompact}</td>`) < firstDayRow.indexOf(`>${firstDayInputCompact}</td>`),
    '当日总计列必须排在输入列前面',
  );

  // 底部合计行：总计 + 各列汇总均使用 M/B 简写，title 保留精确千分位数字
  const totalRow = rowHtml(html, '合计');
  assert.ok(totalRow.includes('data-testid="usage-total"'), '底部必须有合计行');
  assert.ok(totalRow.includes(`>${usageLib.formatCompactTokens(total.totalTokens)}</td>`), `合计行总计应为简写 ${usageLib.formatCompactTokens(total.totalTokens)}`);
  assert.ok(totalRow.includes(usageLib.formatCompactTokens(total.input)), `合计行输入应为简写 ${usageLib.formatCompactTokens(total.input)}`);
  assert.ok(totalRow.includes(usageLib.formatCompactTokens(total.cacheRead)), `合计行缓存读应为 B 级简写 ${usageLib.formatCompactTokens(total.cacheRead)}`);
  assert.ok(totalRow.includes(usageLib.formatUsageTokens(total.cacheRead)), '简写态 cell title 应保留精确千分位数字');
  assert.ok(!totalRow.includes(`>${usageLib.formatUsageTokens(total.cacheRead)}</td>`), '单元格正文只显示 M/B 简写，不显示完整数值');
  assert.ok(totalRow.includes(usageLib.formatUsageTokens(total.calls)), `合计行的调用次数应当是 ${total.calls}`);
  assert.ok(totalRow.includes(usageLib.formatCacheHitRatio(total.cacheHitRatio)), '合计行的命中率用求和后的分子分母重算');
});

test('今天单日视图：默认展示 1 天汇总、单日柱图与 1 行当日总计明细', async () => {
  const todayRow = row('2026-12-06', {
    input: 1_250_000,
    output: 898_000,
    cacheRead: 84_600_000,
    cacheWrite: 14_600,
    calls: 697,
    cacheHitRatio: 0.985,
  });
  const payload = payloadOf([todayRow]);
  const html = await render(
    { status: 'ready', payload },
    { filters: { from: '2026-12-06', to: '2026-12-06', botId: '' }, todayAnchor: '2026-12-06' },
  );

  assert.equal(presetPressed(html, '今天'), 'true', '当天范围默认亮起「今天」');
  assert.ok(html.includes('活跃 1 天'), '汇总条显示活跃 1 天');
  assert.ok(html.includes('1 天按日走势'), '图表显示 1 天按日走势');
  assert.equal(countOf(tableHtmlOf(html), 'data-testid="usage-row"'), 1, '今天视图表格只有 1 行');
  const dayRow = rowHtml(html, '2026-12-06');
  assert.ok(dayRow.includes(`>${usageLib.formatCompactTokens(todayRow.totalTokens)}</td>`), '单日明细展示当日总计');
});

test('没有花费列 / 估算标记：花费相关的字眼与标记都不在页面上', async () => {
  const html = await render({ status: 'ready', payload: payloadOf(WEEK) });
  const tableHtml = tableHtmlOf(html);
  assert.equal(countOf(tableHtml, 'data-testid="usage-estimated"'), 0);
  assert.ok(!html.includes('花费'), '花费列/卡片必须已经删掉');
  assert.ok(!html.includes('估算'), '估算标记必须已经删掉');
});

test('零分母：`cacheHitRatio: null` 显示 `—`，页面上（含汇总/图表/表格）不许出现 `0%`', async () => {
  const rows = [
    row('2026-11-12', { input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatio: null }),
    row('2026-11-11', { input: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatio: null }),
  ];
  const payload = payloadOf(rows);

  for (const metric of ['tokens', 'cacheHitRatio'] as const) {
    const html = await render({ status: 'ready', payload }, { chartMetric: metric });
    const tableHtml = tableHtmlOf(html);
    assert.equal(countOf(tableHtml, '—'), 3, '表格两行与合计行的命中率都该是 —');
    assert.doesNotMatch(
      html,
      /(?:^|[^0-9])0(?:\.0+)?%/,
      `零分母不是零命中，metric=${metric} 时页面不许出现 0% / 0.0%：${html}`,
    );
  }
});

test('趋势图多指标（tokens / calls / cacheHitRatio）与纯函数计算口径', async () => {
  // 1. 时序补齐：服务端倒序且跳过无用量日，图表序列须转为正序并按天补 0
  const sparse = payloadOf([
    row('2026-11-12', { input: 200, cacheRead: 800, cacheHitRatio: 0.8 }),
    row('2026-11-10', { input: 100, cacheRead: 0, cacheHitRatio: 0 }),
  ]);
  const series = usageLib.buildUsageChartSeries({ ...sparse, from: '2026-11-09', to: '2026-11-12' });
  assert.deepEqual(series.map((item) => item.day), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']);
  assert.equal(series[0].totalTokens, 0);
  assert.equal(series[0].cacheHitRatio, null, '空缺日命中率必须是 null，不是 0');
  assert.equal(series[2].totalTokens, 0);
  assert.equal(series[3].input, 200);

  // 2. 折线断点：null 不连成 0，只把非 null 段各自连线
  const segments = usageLib.buildLineSegments(series, (item: any) => item.cacheHitRatio);
  assert.equal(segments.length, 2, '11-10 与 11-12 被 11-11 的 null 断开成两段');
  assert.equal(segments[0][0].value, 0);
  assert.equal(segments[1][0].value, 0.8);

  // 3. 坐标轴刻度：0 值稳健、整数最小步长生效、大数刻度整洁
  assert.deepEqual(usageLib.niceAxisScale(0), { max: 0, ticks: [0] });
  const bigScale = usageLib.niceAxisScale(255_854_720, { tickCount: 4, minStep: 1 });
  assert.equal(bigScale.ticks[0], 0);
  assert.equal(bigScale.ticks[3], 300_000_000);
  const smallIntScale = usageLib.niceAxisScale(1, { tickCount: 4, minStep: 1 });
  assert.ok(smallIntScale.ticks[1]! >= 1, '整数指标刻度不出现小数');

  // 整数轴反回对照：峰值 4 / 7 曾让步长落到 1.5 / 2.5，网格线落在小数上，
  // 而标签被 `formatCompactTokens` 四舍五入成整数（0|2|3|5 / 0|3|5|8），两者对不上。
  assert.deepEqual(usageLib.niceAxisScale(4, { tickCount: 4, minStep: 1 }), {
    max: 6,
    ticks: [0, 2, 4, 6],
  });
  assert.deepEqual(usageLib.niceAxisScale(7, { tickCount: 4, minStep: 1 }), {
    max: 9,
    ticks: [0, 3, 6, 9],
  });
  for (let peak = 1; peak <= 200; peak += 1) {
    const scale = usageLib.niceAxisScale(peak, { tickCount: 4, minStep: 1 });
    assert.ok(
      scale.ticks.every((tick) => Number.isInteger(tick)),
      `peak=${peak} 整数轴刻不应出现小数：${scale.ticks.join(', ')}`,
    );
    assert.ok(scale.max >= peak, `peak=${peak} 轴上限 ${scale.max} 应覆盖峰值`);
    assert.deepEqual(
      scale.ticks.map((tick) => usageLib.formatCompactTokens(tick)),
      scale.ticks.map((tick) => String(tick)),
      `peak=${peak} 标签应与整数刻度一一对应`,
    );
  }

  // 小数轴（`minStep: 0`）行为不变：仍允许 0.25 / 1.5 这类整洁步长。
  assert.deepEqual(usageLib.niceAxisScale(12.5, { tickCount: 4 }), { max: 15, ticks: [0, 5, 10, 15] });
  assert.deepEqual(usageLib.niceAxisScale(0.001, { tickCount: 4 }), {
    max: 0.0012,
    ticks: [0, 0.0004, 0.0008, 0.0012],
  });

  // 4. 三个指标模式 SSR 均正常渲染
  const payload = payloadOf(WEEK);
  for (const metric of ['tokens', 'calls', 'cacheHitRatio'] as const) {
    const chartHtml = await renderUi(h(UsageChart, { payload, metric }));
    assert.ok(chartHtml.includes('data-testid="usage-chart"'));
    assert.ok(chartHtml.includes('<svg'), `metric=${metric} 应渲染 SVG 趋势图`);
  }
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

test('空态：没有数据给一句人话，不画空图和空表', async () => {
  const html = await render({ status: 'ready', payload: payloadOf([]) });

  assert.ok(html.includes('data-testid="usage-empty"'), '空态要有一个可断言的标记');
  assert.ok(html.includes('这段时间没有用量记录'), '空态文案');
  assert.ok(!html.includes('<table'), '不许渲染空表');
  assert.ok(!html.includes('data-testid="usage-chart"'), '空态不画空图');
  assert.ok(!html.includes('data-testid="usage-total"'), '空态没有合计行');

  // 带筛选条件命中空态时提供一键重置按钮
  const filteredEmpty = await render(
    { status: 'ready', payload: payloadOf([]) },
    { filters: { from: '', to: '', botId: 'bot-dj7z' } },
  );
  assert.ok(filteredEmpty.includes('重置筛选'));
});

test('排名表：有数据时按 Bot / 按供应商模型两张表在趋势图与每日明细之间，未知 Bot 显示 id', async () => {
  const botsRank = [
    {
      botId: 'bot-gc2k',
      ...counters({ input: 1_000, output: 500, cacheRead: 2_000, cacheWrite: 100, calls: 4, cacheHitRatio: 2_000 / 3_100 }),
    },
    {
      botId: 'bot-ghost',
      ...counters({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, calls: 1, cacheHitRatio: 0 }),
    },
    {
      botId: 'bot-dj7z',
      ...counters({ input: 10, output: 5, cacheRead: 20, cacheWrite: 0, calls: 1, cacheHitRatio: 20 / 30 }),
    },
  ];
  const modelsRank = [
    {
      model: 'zeta/model-b',
      ...counters({ input: 2_000, output: 1_000, cacheRead: 4_000, cacheWrite: 0, calls: 6, cacheHitRatio: 4_000 / 6_000 }),
    },
    {
      model: 'alpha/model-a',
      ...counters({ input: 100, output: 20, cacheRead: 30, cacheWrite: 5, calls: 2, cacheHitRatio: 30 / 135 }),
    },
  ];
  const payload = { ...payloadOf(WEEK), bots: botsRank, models: modelsRank };
  const html = await render({ status: 'ready', payload });

  assert.ok(html.includes('按 Bot'), '按 Bot 标题在');
  assert.ok(html.includes('按供应商/模型'), '按供应商/模型标题在');
  assert.ok(html.includes('3 个'), '按 Bot 标题旁有个数');
  assert.ok(html.includes('2 个'), '按供应商/模型标题旁有个数');
  assert.equal(countOf(html, 'data-testid="usage-by-bot-row"'), 3, '按 Bot 表三行');
  assert.equal(countOf(html, 'data-testid="usage-by-model-row"'), 2, '按供应商/模型表两行');

  // 位置：趋势图之后、每日明细之前。
  const chartAt = html.indexOf('data-testid="usage-chart"');
  const byBotAt = html.indexOf('data-testid="usage-by-bot"');
  const byModelAt = html.indexOf('data-testid="usage-by-model"');
  const dailyAt = html.indexOf('data-testid="usage-table"');
  assert.ok(chartAt >= 0 && byBotAt > chartAt, '按 Bot 表在趋势图之后');
  assert.ok(byModelAt > byBotAt, '按供应商/模型表在按 Bot 表之后');
  assert.ok(dailyAt > byModelAt, '两张排名表都在每日明细之前');

  // Bot 表顺序照服务端排好的来：已知 Bot 显示名字，未知 Bot 显示 id 本身、不写「已删除」。
  const byBotHtml = html.slice(byBotAt, byModelAt);
  const botPositions = ['AI对话采集', 'bot-ghost', '豆见'].map((label) => byBotHtml.indexOf(`>${label}<`));
  assert.ok(botPositions.every((at) => at >= 0), `Bot 表第一列要能找到名字/id：${JSON.stringify(botPositions)}`);
  assert.deepEqual([...botPositions].sort((a, b) => a - b), botPositions, 'Bot 表行序与接口一致');
  assert.ok(!html.includes('已删除'), '未知 Bot 不许写成已删除');
  assert.ok(
    byBotHtml.includes(`>${usageLib.formatCompactTokens(botsRank[0]!.totalTokens)}</td>`),
    '排名行复用每日明细的数字列（总 token 简写在第一数字列）',
  );

  const byModelHtml = html.slice(byModelAt, dailyAt);
  const modelPositions = ['zeta/model-b', 'alpha/model-a'].map((label) => byModelHtml.indexOf(`>${label}<`));
  assert.ok(modelPositions.every((at) => at >= 0), '模型名是库里存的字符串原样显示');
  assert.deepEqual([...modelPositions].sort((a, b) => a - b), modelPositions, '模型表行序与接口一致');
});

test('排名表缺席：空窗口仍是原来的空状态；老响应缺 bots / models 当空数组不打崩', async () => {
  const rank = {
    bots: [{ botId: 'bot-dj7z', ...counters() }],
    models: [{ model: 'alpha/model-a', ...counters() }],
  };
  const emptyHtml = await render({ status: 'ready', payload: { ...payloadOf([]), ...rank } });
  assert.ok(emptyHtml.includes('data-testid="usage-empty"'), '空窗口还是原来的空状态');
  assert.ok(!emptyHtml.includes('data-testid="usage-by-bot"'), '空窗口不另画按 Bot 空表');
  assert.ok(!emptyHtml.includes('data-testid="usage-by-model"'), '空窗口不另画按供应商/模型空表');
  assert.ok(!emptyHtml.includes('<table'), '空窗口不渲染任何表格');

  const legacyHtml = await render({ status: 'ready', payload: payloadOf(WEEK) });
  assert.ok(legacyHtml.includes('data-testid="usage-table"'), '每日明细照常渲染');
  assert.ok(!legacyHtml.includes('data-testid="usage-by-bot"'), '缺 bots 时不画按 Bot 表');
  assert.ok(!legacyHtml.includes('data-testid="usage-by-model"'), '缺 models 时不画按供应商/模型表');
});

test('500 `usage_unavailable`：只说「稍后重试」，SQLite 原文一个字都不许进页面', async () => {
  const html = await render({ status: 'error', code: 'usage_unavailable' });

  assert.ok(html.includes('data-testid="usage-error"'), '错误态要有一个可断言的标记');
  assert.ok(html.includes('稍后重试'), '500 要提示稍后重试');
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

test('加载态：有加载标记且不渲染空表格', async () => {
  const html = await render({ status: 'loading' });

  assert.ok(html.includes('data-testid="usage-loading"'));
  assert.ok(html.includes('正在读用量…'));
  assert.ok(!html.includes('<table'));
  assert.ok(!html.includes('data-testid="usage-error"'));
});

const { TABS, TAB_GROUPS, TABS_WITHOUT_FOOTER } = await importWeb<{
  TABS: Array<{ id: string; label: string }>;
  TAB_GROUPS: Array<{ title: string; tabIds: string[] }>;
  TABS_WITHOUT_FOOTER: Set<string>;
}>('features/settings/modal/tabs');

const { SettingsFooter } = await importWeb<{ SettingsFooter: any }>('features/settings/modal/SettingsFooter');
const { buildInitialDrafts, computeSettingsDirty } = await importWeb<{
  buildInitialDrafts: (payload: any) => Record<string, string | boolean>;
  computeSettingsDirty: (input: any) => { dirty: boolean; dirtyCount: number; dirtyTabs: Set<string> };
}>('features/settings/modal/settingsDirty');


test('TAB_GROUPS 完备：TABS 每个 id 出现且仅一次', () => {
  const seen = new Map<string, string>();
  for (const group of TAB_GROUPS) {
    for (const id of group.tabIds) {
      assert.equal(seen.has(id), false, `${id} 同时出现在「${seen.get(id)}」和「${group.title}」`);
      seen.set(id, group.title);
    }
  }
  const tabIds = TABS.map((item) => item.id);
  assert.deepEqual([...seen.keys()].sort(), [...tabIds].sort(), 'TAB_GROUPS 必须覆盖 TABS 的全部 id，且不多不少');
});

test('页签接线与守卫：`TABS` 18 项（17 → 18 新增 `swarm`「Swarm」页签），只读页隐藏底部保存栏', () => {
  // 11 → 12 定时任务；12 → 13 功能扩展；13 → 14 从「数据」拆出独立「用量」页签（usage）；
  // 14 → 15 新增「外部智能体」页签（acp）；15 → 16 是 Bot 批量导出 / 导入的「迁移」（transfer）；
  // 16 → 17 把浏览器扩展从「功能扩展」拆成独立「浏览器」页签（browser）；
  // 17 → 18 新增「Swarm」页签（swarm）。
  assert.equal(TABS.length, 18, '页签数变了：17 → 18 新增 Swarm 页签');
  const ids = TABS.map((item) => item.id);
  assert.ok(ids.includes('data'), 'data 页签还在');
  assert.ok(ids.includes('usage'), 'usage 页签已独立');
  assert.ok(ids.includes('extensions'), 'extensions 页签在位');
  assert.ok(ids.includes('browser'), 'browser 页签在位');
  assert.ok(ids.includes('swarm'), 'swarm 页签在位');
  assert.ok(ids.includes('transfer'), 'transfer 页签在位');
  assert.ok(
    TABS.some((item) => item.id === 'usage' && item.label === '用量'),
    'TABS 里要有一项 usage「用量」',
  );
  const dataGroup = TAB_GROUPS.find((g) => g.title === '数据与用量');
  assert.deepEqual(dataGroup?.tabIds, ['data', 'usage', 'transfer'], '「用量」「迁移」都归属「数据与用量」分组');
  assert.equal(TABS_WITHOUT_FOOTER.has('usage'), true, '只读用量页不显示「保存更改」底栏');
  assert.equal(TABS_WITHOUT_FOOTER.has('browser'), true, '浏览器页有自己的操作，不显示「保存更改」底栏');
  assert.equal(TABS_WITHOUT_FOOTER.has('security'), true, '安全策略点击即保存，不再显示「保存更改」底栏');
  assert.equal(TABS_WITHOUT_FOOTER.has('mcp'), true, 'MCP 服务增删改与 OAuth 全部即时自管，不显示「保存更改」底栏');
  assert.equal(TABS_WITHOUT_FOOTER.has('general'), true, '通用页四项改为即时保存，不显示「保存更改」底栏');

  // 独立页签接线：React.lazy + 不静态 import + SettingsTabContent 早退分支 + TabSkeleton + SETTINGS_TABS
  assertSettingsTabWiring({
    tabId: 'usage',
    tag: 'UsageTab',
    module: 'features/settings/UsageTab',
    why: '用量趋势图与每日明细随 usage 页签按需加载，不进设置弹窗主 chunk',
  });

  // DataTab 里不再挂载旧的 UsageSection
  assert.deepEqual(findMounts('features/settings/modal/DataTab.tsx', 'UsageSection'), []);
  assert.deepEqual(findMounts('features/settings/modal/DataTab.tsx', 'UsageTab'), []);
});

test('设置页悬浮保存胶囊条与判脏口径：改回原值即清脏、带重置按钮与跨页签提示', async () => {
  const formSrc = readWebSource('features/settings/modal/useSettingsForm.ts');
  assert.match(formSrc, /computeSettingsDirty\(/, 'useSettingsForm 要通过 computeSettingsDirty 计算 dirty / dirtyCount / dirtyTabs');
  assert.match(formSrc, /const resetDrafts = useCallback\(/, 'useSettingsForm 要提供 resetDrafts 一键重置草稿');
  assert.match(formSrc, /body: \{ values: \{ \[key\]: stored \} \}/, '通用页单键保存只 PUT 这一个 key');

  const modalSrc = readWebSource('features/settings/SettingsModal.tsx');
  assert.match(modalSrc, /const showFooter =/, '设置弹窗按 showFooter 按需浮出底部保存胶囊，平时不占底栏');
  assert.match(modalSrc, /onReset=\{form\.resetDrafts\}/, '悬浮胶囊条要接入 resetDrafts 重置按钮');
  assert.match(modalSrc, /form\.dirtyTabs\.has\(/, '侧边栏与移动端页签要显示未保存圆点');

  const tabContentSrc = readWebSource('features/settings/modal/SettingsTabContent.tsx');
  assert.match(tabContentSrc, /onDraftChange=\{form\.saveSetting\}/, '通用页的控件改动直接走单键即时保存');
  assert.match(tabContentSrc, /saveError=\{form\.settingSaveError\}/, '通用页要接收页内保存错误');

  // 1. 判脏纯函数：200 → 201 → 200 立即恢复干净；values 缺省走 default 也不误判脏。
  const samplePayload = {
    schema: [
      { key: 'runtime.maxTurns', group: 'limits', label: '上限', type: 'int', default: 200, min: 1, max: 2000 },
      { key: 'compaction.triggerTokens', group: 'context', label: '阈值', type: 'int', unit: 'k', default: 400000, min: 8192, max: 2_000_000 },
    ],
    values: { 'compaction.triggerTokens': 204850 },
    sources: {},
    modelCompaction: {},
  };
  const initialDrafts = buildInitialDrafts(samplePayload);
  const clean = computeSettingsDirty({
    payload: samplePayload,
    drafts: initialDrafts,
    overrideModels: [],
    overrideDrafts: {},
    pluginsPayload: null,
    codemodeScope: 'off',
  });
  assert.equal(clean.dirty, false, '初始快照（含缺省回退 default 与非整千 k 值）必须干净');
  assert.equal(clean.dirtyCount, 0);

  const edited = computeSettingsDirty({
    payload: samplePayload,
    drafts: { ...initialDrafts, 'runtime.maxTurns': '201' },
    overrideModels: [],
    overrideDrafts: {},
    pluginsPayload: null,
    codemodeScope: 'off',
  });
  assert.equal(edited.dirty, true, '200 改成 201 应判脏');
  assert.equal(edited.dirtyCount, 1);
  assert.equal(edited.dirtyTabs.has('limits'), true);

  const reverted = computeSettingsDirty({
    payload: samplePayload,
    drafts: { ...initialDrafts, 'runtime.maxTurns': '200' },
    overrideModels: [],
    overrideDrafts: {},
    pluginsPayload: null,
    codemodeScope: 'off',
  });
  assert.equal(reverted.dirty, false, '201 改回 200 必须立刻恢复不脏');
  assert.equal(reverted.dirtyCount, 0);
  assert.equal(reverted.dirtyTabs.size, 0);

  // 2. 悬浮胶囊条 SSR：有改动时带「重置」与「保存更改」，跨页签点名页签，保存成功只显绿色胶囊。
  const dirtyHtml = await renderUi(
    h(SettingsFooter, {
      retentionConfirm: '',
      error: '',
      saved: false,
      saving: false,
      disabled: false,
      dirty: true,
      dirtyCount: 1,
      currentTabDirty: true,
      onSave: () => {},
      onReset: () => {},
    }),
  );
  assert.ok(dirtyHtml.includes('data-testid="settings-unsaved-bar"'));
  assert.ok(dirtyHtml.includes('有 1 项未保存的修改'), '单条修改时显示精确计数');
  assert.ok(dirtyHtml.includes('重置'), '有未保存改动时提供重置按钮');
  assert.ok(dirtyHtml.includes('保存更改'));

  const otherTabHtml = await renderUi(
    h(SettingsFooter, {
      retentionConfirm: '',
      error: '',
      saved: false,
      saving: false,
      disabled: false,
      dirty: true,
      dirtyCount: 1,
      currentTabDirty: false,
      otherDirtyTabLabels: ['上下文'],
      onSave: () => {},
      onReset: () => {},
    }),
  );
  assert.ok(otherTabHtml.includes('上下文有未保存的修改'), '切到别的页签时指明哪个页签有未保存修改');

  const savedHtml = await renderUi(
    h(SettingsFooter, {
      retentionConfirm: '',
      error: '',
      saved: true,
      saving: false,
      disabled: false,
      dirty: false,
      onSave: () => {},
    }),
  );
  assert.ok(savedHtml.includes('已保存'), '保存成功后展示绿色已保存轻提示');
  assert.ok(!savedHtml.includes('保存更改'), '仅展示已保存轻提示时不带冗余保存按钮');
});

test('懒加载与分层：展示层和图表组件不发请求，UsageTab SSR 首帧是加载态', async () => {
  const usageTabSrc = readWebSource('features/settings/UsageTab.tsx');
  const usageChartSrc = readWebSource('features/settings/UsageChart.tsx');

  const statics = [
    'features/settings/SettingsModal.tsx',
    'features/settings/modal/SettingsTabContent.tsx',
    'features/settings/modal/DataTab.tsx',
  ].flatMap((file) =>
    findStaticImports(file).filter((statement) => !statement.typeOnly && statement.names.includes('UsageTab')),
  );
  assert.deepEqual(statics, [], '不许静态 import UsageTab');

  assert.equal(countOf(usageTabSrc, 'api<UsagePayload>'), 1, '只有连服务那层发一次请求');
  assert.equal(countOf(usageChartSrc, 'api('), 0, '图表组件不许自己发请求');
  assert.match(usageTabSrc, /data-testid="usage-table"/);

  const html = await renderUi(h(UsageTab, { bots: BOTS }));
  assert.ok(html.includes('data-testid="usage-section"'));
  assert.ok(html.includes('data-testid="usage-loading"'));
  assert.ok(html.includes('正在读用量…'));
});

// ---------------------------------------------------------------- #569 P2：日期筛选体验 / 图表读数一致 / 页签集合

/** 从整页 HTML 里抠出某个 `data-testid` 元素后面的一段（断言够用，不引 DOM 解析）。 */
const blockOf = (html: string, needle: string, span = 600): string => {
  const at = html.indexOf(needle);
  assert.ok(at >= 0, `找不到 ${needle}`);
  return html.slice(at, at + span);
};

/** 快捷窗口按钮自己的 HTML（用来断言 `aria-pressed`）。 */
const presetButtonHtml = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}</button>`);
  assert.ok(at >= 0, `找不到快捷按钮「${label}」`);
  return html.slice(html.lastIndexOf('<button', at), at + label.length + 10);
};

const presetPressed = (html: string, label: string): string | undefined =>
  /aria-pressed="(true|false)"/.exec(presetButtonHtml(html, label))?.[1];

test('#569 快捷窗口：默认「今天」，手选同区间窗口自动亮起对应按钮，跨零点跟着走', async () => {
  const payload = payloadOf(WEEK); // 2026-11-06 ~ 2026-11-12
  const at = (from: string, to = '2026-11-12') =>
    render(
      { status: 'ready', payload },
      { filters: { from, to, botId: '' }, todayAnchor: '2026-11-12' },
    );

  // 空日期（初始默认窗口）与手选当天都亮起「今天」
  const emptyHtml = await render({ status: 'ready', payload }, { todayAnchor: '2026-11-12' });
  assert.equal(presetPressed(emptyHtml, '今天'), 'true', '默认空窗口亮起「今天」');
  assert.equal(presetPressed(emptyHtml, '最近 7 天'), 'false');

  const today = await at('2026-11-12', '2026-11-12');
  assert.equal(presetPressed(today, '今天'), 'true', '手选今天亮起「今天」');
  assert.equal(presetPressed(today, '最近 7 天'), 'false');

  const week = await at('2026-11-06');
  assert.equal(presetPressed(week, '最近 7 天'), 'true', '7 天窗口要亮起「最近 7 天」');
  assert.equal(presetPressed(week, '今天'), 'false');
  assert.equal(presetPressed(week, '最近 14 天'), 'false');

  assert.equal(presetPressed(await at('2026-10-30'), '最近 14 天'), 'true', '14 天照旧');
  assert.equal(presetPressed(await at('2026-10-14'), '最近 30 天'), 'true', '30 天照旧');

  // 任意窗口（含单选昨天）仍是自定义：四个按钮都不亮
  for (const custom of [await at('2026-11-08'), await at('2026-11-11', '2026-11-11')]) {
    for (const label of ['今天', '最近 7 天', '最近 14 天', '最近 30 天']) {
      assert.equal(presetPressed(custom, label), 'false', `${label} 不该亮`);
    }
  }

  // `todayAnchor` 是连服务那层每 60 秒喂进来的「今天」：跨零点后快捷窗口跟着走，而不是停在首次渲染那天
  const stale = await render(
    { status: 'ready', payload },
    { filters: { from: '2026-11-13', to: '2026-11-13', botId: '' }, todayAnchor: '2026-11-13' },
  );
  assert.equal(presetPressed(stale, '今天'), 'true', '跨零点后按新的今天亮起「今天」');
});

test('#569 只填「到」：按默认今天窗口补出「从」，不再把用户推给「开始日期不能晚于结束日期」', () => {
  // 服务端口径是 from / to 缺省均为 today；只填「到」= 过去的某天时 from > to → invalid_range，
  // 而用户根本没填开始日期。前端先补出同长的默认窗口（当天）。
  const filled = usageLib.checkUsageDateRange('', '2026-11-01');
  assert.equal(filled.error, undefined);
  assert.deepEqual({ from: filled.from, to: filled.to }, { from: '2026-11-01', to: '2026-11-01' });

  // 两个都填且倒序：不发请求，直接给那句人话
  const reversed = usageLib.checkUsageDateRange('2026-11-10', '2026-11-01');
  assert.equal(reversed.error, usageLib.USAGE_ERROR_TEXT.invalid_range);

  // 都没填 / 只填「从」：原样交给服务端（to 缺省 = 今天）
  assert.deepEqual(usageLib.checkUsageDateRange('', ''), { from: '', to: '' });
  assert.deepEqual(usageLib.checkUsageDateRange('2026-11-01', ''), { from: '2026-11-01', to: '' });
});

test('#569 日期校验的展示：倒序日期给那句人话，不当成请求失败', async () => {
  const html = await render(
    { status: 'ready', payload: payloadOf(WEEK) },
    { filterError: usageLib.USAGE_ERROR_TEXT.invalid_range },
  );
  assert.ok(blockOf(html, 'data-testid="usage-filter-error"', 1_200).includes('开始日期不能晚于结束日期'));
  assert.ok(!html.includes('data-testid="usage-error"'), '筛选条件的问题不是请求失败');
});

test('#569 回填：服务端默认窗口的响应把实际 from/to 写回输入框，用户填过的日期不动', () => {
  const payload = payloadOf(WEEK);
  assert.deepEqual(usageLib.backfillUsageDateFilter({ from: '', to: '', botId: '' }, payload), {
    from: '2026-11-06',
    to: '2026-11-12',
    botId: '',
  });
  assert.deepEqual(
    usageLib.backfillUsageDateFilter({ from: '2026-11-08', to: '2026-11-09', botId: 'bot-dj7z' }, payload),
    { from: '2026-11-08', to: '2026-11-09', botId: 'bot-dj7z' },
    '用户自己填的窗口不许被回填覆盖',
  );
});

test('#569 接线：连服务那层用同一套校验 / 回填，并每 60 秒喂一次「今天」', () => {
  const src = readWebSource('features/settings/UsageTab.tsx');
  assert.ok(src.includes('checkUsageDateRange'), '日期校验要走 lib 里的同一个函数');
  assert.ok(src.includes('backfillUsageDateFilter'), '回填要走 lib 里的同一个函数');
  assert.ok(src.includes('subscribeElapsedMinuteTick'), '跨零点要按分钟刻度刷「今天」，走共享 liveClock');
  assert.ok(!src.includes('setInterval'), 'features/ 里不许自建定时器（web-render-sidebar-status 门禁）');
  assert.ok(src.includes('todayAnchor'), '「今天」由连服务那层传下来，展示层不自己起定时器');
});

test('#569 图表读数一致：关掉「缓存读」后，读数栏与 a11y 读数都是「可见序列合计」', async () => {
  const only = payloadOf([
    row('2026-11-12', { input: 1_000, output: 2_000, cacheRead: 500_000, cacheWrite: 3_000, cacheHitRatio: 0.9 }),
  ]);
  const visible = 1_000 + 2_000 + 3_000;
  const full = visible + 500_000;
  assert.notEqual(
    usageLib.formatCompactTokens(visible),
    usageLib.formatCompactTokens(full),
    '夹具要让两种口径读得出差别',
  );

  const filtered = await renderUi(
    h(UsageChart, { payload: only, metric: 'tokens', defaultVisibleSeries: { cacheRead: false } }),
  );
  const readout = blockOf(filtered, 'data-testid="usage-chart-readout"', 1_400);
  assert.ok(
    readout.includes(usageLib.formatCompactTokens(visible)),
    `读数栏应是可见序列合计 ${visible}：${readout}`,
  );
  assert.ok(
    !readout.includes(usageLib.formatCompactTokens(full)),
    `读数栏不许用 totalTokens（含被关掉的缓存读）：${readout}`,
  );
  assert.ok(readout.includes('可见合计'), '口径不是全量时，标签要写明「可见合计」');

  const aria = /aria-label="2026-11-12[^"]*"/.exec(filtered)?.[0] ?? '';
  assert.ok(
    aria.includes(usageLib.formatCompactTokens(visible)),
    `a11y 读数要与读数栏同口径：${aria}`,
  );
  assert.ok(aria.includes('可见序列合计'), `a11y label 要写明「可见序列合计」：${aria}`);

  // 全选时两个口径本来就相同：标签回到「总计」，不出现「可见」二字
  const all = await renderUi(h(UsageChart, { payload: only, metric: 'tokens' }));
  const allReadout = blockOf(all, 'data-testid="usage-chart-readout"', 1_400);
  assert.ok(allReadout.includes(usageLib.formatCompactTokens(full)), '全选时读数就是 totalTokens');
  assert.ok(!allReadout.includes('可见'), '全选时不许出现「可见」字样');
});

const routeLib = await importWeb<{ parseHash: (hash: string) => any; SETTINGS_TABS: readonly string[] }>(
  'store/route',
);

test('#569 页签集合一致：`SETTINGS_TABS` 与 `TABS` 一一对应，没有落不到页签的死值（memory）', () => {
  assert.deepEqual(
    [...routeLib.SETTINGS_TABS].sort(),
    TABS.map((item) => item.id).sort(),
    '两处页签集合必须一致：不一致就会有一页 hash 能写却打不开',
  );
  assert.ok(
    !routeLib.SETTINGS_TABS.includes('memory'),
    'memory 没有对应页签，留着会让 #/settings/memory 静默落到别的页签',
  );
  assert.equal(routeLib.parseHash('#/b/bot-a/settings/memory').settingsTab, null, '不认识的页签当没写');
  assert.equal(routeLib.parseHash('#/b/bot-a/settings/usage').settingsTab, 'usage', '真页签照旧解析');
});

test('#569 空态的重置按钮：默认今天窗口（回填后 from/to 有值）不算「自定义筛选」', async () => {
  const empty = payloadOf([]);
  const at = (filters: Record<string, string>) =>
    render({ status: 'ready', payload: empty }, { filters: { ...filters, botId: filters.botId ?? '' }, todayAnchor: '2026-11-12' });

  const def = await at({ from: '2026-11-12', to: '2026-11-12' });
  assert.ok(def.includes('data-testid="usage-empty"'));
  assert.ok(!def.includes('重置筛选'), '默认今天窗口没有可重置的筛选');

  const botFiltered = await at({ from: '2026-11-12', to: '2026-11-12', botId: 'bot-dj7z' });
  assert.ok(botFiltered.includes('重置筛选（全部 Bot · 今天）'), '按 Bot 筛过就能重置回今天');
  const weekFiltered = await at({ from: '2026-11-06', to: '2026-11-12' });
  assert.ok(weekFiltered.includes('重置筛选（全部 Bot · 今天）'), '7 天窗口仍可一键回默认今天');
});
