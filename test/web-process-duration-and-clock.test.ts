import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EntryRecord } from '@earendil-works/pi-durable';
import { EntryTelemetryDb } from '../src/db/entry-telemetry.js';
import { createLiveView } from '../src/runtime/live-view.js';
import { formatThreadEntry } from '../src/runtime/live-view-entries.js';
import { h, importWeb, renderUi } from './helpers/web.js';

// 中文时间断言必须显式锁定 zh-Hans，不能依赖机器浏览器语言。
const i18nForTest = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
i18nForTest.setLocalePreference('zh-Hans');

const {
  buildFoldedProcessLayout,
  buildProcessGroupLayout,
  computeProcessGroupDurationMs,
  formatProcessDuration,
  mergeLiveProcessGroup,
  processGroupEqual,
} = await importWeb<{
  buildFoldedProcessLayout: (
    entries: any[],
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number>; thinkingFolded: Set<number> };
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
  computeProcessGroupDurationMs: (items: any[]) => number | undefined;
  formatProcessDuration: (ms?: number) => string;
  mergeLiveProcessGroup: (params: any) => any;
  processGroupEqual: (a?: any, b?: any) => boolean;
}>('lib/processGroup');

const { buildChatEntryRows, formatEntryTimestamp } = await importWeb<{
  buildChatEntryRows: (params: any) => any[];
  formatEntryTimestamp: (ts: number, nowMs?: number) => string;
}>('features/chat/entry/rowModel');

const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { EntryTimestamp } = await importWeb<{ EntryTimestamp: any }>('components/EntryTimestamp');
const {
  nextTimestampTransitionMs,
  nextElapsedMinuteTickMs,
  elapsedMinuteTickDelayMs,
  subscribeTimestampTick,
  subscribeElapsedMinuteTick,
} = await importWeb<{
  nextTimestampTransitionMs: (ts: number, nowMs?: number) => number | null;
  nextElapsedMinuteTickMs: (start: number, nowMs?: number) => number | null;
  elapsedMinuteTickDelayMs: (start: number, nowMs?: number) => number | null;
  subscribeTimestampTick: (ts: number, onTick: () => void) => () => void;
  subscribeElapsedMinuteTick: (start: number, onTick: () => void) => () => void;
}>('lib/liveClock');

const BOT = { id: 'bot-a', name: '平台维护' };

test('formatThreadEntry projects tool durationMs/startedAt and assistant thinkingDurationMs across restarts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-duration-'));
  try {
    const telemetryDb = new EntryTelemetryDb(path.join(tmpDir, 'entry-telemetry.db'));
    try {
      let timingEnabled = true;
      const now = Date.now();
      const live = createLiveView({
        store: {} as never,
        models: {} as never,
        threads: { botIdOf: () => 'bot-a' },
        memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
        decisionOf: () => undefined,
        entryTelemetryOf: (entryId) => telemetryDb.get(entryId),
        recordEntryTelemetry: (input) => telemetryDb.record(input),
        decodeTiming: () =>
          timingEnabled
            ? { ttftMs: 420, durationMs: 6_500, decodeDurationMs: 2_300, firstTextMs: 4_200 }
            : undefined,
      });

      const assistantRecord = {
        id: 10,
        conversationId: 1,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet',
            stopReason: 'stop',
            timestamp: now - 6_500,
            durationMs: 6_500,
            usage: { input: 100, output: 80, cacheRead: 0, cacheWrite: 0 },
            content: [
              { type: 'thinking', thinking: '先分析一下' },
              { type: 'text', text: '结论如下。' },
            ],
          },
        ],
      } as unknown as EntryRecord;

      const first = live.toThreadEntry(assistantRecord);
      assert.ok(first);
      assert.equal(first.telemetry?.durationMs, 6_500);
      assert.equal(first.telemetry?.thinkingDurationMs, 4_200);
      assert.equal(first.startedAt, now - 6_500);

      live.indexEntry('1', assistantRecord);
      live.flushIndexNow();
      timingEnabled = false;

      const afterRestart = live.toThreadEntry(assistantRecord);
      assert.equal(afterRestart?.telemetry?.thinkingDurationMs, 4_200);
      assert.equal(afterRestart?.telemetry?.durationMs, 6_500);

      const toolEntry = formatThreadEntry(
        {
          id: 11 as never,
          conversationId: 1 as never,
          kind: 'pi.tool-result',
          model: [
            {
              role: 'toolResult',
              toolCallId: 'call_1',
              toolName: 'bash',
              isError: false,
              durationMs: 1_850,
              timestamp: now - 1_000,
              content: [{ type: 'text', text: 'ok' }],
            },
          ],
        } as unknown as EntryRecord,
        {
          dispatchToolName: 'assign_task',
          attachmentsFor: () => undefined,
          markAttachmentHidden: () => {},
          decisionOf: () => undefined,
        },
      );
      assert.ok(toolEntry);
      assert.equal(toolEntry.durationMs, 1_850);
      assert.equal(toolEntry.startedAt, now - 2_850);
      assert.equal(toolEntry.ts, 0, 'D28: tool entry display ts stays 0 without data.at');
    } finally {
      telemetryDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatProcessDuration and computeProcessGroupDurationMs handle sequential, parallel, gap, and legacy items', () => {
  assert.equal(formatProcessDuration(undefined), '');
  assert.equal(formatProcessDuration(-1), '');
  assert.equal(formatProcessDuration(0), '0ms');
  assert.equal(formatProcessDuration(320), '320ms');
  assert.equal(formatProcessDuration(4_740), '4.7s');
  assert.equal(formatProcessDuration(60_000), '1m');
  assert.equal(formatProcessDuration(83_000), '1m 23s');
  assert.equal(formatProcessDuration(3_720_000), '1h 2m');

  // No durations -> undefined (do not fabricate 0s on legacy items)
  assert.equal(
    computeProcessGroupDurationMs([
      { key: 't1', kind: 'thinking', text: 'a' },
      { key: 't2', kind: 'tool', toolName: 'bash', text: 'ok' },
    ]),
    undefined,
  );

  // Without startedAt -> sums durations
  assert.equal(
    computeProcessGroupDurationMs([
      { key: 't1', kind: 'thinking', text: 'a', durationMs: 2_300 },
      { key: 't2', kind: 'tool', toolName: 'bash', text: 'ok', durationMs: 1_400 },
    ]),
    3_700,
  );

  // Parallel tools overlap -> union deduplicates overlap and skips disjoint approval/restart gaps
  assert.equal(
    computeProcessGroupDurationMs([
      { key: 'a1', kind: 'thinking', text: 'plan', durationMs: 3_000, startedAt: 10_000 },
      { key: 't1', kind: 'tool', toolName: 'read', text: 'a', durationMs: 400, startedAt: 13_100 },
      { key: 't2', kind: 'tool', toolName: 'bash', text: 'b', durationMs: 2_000, startedAt: 13_100 },
      { key: 't3', kind: 'tool', toolName: 'edit', text: 'c', durationMs: 500, startedAt: 120_000 },
    ]),
    5_500,
  );
});

test('ProcessStepGroup and MessageRenderer display duration in collapsed and expanded states', async () => {
  const entries = [
    { id: '1', conversationId: 'c1', kind: 'app.chat', role: 'user', text: '检查', ts: 1_700_000_000_000, seq: 1 },
    {
      id: '2',
      conversationId: 'c1',
      kind: 'pi.assistant',
      role: 'assistant',
      text: '',
      thinking: '先执行检查',
      ts: 0,
      seq: 2,
      startedAt: 1_700_000_001_000,
      telemetry: { durationMs: 3_200 },
    },
    {
      id: '3',
      conversationId: 'c1',
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'bash',
      text: 'exit 1',
      failed: true,
      ts: 0,
      seq: 3,
      startedAt: 1_700_000_004_300,
      durationMs: 1_500,
    },
    {
      id: '4',
      conversationId: 'c1',
      kind: 'pi.assistant',
      role: 'assistant',
      text: '已完成修复。',
      thinking: '总结发现的问题',
      ts: 0,
      seq: 4,
      startedAt: 1_700_000_006_000,
      telemetry: { durationMs: 8_000, thinkingDurationMs: 1_100 },
    },
  ];

  const layout = buildProcessGroupLayout(entries, new Set(), { showThinking: true, showTools: true });
  const rows = buildChatEntryRows({
    entries,
    shownEntries: entries,
    workCards: { anchors: new Map(), hidden: new Set() },
    reportStacks: { stacks: new Map(), folded: new Set() },
    processGroups: layout,
    showThinking: true,
  });

  const groupRow = rows[1]!;
  assert.ok(groupRow.processGroup);
  // 3200 + 1500 + 1100 (trailing thinkingDurationMs, NOT full 8000ms answer duration) = 5800ms
  assert.equal(groupRow.processGroup.durationMs, 5_800);

  const folded = buildFoldedProcessLayout(entries, { showThinking: true, showTools: true });
  assert.equal(folded.anchors.get(1)?.durationMs, 5_800);

  const collapsedHtml = await renderUi(
    h(ProcessStepGroup, {
      group: groupRow.processGroup,
      turnHeader: { activeBot: BOT, timestamp: 1_700_000_000_000 },
    }),
  );
  assert.match(collapsedHtml, /已完成思考与 1 次操作/);
  assert.match(collapsedHtml, /5\.8s/);
  assert.match(collapsedHtml, /1 项失败/);
  assert.ok(collapsedHtml.indexOf('5.8s') < collapsedHtml.indexOf('1 项失败'));

  const expandedHtml = await renderUi(
    h(ProcessStepGroup, {
      group: groupRow.processGroup,
      defaultOpen: true,
    }),
  );
  assert.match(expandedHtml, /3\.2s/);
  assert.match(expandedHtml, /1\.5s/);
  assert.match(expandedHtml, /1\.1s/);

  // Live group hides overall summary duration while still active
  const liveGroup = mergeLiveProcessGroup({
    trailingGroup: groupRow.processGroup,
    liveThinking: '还在想',
    liveTools: [{ callId: 'c2', name: 'read', status: 'running' }],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });
  const liveHtml = await renderUi(h(ProcessStepGroup, { group: liveGroup }));
  assert.equal(liveHtml.includes('5.8s'), false);

  // processGroupEqual detects duration changes
  assert.equal(
    processGroupEqual(groupRow.processGroup, { ...groupRow.processGroup, durationMs: 6_000 }),
    false,
  );

  // Standalone thinking card in MessageRenderer renders thinkingDurationMs
  const rendererHtml = await renderUi(
    h(MessageRenderer, {
      content: '直接回答。',
      thinking: '先想一下。',
      thinkingDurationMs: 2_400,
      showThinking: true,
    }),
  );
  assert.match(rendererHtml, /已完成深度思考/);
  assert.match(rendererHtml, /2\.4s/);
});


/**
 * 给「定时器与 DOM 监听的生命周期」上护栏：把 `setTimeout` / `clearTimeout` 换成可数版本，
 * 并临时装上假的 `document` / `window` 记录监听绑定次数。
 *
 * 为什么需要：清理逻辑本身不写也「看起来正常」——定时器多活一会儿没人察觉，
 * 只有把「待触发定时器个数」变成断言，才挡得住以后把 `clearActiveTimer()` 顺掉。
 */
function installClockProbes(): {
  pending(): number;
  armCalls(): number;
  rawSetTimeout(fn: () => void, ms?: number): void;
  listeners(): Record<string, number>;
  restore(): void;
} {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const live = new Set<unknown>();
  let armCalls = 0;
  const patchedSetTimeout = ((fn: () => void, ms?: number) => {
    armCalls += 1;
    const handle: unknown = realSetTimeout(() => {
      live.delete(handle);
      fn();
    }, ms);
    live.add(handle);
    return handle as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  const patchedClearTimeout = ((handle?: unknown) => {
    live.delete(handle);
    realClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as unknown as typeof clearTimeout;

  const counts: Record<string, number> = { 'document+': 0, 'document-': 0, 'window+': 0, 'window-': 0 };
  const globals = globalThis as unknown as Record<string, unknown>;
  const previousDocument = globals.document;
  const previousWindow = globals.window;
  globals.document = {
    visibilityState: 'visible',
    addEventListener: () => {
      counts['document+'] = (counts['document+'] ?? 0) + 1;
    },
    removeEventListener: () => {
      counts['document-'] = (counts['document-'] ?? 0) + 1;
    },
  };
  globals.window = {
    addEventListener: () => {
      counts['window+'] = (counts['window+'] ?? 0) + 1;
    },
    removeEventListener: () => {
      counts['window-'] = (counts['window-'] ?? 0) + 1;
    },
  };
  globals.setTimeout = patchedSetTimeout;
  globals.clearTimeout = patchedClearTimeout;

  return {
    pending: () => live.size,
    armCalls: () => armCalls,
    rawSetTimeout: (fn, ms) => {
      realSetTimeout(fn, ms);
    },
    listeners: () => ({ ...counts }),
    restore: () => {
      globals.setTimeout = realSetTimeout;
      globals.clearTimeout = realClearTimeout;
      globals.document = previousDocument;
      globals.window = previousWindow;
    },
  };
}

test('liveClock 只挂一个定时器：300 个订阅 → 1 个，全部退订 → 0 个，DOM 监听成对绑定/解绑', () => {
  const probe = installClockProbes();
  const unsubs: Array<() => void> = [];
  // 时间戳统一取「今天零点之后」：既保证落在今天（下一次跃迁 = 明天零点），
  // 也不受「测试正好跑在零点之后几分钟」影响（用 `now - 90s` 会在 00:01 跑成昨天，订阅直接不成立）。
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  try {
    for (let i = 0; i < 300; i += 1) {
      unsubs.push(subscribeTimestampTick(todayStart.getTime() + 60_000 + i, () => {}));
    }
    assert.equal(probe.pending(), 1, '300 个订阅者只应挂 1 个待触发定时器（不是一人一个）');
    assert.equal(
      probe.armCalls(),
      1,
      '300 条订阅只应排 1 次定时器：每条都重排就是 O(N²)（负对照：改回无条件重排这条会红）',
    );
    assert.deepEqual(
      probe.listeners(),
      { 'document+': 1, 'document-': 0, 'window+': 1, 'window-': 0 },
      'visibilitychange / focus 各绑一次',
    );

    for (const unsub of unsubs.splice(0)) unsub();
    assert.equal(probe.pending(), 0, '全部退订后不该残留定时器（负对照：删掉 clearActiveTimer 这条会红）');
    assert.deepEqual(
      probe.listeners(),
      { 'document+': 1, 'document-': 1, 'window+': 1, 'window-': 1 },
      '退订到底后监听要各自解绑一次',
    );
  } finally {
    // 断言挂了也要把订阅者清掉：模块状态是进程级的，漏一个就会污染后面的用例。
    for (const unsub of unsubs.splice(0)) unsub();
    probe.restore();
  }
});

test('订阅者回调抛错不影响其它订阅者，也不会让全局 tick 停摆', async () => {
  const probe = installClockProbes();
  const unsubs: Array<() => void> = [];
  try {
    // 边界 = ts + 60s，大约 100ms 之后到期
    const ts = Date.now() - 59_900;
    const ticks: string[] = [];
    unsubs.push(
      subscribeTimestampTick(ts, () => {
        ticks.push('thrower');
        throw new Error('boom');
      }),
    );
    unsubs.push(
      subscribeTimestampTick(ts, () => {
        ticks.push('steady');
      }),
    );

    await new Promise<void>((resolve) => {
      probe.rawSetTimeout(resolve, 400);
    });

    assert.ok(ticks.includes('thrower'), '抛错的订阅者自身仍要被调用');
    assert.ok(ticks.includes('steady'), '其它订阅者不能被别人的异常带走');
    assert.equal(probe.pending(), 1, '抛错之后仍要为下一次边界排上定时器');
  } finally {
    for (const unsub of unsubs.splice(0)) unsub();
    probe.restore();
  }
});
test('liveClock schedules exact transition from 刚刚 to 今天 HH:mm and cleans up cleanly', async (t) => {
  const baseTs = new Date(2026, 10, 22, 20, 33, 10).getTime();

  assert.equal(formatEntryTimestamp(baseTs, baseTs + 15_000), '刚刚');
  assert.equal(formatEntryTimestamp(baseTs, baseTs + 59_999), '刚刚');
  assert.equal(formatEntryTimestamp(baseTs, baseTs + 60_000), '今天 20:33');
  assert.equal(formatEntryTimestamp(baseTs, new Date(2026, 10, 23, 0, 1, 0).getTime()), '11月22日 20:33');

  assert.equal(nextTimestampTransitionMs(baseTs, baseTs + 15_000), baseTs + 60_000);
  const nextMidnight = new Date(2026, 10, 23, 0, 0, 0).getTime();
  assert.equal(nextTimestampTransitionMs(baseTs, baseTs + 60_000), nextMidnight);
  assert.equal(nextTimestampTransitionMs(baseTs, nextMidnight + 1_000), null);
  assert.equal(nextTimestampTransitionMs(0, baseTs), null);

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseTs + 10_000 });
  let ticks = 0;
  const unsub = subscribeTimestampTick(baseTs, () => {
    ticks += 1;
  });

  // Before 60s mark (at +59s): should not have fired yet
  t.mock.timers.tick(49_000);
  assert.equal(ticks, 0);

  // Crosses 60s mark (+50ms safety buffer): fires once
  t.mock.timers.tick(1_100);
  assert.equal(ticks, 1);
  assert.equal(formatEntryTimestamp(baseTs, Date.now()), '今天 20:33');

  unsub();

  // EntryTimestamp SSR output matches formatEntryTimestamp and fallback
  const nowReal = Date.now();
  const ssrJustNow = await renderUi(h(EntryTimestamp, { ts: nowReal - 5_000, fallback: '刚刚' }));
  assert.equal(ssrJustNow, '刚刚');
  const ssrFallback = await renderUi(h(EntryTimestamp, { ts: 0, fallback: '刚刚' }));
  assert.equal(ssrFallback, '刚刚');
});

test('nextElapsedMinuteTickMs / elapsedMinuteTickDelayMs：分钟刻度与负 elapsed 不排定时器', () => {
  const start = 1_700_000_000_000;
  const now = start + 8 * 60_000 + 12_000; // 8 分 12 秒
  assert.equal(nextElapsedMinuteTickMs(start, now), now + (60_000 - 12_000));
  assert.equal(elapsedMinuteTickDelayMs(start, now), 60_000 - 12_000 + 50);

  // 恰好落在分钟边界：下一刻度是再过 60s（delay = 60_000 + 50）。
  assert.equal(nextElapsedMinuteTickMs(start, start + 8 * 60_000), start + 9 * 60_000);
  assert.equal(elapsedMinuteTickDelayMs(start, start + 8 * 60_000), 60_000 + 50);

  assert.equal(nextElapsedMinuteTickMs(start, start - 1), null, '起点在未来');
  assert.equal(elapsedMinuteTickDelayMs(start, start - 1), null);
  assert.equal(nextElapsedMinuteTickMs(0, now), null);
  assert.equal(nextElapsedMinuteTickMs(Number.NaN, now), null);
  assert.equal(elapsedMinuteTickDelayMs(-1, now), null);
});

test('liveClock 分钟刻度与相对时间戳共享一个定时器；未来起点不排定时器', () => {
  const probe = installClockProbes();
  const unsubs: Array<() => void> = [];
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  try {
    unsubs.push(subscribeTimestampTick(todayStart.getTime() + 60_000, () => {}));
    unsubs.push(subscribeElapsedMinuteTick(Date.now() - 90_000, () => {}));
    unsubs.push(subscribeElapsedMinuteTick(Date.now() - 30_000, () => {}));
    assert.equal(probe.pending(), 1, '两类订阅仍只挂 1 个定时器');
    assert.equal(probe.armCalls() <= 2, true, '后挂的若不是更早触发点，不应每次都重排');

    const before = probe.pending();
    const futureUnsub = subscribeElapsedMinuteTick(Date.now() + 60_000, () => {});
    assert.equal(probe.pending(), before, '起点在未来不排定时器');
    futureUnsub();

    const invalidUnsub = subscribeElapsedMinuteTick(0, () => {});
    assert.equal(probe.pending(), before, '没有可靠起点不排定时器');
    invalidUnsub();

    for (const unsub of unsubs.splice(0)) unsub();
    assert.equal(probe.pending(), 0, '全部退订后不残留定时器');
  } finally {
    for (const unsub of unsubs.splice(0)) unsub();
    probe.restore();
  }
});

test('ProcessStepGroup aligns summary duration markup identically across single-tool, single-thinking, and multi-step branches', async () => {
  const singleToolHtml = await renderUi(
    h(ProcessStepGroup, {
      group: {
        id: 'g-single-tool',
        thinkingCount: 0,
        toolCount: 1,
        failedCount: 0,
        toolLabels: ['执行本地命令'],
        durationMs: 1_200,
        items: [{ key: 't1', kind: 'tool', toolName: 'bash', text: 'ok', status: 'done', durationMs: 1_200 }],
      },
    }),
  );
  const singleThinkingHtml = await renderUi(
    h(ProcessStepGroup, {
      group: {
        id: 'g-single-thinking',
        thinkingCount: 1,
        toolCount: 0,
        failedCount: 0,
        toolLabels: [],
        durationMs: 2_300,
        items: [{ key: 'th1', kind: 'thinking', text: '分析中', status: 'done', durationMs: 2_300 }],
      },
    }),
  );
  const multiStepHtml = await renderUi(
    h(ProcessStepGroup, {
      group: {
        id: 'g-multi',
        thinkingCount: 1,
        toolCount: 2,
        failedCount: 0,
        toolLabels: ['执行本地命令'],
        durationMs: 584_000,
        items: [
          { key: 'th1', kind: 'thinking', text: '先看下', status: 'done', durationMs: 1_000 },
          { key: 't1', kind: 'tool', toolName: 'bash', text: 'ok', status: 'done', durationMs: 2_000 },
          { key: 't2', kind: 'tool', toolName: 'read', text: 'ok', status: 'done', durationMs: 581_000 },
        ],
      },
    }),
  );

  const extractSpanClass = (html: string, textPattern: string, label: string): string => {
    const match = html.match(new RegExp(`<span class="([^"]+)">${textPattern}<\\/span>`));
    assert.ok(match, `expected duration span in ${label}`);
    return match[1]!;
  };

  const toolClass = extractSpanClass(singleToolHtml, '1\\.2s', 'single-tool');
  const thinkingClass = extractSpanClass(singleThinkingHtml, '· 2\\.3s', 'single-thinking');
  const multiClass = extractSpanClass(multiStepHtml, '· 9m 44s', 'multi-step');

  assert.equal(thinkingClass, toolClass, 'single-thinking duration class matches single-tool');
  assert.equal(multiClass, toolClass, 'multi-step duration class matches single-tool');
  for (const token of [
    'inline-flex',
    'items-center',
    'text-[11.5px]',
    'leading-none',
    'tabular-nums',
    'flex-shrink-0',
    'text-[color-mix(in_srgb,var(--text-muted)_80%,transparent)]',
  ]) {
    assert.ok(toolClass.split(/\s+/).includes(token), `missing ${token} in duration class: ${toolClass}`);
  }
  assert.equal(toolClass.includes('text-[10.5px]'), false, 'duration no longer uses smaller 10.5px font');

  for (const [label, html] of [
    ['single-tool', singleToolHtml],
    ['single-thinking', singleThinkingHtml],
    ['multi-step', multiStepHtml],
  ] as const) {
    assert.match(
      html,
      /<span class="inline-flex items-center gap-0\.5 text-\[11px\] leading-none text-\[var\(--text-muted\)\] flex-shrink-0 ml-0\.5"><svg[^>]*lucide-chevron-down/,
      `chevron wrapper uses leading-none in ${label}`,
    );
    assert.match(html, /py-0.5 px-2/, `preserves compact summary row padding in ${label}`);
  }
});
