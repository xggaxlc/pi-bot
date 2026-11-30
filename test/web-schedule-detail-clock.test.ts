/**
 * #568 review P2：定时任务详情弹窗的**时间与语义**。
 *
 * 1. 弹窗常开时倒计时不走：`nowMs = Date.now()` 只在渲染那一刻取一次，弹窗挂在那儿不动，
 *    「下次触发」的「2 小时后」就永远不变。现在走 `useDetailNow`（分钟刻度，共享 `lib/liveClock.ts`）。
 * 2. `(schedule.kind === 'cron' || schedule.kind !== 'every')` 恒为真：`every` 也要渲染时区行，
 *    `at`（一次性时间戳）更是只剩一行无意义的时区。收成「只有 cron 才有表达式 + 时区」。
 * 3. 卡片主区的 `<button>` 里装着 `<h5>` / `<p>` / 分块 `<div>` —— `<button>` 的内容模型只允许短语内容。
 *    改成 `div[role=button]`；父组件没传 `onViewClick` 时整块退成普通容器（不可点、不可聚焦、不报「查看详情」）。
 *
 * 负对照：把 `useDetailNow` 里的订阅删掉（直接 `return`）→「定时器到点后倒计时跟着走」那条会红；
 * 把卡片改回 `<button>` →「可点击区必须是 div[role=button]」那条会红（均已手工跑过 mutation）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, webRoot } from './helpers/web.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { useDetailNow } = await importWeb<{ useDetailNow: (open: boolean) => number }>('features/board/useDetailNow');

// ------------------------------------------------------------------ 1. 分钟刻度

test('useDetailNow：进弹窗排一个分钟刻度的定时器，到点「现在」跟着走，卸载即退订', async () => {
  const longTimers: { id: number; delay: number; fire: () => void }[] = [];
  const cleared: number[] = [];
  let seq = 0;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;

  // 只截 ≥1s 的定时器（liveClock 的分钟刻度）；<1s 的照旧走真实定时器，React 自己的调度不受影响。
  (globalThis as unknown as Record<string, unknown>).setTimeout = (cb: any, delay?: number, ...rest: any[]) => {
    if (Number(delay ?? 0) < 1000) return realSetTimeout(cb, delay as any, ...rest);
    const id = ++seq;
    longTimers.push({ id, delay: Number(delay ?? 0), fire: () => cb(...rest) });
    return id;
  };
  (globalThis as unknown as Record<string, unknown>).clearTimeout = (id: any) => {
    cleared.push(Number(id));
  };
  Date.now = () => fakeNow;

  const values: number[] = [];
  const Probe = ({ open }: { open: boolean }) => {
    values.push(useDetailNow(open));
    return null;
  };

  try {
    let tree: any;
    await act(async () => {
      tree = create(h(Probe, { open: false }));
    });
    assert.equal(longTimers.length, 0, '弹窗关着就不该排定时器');
    assert.equal(values[values.length - 1], fakeNow);

    await act(async () => {
      tree.update(h(Probe, { open: true }));
    });
    assert.equal(values[values.length - 1], fakeNow, '进弹窗先取一次当前时间');
    assert.equal(longTimers.length, 1, '进弹窗应排一个分钟刻度的定时器（走共享 liveClock）');
    const delay = longTimers[0]!.delay;
    assert.ok(delay > 59_000 && delay <= 60_200, `分钟刻度的 delay 应接近 60s，实际 ${delay}`);

    // 时间推进 61 秒后定时器到点：倒计时的「现在」必须跟着走（这就是被修的「弹窗常开时冻住」）
    fakeNow += 61_000;
    await act(async () => {
      longTimers[0]!.fire();
    });
    assert.equal(values[values.length - 1], fakeNow, '到点后应重新取 Date.now()，倒计时才会走');
    assert.ok(longTimers.length >= 2, '到点后应重新排下一次分钟刻度');

    await act(async () => {
      tree.unmount();
    });
    assert.ok(cleared.length >= 1, '卸载应 clearTimeout（退订 liveClock，不留定时器）');
  } finally {
    Date.now = realNow;
    (globalThis as unknown as Record<string, unknown>).setTimeout = realSetTimeout;
    (globalThis as unknown as Record<string, unknown>).clearTimeout = realClearTimeout;
  }
});

test('接线守卫：详情弹窗必须用 useDetailNow 取「现在」', async () => {
  const source = readWebSource('features/board/ScheduleDetailModal.tsx');
  assert.match(source, /useDetailNow\(open\)/, 'ScheduleDetailModal 必须用 useDetailNow(open) 驱动倒计时');
  assert.doesNotMatch(source, /const nowMs = Date\.now\(\)/, '渲染期取一次 Date.now() 就是「倒计时不走」的病根');
});

// ------------------------------------------------------------------ 2/3. 弹窗与卡片语义

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const baseSchedule = {
  botId: BOT.id,
  prompt: '巡检磁盘并汇总异常。',
  timezone: 'Asia/Shanghai',
  enabled: true,
  deleteAfterRun: false,
  runningRunId: null,
  runtimeTaskId: null,
  routineTaskId: null,
  nextRunAt: Date.now() + 2 * 3600_000,
  lastRunAt: Date.now() - 24 * 3600_000,
  lastStatus: 'completed',
  lastResult: '磁盘使用率 42%。',
  lastError: '',
  runCount: 22,
  consecutiveFailures: 0,
  createdBy: 'bot',
  createdAt: 1,
  updatedAt: 1,
  deliver: 'if_needed',
  context: 'fresh',
};

const CRON = {
  ...baseSchedule,
  id: 'sched-cron',
  title: '每日巡检',
  kind: 'cron',
  cronExpr: '30 23 * * *',
  everyMs: null,
  atMs: null,
  scheduleSummary: '每天 23:30',
};

const EVERY = {
  ...baseSchedule,
  id: 'sched-every',
  title: '每 5 分钟',
  kind: 'every',
  cronExpr: null,
  everyMs: 300_000,
  atMs: null,
  scheduleSummary: '每 5 分钟',
};

const AT = {
  ...baseSchedule,
  id: 'sched-at',
  title: '一次性提醒',
  kind: 'at',
  cronExpr: null,
  everyMs: null,
  atMs: Date.now() + 3600_000,
  scheduleSummary: '单次 · 1 小时后',
};

const noop = () => {};
const asyncNoop = async () => {};

test('详情弹窗：只有 cron 才渲染「表达式 · 时区」，every / at 不再挂无意义的时区行', async () => {
  const { ScheduleDetailModal } = await importWeb<{ ScheduleDetailModal: any }>(
    'features/board/ScheduleDetailModal',
  );
  const render = (schedule: any) =>
    renderUi(
      h(ScheduleDetailModal, {
        open: true,
        onOpenChange: noop,
        schedule,
        bot: BOT,
        onEdit: noop,
        onOpenRuns: noop,
        onToggleEnabled: asyncNoop,
        onRunNow: asyncNoop,
        onCancelRun: asyncNoop,
      }),
    );

  const cronHtml = await render(CRON);
  assert.ok(cronHtml.includes('30 23 * * *'), 'cron 应展示原始表达式');
  assert.ok(cronHtml.includes('Asia/Shanghai'), 'cron 应展示时区');

  const everyHtml = await render(EVERY);
  assert.ok(everyHtml.includes('每 5 分钟'));
  assert.equal(everyHtml.includes('Asia/Shanghai'), false, 'every 是固定间隔，挂时区是噪音');

  const atHtml = await render(AT);
  assert.ok(atHtml.includes('一次性提醒'));
  assert.equal(atHtml.includes('Asia/Shanghai'), false, 'at 是一次性时间戳，时区行无意义');
});

test('定时任务卡片：可点击区是 div[role=button]（不是包着 h5/p 的 <button>）', async () => {
  const { ScheduledTasksSection } = await importWeb<{ ScheduledTasksSection: any }>(
    'features/inspector/ScheduledTasksSection',
  );
  const renderSection = (onViewClick?: (schedule: any) => void) =>
    renderUi(
      h(ScheduledTasksSection, {
        schedules: [CRON],
        activeBot: BOT,
        defaultOpen: true,
        onCreateClick: noop,
        onViewClick,
        onEditClick: noop,
        onOpenRuns: noop,
        onToggleEnabled: asyncNoop,
        onRunNow: asyncNoop,
        onCancelRun: asyncNoop,
        onDelete: asyncNoop,
      }),
    );

  const html = await renderSection(noop);
  const labelAt = html.indexOf('aria-label="查看定时任务');
  assert.notEqual(labelAt, -1, '可点击时卡片应有 aria-label');
  const tagStart = html.lastIndexOf('<', labelAt);
  const tagName = html.slice(tagStart + 1).split(/[\s>]/)[0];
  assert.equal(tagName, 'div', '`<button>` 的内容模型只允许短语内容，里面装着 h5/p/div 是非法 HTML');
  const openingTag = html.slice(tagStart, html.indexOf('>', tagStart) + 1);
  assert.match(openingTag, /role="button"/);
  assert.match(openingTag, /tabindex="0"/, 'div[role=button] 必须可聚焦，键盘用户才点得开');

  // h5 与指令预览的 <p> 都在这个 div 里，中间不许出现 <button>（否则还是嵌套在按钮里）
  const h5At = html.indexOf('<h5', labelAt);
  assert.notEqual(h5At, -1, '标题应仍在可点击区内');
  const pEnd = html.indexOf('</p>', labelAt);
  assert.notEqual(pEnd, -1, '指令预览应仍在可点击区内');
  assert.equal(html.slice(labelAt, pEnd).includes('<button'), false, '可点击区里不许再套 <button>');
  assert.ok(html.includes('查看详情'));
});

test('定时任务卡片：父组件没传 onViewClick 时整块退成普通容器（不可点、不报「查看详情」）', async () => {
  const { ScheduledTasksSection } = await importWeb<{ ScheduledTasksSection: any }>(
    'features/inspector/ScheduledTasksSection',
  );
  const html = await renderUi(
    h(ScheduledTasksSection, {
      schedules: [CRON],
      activeBot: BOT,
      defaultOpen: true,
      onCreateClick: noop,
      onEditClick: noop,
      onOpenRuns: noop,
      onToggleEnabled: asyncNoop,
      onRunNow: asyncNoop,
      onCancelRun: asyncNoop,
      onDelete: asyncNoop,
    }),
  );

  assert.equal(html.includes('aria-label="查看定时任务'), false, '没有详情入口就不该报「可查看详情」');
  assert.equal(html.includes('查看详情'), false, '没有详情入口就不该显示「查看详情 ›」');
  assert.equal(html.includes('role="button"'), false, '没有详情入口就不该是可点击 / 可聚焦的控件');
});
