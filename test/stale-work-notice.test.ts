/**
 * G-31 的界面一半：「卡住的行」在面板上不能隐形。
 *
 * 组件是受控的（`report` / `error` 都由 props 给，自己不取数），所以能直接 `renderUi` 断真渲染出来的 HTML：
 *   - 有卡住的行 → 标题说清「不会再有任何进展」+ 逐条 id / 标题 / 多久没动 / 判据 / 怎么清；
 *   - 真的没有 → 什么都不渲染（面板平时不多一块）；
 *   - **查不到 ≠ 没有**：`ok:false` 与请求失败都要明说，不能显示成「一切正常」。
 *
 * 另有一条接线断言：`AboutTab` 打开时真的去查 `/api/system/stale-work` 并渲染这块（`renderUi` 不跑 effect，
 * 整页渲染测不出来）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { StaleWorkNotice } = await importWeb<{ StaleWorkNotice: any }>('features/settings/StaleWorkNotice');

const ITEM = {
  kind: 'subagent' as const,
  id: 'sa-1',
  title: '并行调研',
  botId: 'b-to',
  botName: '豆见',
  runtimeTaskId: '8',
  at: 1_800_000_000_000,
  ageMs: 20 * 60_000,
  status: 'running' as const,
  reason: 'runtime_blocked',
  detail: '运行时没有能接手任务 #8 的定义（task_too_old）：它不会再有进展',
  action: '分身：侧栏「分身」里取消',
};

const REPORT = {
  ok: true,
  checkedAt: 1_800_000_000_000,
  minAgeMs: 120_000,
  total: 1,
  truncated: false,
  items: [ITEM],
};

test('有卡住的行：真渲染出 id / 标题 / Bot 名字 / 判据 / 怎么清', async () => {
  const html = await renderUi(h(StaleWorkNotice, { report: REPORT }));
  assert.match(html, /有 1 个运行中的任务卡住了/);
  assert.match(html, /不会再有任何进展/);
  assert.match(html, /仍在占用 Bot 的同时执行名额/);
  assert.match(html, /sa-1/);
  assert.match(html, /\[分身\]/);
  assert.match(html, /并行调研/);
  assert.match(html, /豆见/);
  assert.match(html, /20 分钟没动/);
  assert.match(html, /task_too_old/);
  assert.match(html, /怎么清：分身：侧栏「分身」里取消/);
});

test('真的没有 / 还没查：不渲染（面板不该平时多一块）', async () => {
  assert.equal(await renderUi(h(StaleWorkNotice, { report: null })), '');
  assert.equal(await renderUi(h(StaleWorkNotice, { report: { ...REPORT, total: 0, items: [] } })), '');
});

test('查不到 ≠ 没有：ok:false 与请求失败都显眼，不显示成「一切正常」', async () => {
  const notChecked = await renderUi(
    h(StaleWorkNotice, { report: { ...REPORT, ok: false, total: 0, items: [], error: 'harness closed' } }),
  );
  assert.match(notChecked, /无法判断有没有卡住的任务/);
  assert.match(notChecked, /harness closed/);
  assert.match(notChecked, /不是「没有」/);

  const failed = await renderUi(h(StaleWorkNotice, { report: null, error: 'HTTP 500' }));
  assert.match(failed, /暂时查不到卡住的任务/);
  assert.match(failed, /这不代表没有/);

  // 清单被截断时要说「还有没列出的」（不能让人以为清完这几条就干净了）。
  const truncated = await renderUi(
    h(StaleWorkNotice, { report: { ...REPORT, total: 9, truncated: true, items: [ITEM] } }),
  );
  assert.match(truncated, /有 9 个运行中的任务卡住了/);
  assert.match(truncated, /还有更多没列出/);
});

test('接线：关于页打开时查一次 /api/system/stale-work，并把这块渲染出来', () => {
  const about = readWebSource('features/settings/AboutTab.tsx');
  assert.match(about, /getStaleWork\(\)/);
  assert.match(about, /<StaleWorkNotice report=\{staleWork\} error=\{staleWorkError\} \/>/);
  // 查不到时不能静默：catch 里要留错误文案给这块显示。
  const catchBlock = about.slice(about.indexOf('setStaleWork(await getStaleWork())'));
  assert.match(catchBlock.slice(0, 400), /setStaleWorkError\(/);

  const api = readWebSource('lib/api/system-desktop.ts');
  assert.match(api, /\/api\/system\/stale-work/);
});
