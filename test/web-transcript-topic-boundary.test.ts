import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

const {
  applyTranscriptFallbackWindow,
  applyTranscriptTopicWindow,
  applyEarlierTranscriptPage,
  applyTranscriptLoad,
  nextTopicSeqAfterLocalReset,
} = await importWeb<any>('lib/transcriptSync');
const { applySnapshotEntries } = await importWeb<any>('app/appEventHelpers');
const { actions: storeActions, store: webStore } = await importWeb<any>('store/state');

const { mergeEntries } = await importWeb<any>('lib/entryOrder');

const DM = 'c1';

const entry = (over: Record<string, unknown>) => ({
  conversationId: DM,
  kind: 'app.chat',
  role: 'user',
  text: 'm',
  ts: 1_700_000_000_000,
  ...over,
});

const ids = (window: { entries: Array<{ id: string }> }) => window.entries.map((item) => item.id);

test('话题向前推进：snapshot / 刷新裁掉上一话题，但保住新话题里已渲染的更新回复', () => {
  const oldA = entry({ id: '10', seq: 10, text: '旧话题' });
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const user = entry({ id: '21', seq: 21, text: '新话题用户' });
  const reply = entry({ id: '22', seq: 22, role: 'assistant', kind: 'pi.assistant', text: '新回复' });
  const current = {
    entries: [oldA, reset, user, reply],
    truncated: false,
    live: null,
    entriesCursor: 'stale-cursor-from-old-topic',
    topicSeq: 0,
  };
  const snapshot = applyTranscriptTopicWindow(
    current,
    { entries: [reset, user], truncated: false, entriesCursor: null, topicSeq: 20 },
    3000,
  ).window;
  assert.equal(ids(snapshot).includes('10'), false, '上一话题条目必须裁掉');
  assert.deepEqual(ids(snapshot), ['20', '21', '22'], '新话题里已经渲染的回复必须留下');
  assert.equal(snapshot.topicSeq, 20);
  assert.equal(snapshot.entriesCursor, null, '换话题后不得沿用上一话题的游标');
});

test('迟到的旧话题 snapshot（水位过期 / 跨 reset 回退）不得把旧消息并回来，也不得擦掉新回复', () => {
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const user = entry({ id: '21', seq: 21, text: '新话题用户' });
  const reply = entry({ id: '22', seq: 22, role: 'assistant', kind: 'pi.assistant', text: '新回复' });
  const current = {
    entries: [reset, user, reply],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 20,
  };
  const late = applyTranscriptTopicWindow(
    current,
    {
      entries: [entry({ id: '10', seq: 10, text: '旧话题' }), entry({ id: '11', seq: 11, text: '旧话题-2' })],
      truncated: true,
      entriesCursor: 'old-topic-cursor',
      topicSeq: 0,
    },
    4000,
  ).window;
  assert.deepEqual(ids(late), ['20', '21', '22']);
  assert.equal(late.topicSeq, 20);
  assert.equal(late.entriesCursor, null);
  assert.equal(late.entries.find((item: { id: string }) => item.id === '22')?.text, '新回复');
});

test('同一话题的 snapshot（墓碑 / 水位过期回退）保留已加载的更早页与游标', () => {
  const older = entry({ id: '30', seq: 30, text: '更早' });
  const newer = entry({ id: '80', seq: 80, text: '窗口内' });
  const current = {
    entries: [older, newer],
    truncated: true,
    live: null,
    entriesCursor: 'cursor-keep',
    topicSeq: 20,
  };
  const snapshot = applyTranscriptTopicWindow(
    current,
    { entries: [newer], truncated: true, entriesCursor: 'cursor-first-page', topicSeq: 20 },
    5000,
  ).window;
  assert.deepEqual(ids(snapshot), ['30', '80']);
  assert.equal(snapshot.entriesCursor, 'cursor-keep');
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.topicSeq, 20);
});

test('applyTranscriptLoad 同样按话题边界裁剪', () => {
  const oldA = entry({ id: '10', seq: 10, text: '旧' });
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const user = entry({ id: '21', seq: 21, text: '新' });
  const window = applyTranscriptLoad(
    { entries: [oldA], truncated: true, live: null, entriesCursor: 'old', topicSeq: 0 },
    {
      conversationId: DM,
      entries: [reset, user],
      truncated: false,
      live: null,
      entriesCursor: null,
      topicSeq: 20,
    },
    null,
    1000,
  );
  assert.equal(ids(window).includes('10'), false);
  assert.deepEqual(ids(window), ['20', '21']);
  assert.equal(window.topicSeq, 20);
  assert.equal(window.entriesCursor, null);
});

test('翻页进行中遇到 reset：旧话题那一页整份丢掉，不得并进新窗口', () => {
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const user = entry({ id: '21', seq: 21, text: '新' });
  const state = {
    entries: [reset, user],
    entriesCursor: null as string | null,
    topicSeq: 20,
    truncated: false,
  };
  const latePage = applyEarlierTranscriptPage(
    state,
    {
      entries: [entry({ id: '10', seq: 10, text: '旧话题更早页' })],
      nextCursor: 'still-older',
      topicSeq: 0,
    },
    { requestedTopicSeq: 0 },
  );
  assert.deepEqual(ids(latePage), ['20', '21']);
  assert.equal(latePage.entriesCursor, null);
  assert.equal(latePage.topicSeq, 20);
});

test('同一话题的更早页可以并进窗口并更新游标', () => {
  const newer = entry({ id: '80', seq: 80, text: '窗口内' });
  const older = entry({ id: '30', seq: 30, text: '更早' });
  const next = applyEarlierTranscriptPage(
    { entries: [newer], entriesCursor: 'c1', topicSeq: 20, truncated: true },
    { entries: [older], nextCursor: 'c0', topicSeq: 20 },
    { requestedTopicSeq: 20 },
  );
  assert.deepEqual(ids(next), ['30', '80']);
  assert.equal(next.entriesCursor, 'c0');
  assert.equal(next.topicSeq, 20);
  assert.equal(next.truncated, true);
});

test('已展开的思考正文在后续只有 thinkingChars 的投影合并中保留', () => {
  const loaded = {
    id: 'a1',
    conversationId: DM,
    kind: 'pi.assistant',
    role: 'assistant',
    text: '可见回复',
    ts: 1,
    seq: 8,
    thinking: '已经展开的思考正文',
  };
  const projected = {
    ...loaded,
    thinking: undefined,
    thinkingChars: 9,
  };
  const merged = mergeEntries([loaded], [projected]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].thinking, '已经展开的思考正文');
  assert.equal(merged[0].thinkingChars, undefined);
});

test('本地点 Reset 必须清掉 entriesCursor（避免过期游标被 hasOlderLoaded 保住）', () => {
  const src = readWebSource('app/useThreadActions.ts');
  const resetAt = src.indexOf('handleResetThread');
  assert.ok(resetAt > 0, '找不到 handleResetThread');
  const block = src.slice(resetAt, resetAt + 1800);
  assert.ok(block.includes('setEntriesCursor(null)'), '点 Reset 时必须清 entriesCursor');
  assert.ok(block.includes('setTranscriptTruncated(false)'), '点 Reset 时必须清 truncated');
  assert.ok(block.includes('nextTopicSeqAfterLocalReset('), '点 Reset 不得在窗口还没有新 pi.reset 时用 null 覆盖更大 topicSeq');
});

test('增量 entries 带新 pi.reset、incoming 不带或误带本地 topicSeq 时必须裁掉上一话题', () => {
  const oldA = entry({ id: '10', seq: 10, text: '旧话题' });
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const current = {
    entries: [oldA],
    truncated: true,
    live: null,
    entriesCursor: 'old-cursor',
    topicSeq: 0,
  };

  const omitted = applyTranscriptTopicWindow(current, { entries: [reset] }, 1000).window;
  assert.equal(ids(omitted).includes('10'), false, '不传 incoming.topicSeq 时也必须裁掉上一话题');
  assert.equal(omitted.topicSeq, 20);
  assert.equal(omitted.entriesCursor, null, '换话题后必须清掉过期游标');
  assert.ok(ids(omitted).includes('20'));

  const mistaken = applyTranscriptTopicWindow(current, { entries: [reset], topicSeq: 0 }, 1000).window;
  assert.equal(ids(mistaken).includes('10'), false, '误把本地 topicSeq: 0 写入 incoming 时仍须裁掉上一话题');
  assert.equal(mistaken.topicSeq, 20);
  assert.equal(mistaken.entriesCursor, null);
});

test('nextTopicSeqAfterLocalReset：窗口里还没有新 pi.reset 时不要用 null 覆盖更大标识', () => {
  const newer = entry({ id: '21', seq: 21, text: '新话题用户' });
  assert.equal(nextTopicSeqAfterLocalReset(20, [newer]), 20);
  assert.equal(nextTopicSeqAfterLocalReset(0, []), 0);
  assert.equal(nextTopicSeqAfterLocalReset(null, [newer]), null);
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  assert.equal(nextTopicSeqAfterLocalReset(0, [reset, newer]), 20);
  assert.equal(nextTopicSeqAfterLocalReset(null, [reset]), 20);
  assert.equal(nextTopicSeqAfterLocalReset(20, [reset, newer]), 20);
});

test('在途 catch-up 必须对最新 current 再裁，不能写回基于过期窗口算出的结果', () => {
  const oldA = entry({ id: '10', seq: 10, text: '旧' });
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const user = entry({ id: '21', seq: 21, text: '新用户' });
  const reply = entry({ id: '22', seq: 22, role: 'assistant', kind: 'pi.assistant', text: '新回复' });
  const staleBase = { entries: [oldA], truncated: true, live: null, entriesCursor: 'old', topicSeq: 0 };
  const incoming = [oldA, reset, user];
  const staleAbsorbed = applyTranscriptTopicWindow(staleBase, { entries: incoming, topicSeq: 0 }, 1000).window;
  const afterSnapshot = {
    entries: [reset, user, reply],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 20,
  };
  const correct = applyTranscriptTopicWindow(afterSnapshot, { entries: incoming }, 2000).window;
  assert.equal(ids(correct).includes('10'), false, '对当前窗口再裁不得把旧话题写回');
  assert.ok(ids(correct).includes('22'), 'snapshot 已经并上的新回复必须留下');
  assert.equal(correct.topicSeq, 20);
  assert.equal(ids(staleAbsorbed).includes('22'), false, '过期计算结果里没有后来才到达的回复');
});

test('ingestTranscriptEntries / catchUpTranscript 不得把本地 topicSeq 写进 incoming', () => {
  const helpers = readWebSource('app/appEventHelpers.ts');
  const ingestAt = helpers.indexOf('export function ingestTranscriptEntries');
  assert.ok(ingestAt >= 0);
  const ingestBlock = helpers.slice(ingestAt, ingestAt + 900);
  assert.equal(
    ingestBlock.includes('topicSeq: threads.topicSeq'),
    false,
    'ingest 不得把本地 topicSeq 伪装成 incoming 的话题声明',
  );
  assert.ok(ingestBlock.includes('applyTranscriptTopicWindow(threads, { entries: incoming }'), 'ingest 只应传入 entries');

  const events = readWebSource('app/events/transcriptSync.ts');
  const catchAt = events.indexOf('const catchUpTranscript');
  assert.ok(catchAt >= 0);
  const catchBlock = events.slice(catchAt, events.indexOf('export async function refreshTranscript'));
  assert.equal(catchBlock.includes('topicSeq: threads.topicSeq'), false, 'catch-up 不得把本地 topicSeq 写入 incoming');
  assert.ok(
    catchBlock.includes('applyTranscriptTopicWindow(current, { entries: incoming }'),
    'catch-up 必须在 action 里对最新 current 再跑 applyTranscriptTopicWindow',
  );
});

test('ingest / catch-up 写回不得用 ?? 把已清空的 entriesCursor 顶回旧游标', () => {
  const oldA = entry({ id: '10', seq: 10, text: '旧话题' });
  const reset = entry({ id: '20', seq: 20, kind: 'pi.reset', role: 'divider', text: '' });
  const current = {
    entries: [oldA],
    truncated: true,
    live: null,
    entriesCursor: 'old-cursor',
    topicSeq: 0,
  };
  const absorbed = applyTranscriptTopicWindow(current, { entries: [reset] }, 1000).window;
  assert.equal(absorbed.entriesCursor, null, 'applyTranscriptTopicWindow 换话题后游标必须是 null');
  assert.equal(
    absorbed.entriesCursor ?? current.entriesCursor,
    'old-cursor',
    '对照：用 ?? 旧游标会把 null 顶回去，正是 ingest / catch-up 的旧写法',
  );
  assert.equal(absorbed.entriesCursor ?? null, null, '写回必须与 snapshot / refresh 一样用 ?? null');

  const ingestBlock = (() => {
    const src = readWebSource('app/appEventHelpers.ts');
    const at = src.indexOf('export function ingestTranscriptEntries');
    assert.ok(at >= 0, '找不到 ingestTranscriptEntries');
    return src.slice(at, at + 1200);
  })();
  assert.ok(
    ingestBlock.includes('entriesCursor: absorbed.window.entriesCursor ?? null'),
    'ingest 写回必须用 absorbed.window.entriesCursor ?? null',
  );
  assert.equal(
    ingestBlock.includes('entriesCursor: absorbed.window.entriesCursor ?? threads.entriesCursor'),
    false,
    'ingest 不得用 ?? threads.entriesCursor 把 null 顶回去',
  );

  const catchBlock = (() => {
    const src = readWebSource('app/events/transcriptSync.ts');
    const at = src.indexOf('const catchUpTranscript');
    assert.ok(at >= 0, '找不到 catchUpTranscript');
    return src.slice(at, src.indexOf('export async function refreshTranscript'));
  })();
  assert.ok(
    catchBlock.includes('entriesCursor: absorbed.window.entriesCursor ?? null'),
    'catch-up 写回必须用 absorbed.window.entriesCursor ?? null',
  );
  assert.equal(
    catchBlock.includes('entriesCursor: absorbed.window.entriesCursor ?? current.entriesCursor'),
    false,
    'catch-up 不得用 ?? current.entriesCursor 把 null 顶回去',
  );
});

test('空窗口或只有乐观条时 topicSeq 推进也算换话题并清空旧游标；topicSeq=0 覆盖起点也清游标', () => {
  const optimistic = entry({ id: 'temp-1', seq: Number.MAX_SAFE_INTEGER, text: '发送中' });
  const current = {
    entries: [optimistic],
    truncated: true,
    live: null,
    entriesCursor: 'old-cursor',
    topicSeq: 0,
  };
  const advanced = applyTranscriptTopicWindow(
    current,
    { entries: [entry({ id: '21', seq: 21, text: '新话题' })], truncated: false, entriesCursor: null, topicSeq: 20 },
    2000,
  ).window;
  assert.equal(advanced.entriesCursor, null, 'topicSeq 从 0 推进到 20 时即使只有乐观条也必须清旧游标');
  assert.equal(advanced.topicSeq, 20);

  // topicSeq=0 且本次刷新已经包含最早条目并带 entriesCursor: null → 清空旧游标
  const neverResetCurrent = {
    entries: [entry({ id: '10', seq: 10 }), entry({ id: '80', seq: 80 })],
    truncated: true,
    live: null,
    entriesCursor: 'cursor-older',
    topicSeq: 0,
  };
  const refreshedToStart = applyTranscriptTopicWindow(
    neverResetCurrent,
    {
      entries: [entry({ id: '10', seq: 10 }), entry({ id: '80', seq: 80 })],
      truncated: false,
      entriesCursor: null,
      topicSeq: 0,
    },
    3000,
  ).window;
  assert.equal(refreshedToStart.entriesCursor, null);
  assert.equal(refreshedToStart.truncated, false);
});

test('applyTranscriptLoad：delta=true 增量模式保留本地已有的 entriesCursor 与 truncated', () => {
  const cached = {
    entries: [entry({ id: '50', seq: 50 })],
    truncated: true,
    live: null,
    entriesCursor: 'cursor-cached',
    topicSeq: 10,
  };
  const next = applyTranscriptLoad(
    cached,
    {
      conversationId: DM,
      entries: [entry({ id: '55', seq: 55, text: '新回复' })],
      delta: true,
      live: null,
      topicSeq: 10,
    },
    null,
    4000,
  );
  assert.deepEqual(ids(next), ['50', '55']);
  assert.equal(next.entriesCursor, 'cursor-cached');
  assert.equal(next.truncated, true);
});

test('applyTranscriptLoad：delta=false 全量回退时清掉更早缓存与已删附件版本，只保在途更大 SSE 与乐观条', () => {
  const cached = {
    entries: [
      entry({ id: '50', seq: 50, text: '更早页带旧附件' }),
      entry({ id: '150', seq: 150, text: '旧缓存里的附件版本' }),
      entry({ id: '201', seq: 201, text: '请求在途刚到的 SSE' }),
      entry({ id: 'temp-1', seq: Number.MAX_SAFE_INTEGER, text: '刚点发送的乐观消息' }),
    ],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 10,
  };
  const fallback = applyTranscriptLoad(
    cached,
    {
      conversationId: DM,
      entries: [
        entry({ id: '101', seq: 101, text: '窗口起点' }),
        entry({ id: '150', seq: 150, text: '已删附件后的权威版本' }),
        entry({ id: '200', seq: 200, text: '窗口末尾' }),
      ],
      truncated: true,
      delta: false,
      entriesCursor: 'cursor-101',
      live: null,
      topicSeq: 10,
    },
    null,
    5000,
  );
  // seq=50 的旧页缓存与 seq=150 的旧附件版本不得保留；101..200、在途 SSE(201)、乐观(temp-1) 应存在
  assert.deepEqual(ids(fallback), ['101', '150', '200', '201', 'temp-1']);
  assert.equal(fallback.entries.find((e) => e.id === '150')?.text, '已删附件后的权威版本');
  assert.equal(fallback.entriesCursor, 'cursor-101');
  assert.equal(fallback.truncated, true);
});

test('useLoadEarlierMessages：随 [conversationId, topicSeq] 复位 exhausted、提供 more 状态并在落盘前采样滚动位置', () => {
  const src = readWebSource('features/chat/area/useLoadEarlierMessages.ts');
  assert.ok(src.includes('[conversationId, topicSeq]'), '同会话 Reset 后 topicSeq 变化必须复位 exhausted');
  assert.ok(src.includes("'more'"), '不足一屏且有 entriesCursor 时应提供可点击的 more 状态');
  const awaitAt = src.indexOf('await api<');
  const preserveAt = src.indexOf('preserveRef.current = container');
  assert.ok(awaitAt > 0 && preserveAt > awaitAt, 'preserveRef 必须在 await 返回并确认落盘前采样');
});

test('applyTranscriptFallbackWindow 与 applySnapshotEntries(delta=false)：丢弃断层旧缓存，只保在途更大 SSE 与乐观条', () => {
  const cachedEntries = [
    entry({ id: '10', seq: 10, text: '后台前旧消息-1' }),
    entry({ id: '50', seq: 50, text: '后台前旧消息-2' }),
    entry({ id: '1201', seq: 1201, text: '在途刚到 SSE' }),
    entry({ id: 'temp-1', seq: Number.MAX_SAFE_INTEGER, text: '刚发送的乐观条' }),
  ];
  const current = {
    entries: cachedEntries,
    truncated: true,
    live: null,
    entriesCursor: 'cur-stale',
    topicSeq: 0,
  };
  const fallbackIncoming = [
    entry({ id: '1101', seq: 1101, text: '最新窗口起点' }),
    entry({ id: '1200', seq: 1200, text: '最新窗口末尾' }),
  ];
  const res = applyTranscriptFallbackWindow(
    current,
    {
      entries: fallbackIncoming,
      truncated: true,
      entriesCursor: 'cur-1101',
      topicSeq: 0,
    },
    6000,
  );
  assert.equal(res.stale, false);
  // 10 和 50 必须丢弃，不得与 1101..1200 拼出 [51..1100] 中间断层
  assert.deepEqual(ids(res.window), ['1101', '1200', '1201', 'temp-1']);
  assert.equal(res.window.entriesCursor, 'cur-1101');
  assert.equal(res.window.truncated, true);
  assert.deepEqual(
    res.dropped.map((e: { id: string }) => e.id),
    ['10', '50'],
  );

  // 迟到的旧话题回退整份丢弃
  const staleRes = applyTranscriptFallbackWindow(
    { ...current, topicSeq: 200 },
    { entries: [entry({ id: '100', seq: 100, text: '旧话题' })], truncated: false, entriesCursor: null, topicSeq: 0 },
    7000,
  );
  assert.equal(staleRes.stale, true);
  assert.deepEqual(ids(staleRes.window), ['10', '50', '1201', 'temp-1']);

  // 端到端验证 applySnapshotEntries 对 delta=false 走权威替换，而不传 delta 时保持原有并集语义
  const prevThreads = webStore.get().threads;
  try {
    storeActions.threads(() => ({
      conversationId: DM,
      entries: [entry({ id: '10', seq: 10, text: '旧消息' })],
      truncated: true,
      live: null,
      entriesCursor: 'cur-old',
      topicSeq: 0,
    }));
    applySnapshotEntries(fallbackIncoming, true, null, {
      entriesCursor: 'cur-1101',
      topicSeq: 0,
      delta: false,
    });
    const afterFallback = webStore.get().threads;
    assert.deepEqual(
      afterFallback.entries.map((e: { id: string }) => e.id),
      ['1101', '1200'],
      'SSE snapshot 带 delta=false 时必须替换旧缓存，消除中间消息断层',
    );
    assert.equal(afterFallback.entriesCursor, 'cur-1101');
    assert.equal(afterFallback.truncated, true);
  } finally {
    storeActions.threads(() => prevThreads);
  }
});

test('useAppEvents：catch-up 遇到空可见页继续向后翻页、超上限回退整窗，且 snapshot 透传 delta 字段', () => {
  const eventsSrc = readWebSource('app/events/transcriptSync.ts');
  const catchAt = eventsSrc.indexOf('const catchUpTranscript');
  assert.ok(catchAt >= 0);
  const catchBlock = eventsSrc.slice(catchAt, eventsSrc.indexOf('export async function refreshTranscript'));
  assert.equal(
    catchBlock.includes('!result?.prevCursor || incoming.length === 0'),
    false,
    '隐藏记录占满整页时 incoming 为空但仍有 prevCursor，不得提前中止 catch-up',
  );
  assert.ok(
    catchBlock.includes('exhaustedMaxPages'),
    'catch-up 触达页数上限仍有下一页时必须触发整窗回退',
  );
  assert.ok(
    catchBlock.includes('applyTranscriptFallbackWindow'),
    'catch-up 超页回退必须走 applyTranscriptFallbackWindow，避免旧缓存与新窗口拼出断层',
  );

  const snapshotSrc = readWebSource('app/events/transcriptHandlers.ts');
  const snapshotAt = snapshotSrc.indexOf('export function handleSnapshot');
  assert.ok(snapshotAt >= 0, 'handleSnapshot 不在 transcriptHandlers');
  const snapshotBlock = snapshotSrc.slice(snapshotAt, snapshotAt + 1200);
  assert.ok(
    snapshotBlock.includes('Boolean(data.delta)'),
    'snapshot 处理必须把服务端的 delta 字段透传给 applySnapshotEntries',
  );
  assert.match(
    readWebSource('app/useAppEvents.ts'),
    /es\.addEventListener\('snapshot'/,
    'useAppEvents 仍要注册 snapshot 监听',
  );
});

test('refreshTranscript drops stale response when conversationId changes mid-flight', async () => {
  const { refreshTranscript } = await importWeb<any>('app/events/transcriptSync');
  const prevSession = webStore.get().session;
  const prevThreads = webStore.get().threads;
  const realFetch = globalThis.fetch;
  let resolveFetch: ((res: Response) => void) | undefined;
  globalThis.fetch = () =>
    new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
  try {
    storeActions.session((s: any) => ({ ...s, activeBotId: 'bot-a' }));
    storeActions.threads(() => ({
      ...prevThreads,
      conversationId: 'conv-1',
      entries: [entry({ id: 'orig-1', seq: 1, conversationId: 'conv-1', text: 'conv1' })],
      truncated: false,
      live: null,
      entriesCursor: null,
      topicSeq: 0,
    }));
    const seqRef = { current: 0 };
    const pending = refreshTranscript({
      loadConversation: async () => {},
      transcriptSeqRef: seqRef,
    });
    assert.ok(resolveFetch, 'refreshTranscript should start fetching /api/threads/conv-1');

    // Switch conversation under the same bot before the fetch resolves
    const conv2Entry = entry({ id: 'conv2-1', seq: 10, conversationId: 'conv-2', text: 'conv2' });
    storeActions.threads(() => ({
      ...prevThreads,
      conversationId: 'conv-2',
      entries: [conv2Entry],
      truncated: false,
      live: null,
      entriesCursor: null,
      topicSeq: 0,
    }));

    resolveFetch(
      new Response(
        JSON.stringify({
          entries: [entry({ id: 'stale-1', seq: 99, conversationId: 'conv-1', text: 'stale' })],
          truncated: false,
          live: null,
          entriesCursor: null,
          topicSeq: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await pending;

    assert.equal(webStore.get().threads.conversationId, 'conv-2');
    assert.deepEqual(
      webStore.get().threads.entries.map((e: { id: string }) => e.id),
      ['conv2-1'],
      'stale response for conv-1 must never overwrite conv-2 entries',
    );
  } finally {
    globalThis.fetch = realFetch;
    storeActions.session(() => prevSession);
    storeActions.threads(() => prevThreads);
  }
});

