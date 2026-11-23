import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-unread-sync-'));
process.env.PI_BOT_DATA = dataDir;

import { importWeb } from './helpers/web.js';

const { BotDb } = await import('../src/db.js');
const { foldUnread, applyReadMark, pendingReadSyncs, totalUnread } = await importWeb('lib/unread');
const { parseReadEvent, attachUnreadFeed } = await importWeb('lib/unreadFeed');
const {
  store,
  actions,
  resetStore,
  applyUnreadRows,
  applyReadWatermark,
  markActiveBotRead,
  setActiveBotAutoReadAllowed,
  pruneUnreadBots,
  getServerReadMarks,
  recordServerReadMark,
} = await importWeb('store/state');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. BotDb watermarks
test('BotDb read watermarks advance monotonically and persist across reopen', () => {
  const dbPath = path.join(dataDir, 'watermarks.db');
  const db1 = new BotDb(dbPath);
  try {
    assert.equal(db1.getReadWatermark('bot-a'), undefined);
    assert.deepEqual(db1.listReadWatermarks(), {});

    const first = db1.advanceReadWatermark('bot-a', 12, 1000);
    assert.deepEqual(first, { readSeq: 12, updatedAt: 1000, changed: true });
    assert.equal(db1.getReadWatermark('bot-a'), 12);

    // Lower or equal seq must be a no-op with changed=false and preserve original updatedAt.
    const stale = db1.advanceReadWatermark('bot-a', 8, 2000);
    assert.deepEqual(stale, { readSeq: 12, updatedAt: 1000, changed: false });
    const equal = db1.advanceReadWatermark('bot-a', 12, 2500);
    assert.deepEqual(equal, { readSeq: 12, updatedAt: 1000, changed: false });

    // Higher seq advances monotonically.
    const second = db1.advanceReadWatermark('bot-a', 19, 3000);
    assert.deepEqual(second, { readSeq: 19, updatedAt: 3000, changed: true });

    db1.advanceReadWatermark('bot-b', 4, 3500);
    assert.deepEqual(db1.listReadWatermarks(), { 'bot-a': 19, 'bot-b': 4 });
  } finally {
    db1.close();
  }

  const db2 = new BotDb(dbPath);
  try {
    assert.equal(db2.getReadWatermark('bot-a'), 19);
    assert.deepEqual(db2.listReadWatermarks(), { 'bot-a': 19, 'bot-b': 4 });
  } finally {
    db2.close();
  }
});

// ------------------------------------------------------------------ 2. foldUnread / applyReadMark / pendingReadSyncs
test('foldUnread hydrates from server readSeq on a fresh browser without local marks', () => {
  const next = foldUnread({
    rows: {},
    marks: {},
    byBotId: {},
    incoming: [
      { botId: 'a', conversationId: '1', latestSeq: 10, recentSeqs: [4, 7, 10], readSeq: 5 },
      { botId: 'b', conversationId: '2', latestSeq: 6, recentSeqs: [3, 6], readSeq: 6 },
    ],
    replaceAll: true,
    activeBotId: null,
  });

  assert.deepEqual(next.marks, { a: 5, b: 6 });
  assert.deepEqual(next.byBotId, { a: 2, b: 0 });
});

test('foldUnread seeds latestSeq only when neither server nor local has a watermark', () => {
  const next = foldUnread({
    rows: {},
    marks: {},
    byBotId: {},
    incoming: [{ botId: 'legacy', conversationId: '1', latestSeq: 14, recentSeqs: [10, 12, 14] }],
    replaceAll: true,
    activeBotId: null,
  });

  assert.deepEqual(next.marks, { legacy: 14 });
  assert.deepEqual(next.byBotId, { legacy: 0 });
});

test('foldUnread preserves valid higher local marks for upgrade migration, but discards corrupt marks > latestSeq', () => {
  const next = foldUnread({
    rows: {},
    marks: {
      migrating: 8, // valid local mark ahead of server readSeq=5 and <= latestSeq=10
      corrupt: 99, // bogus local mark > latestSeq=10
    },
    byBotId: {},
    incoming: [
      { botId: 'migrating', conversationId: '1', latestSeq: 10, recentSeqs: [5, 8, 10], readSeq: 5 },
      { botId: 'corrupt', conversationId: '2', latestSeq: 10, recentSeqs: [5, 8, 10], readSeq: 6 },
    ],
    replaceAll: true,
    activeBotId: null,
  });

  assert.deepEqual(next.marks, { migrating: 8, corrupt: 6 });
  assert.deepEqual(next.byBotId, { migrating: 1, corrupt: 2 });
});

test('applyReadMark clears badges monotonically and ignores invalid or lower seqs', () => {
  const initial = foldUnread({
    rows: {},
    marks: {},
    byBotId: {},
    incoming: [{ botId: 'a', conversationId: '1', latestSeq: 10, recentSeqs: [4, 7, 10], readSeq: 4 }],
    replaceAll: true,
    activeBotId: null,
  });
  assert.equal(initial.byBotId.a, 2);

  // Stale / equal / invalid inputs return the exact same object reference.
  assert.equal(applyReadMark(initial, 'a', 4, null), initial);
  assert.equal(applyReadMark(initial, 'a', 2, null), initial);
  assert.equal(applyReadMark(initial, 'a', -1, null), initial);
  assert.equal(applyReadMark(initial, 'a', Number.NaN, null), initial);
  assert.equal(applyReadMark(initial, '', 10, null), initial);

  const cleared = applyReadMark(initial, 'a', 10, null);
  assert.equal(cleared.marks.a, 10);
  assert.equal(cleared.byBotId.a, 0);
});

test('pendingReadSyncs selects only bots whose local mark is ahead of confirmed server mark', () => {
  const rows = {
    a: { botId: 'a', conversationId: '1', latestSeq: 10, recentSeqs: [10], readSeq: 5 },
    b: { botId: 'b', conversationId: '2', latestSeq: 8, recentSeqs: [8], readSeq: 8 },
    c: { botId: 'c', conversationId: '3', latestSeq: 4, recentSeqs: [4] },
  };
  const pending = pendingReadSyncs(
    { a: 10, b: 8, c: 4, deleted: 9 },
    { a: 5, b: 8 },
    rows,
  );
  assert.deepEqual(pending, [
    { botId: 'a', seq: 10 },
    { botId: 'c', seq: 4 },
  ]);
});

test("marks 里有服务端不存在的 key 时，pendingReadSyncs 不产出任何目标", () => {
  const rows = {};
  const pending = pendingReadSyncs(
    { "小主机": 12, "助理": 5, "ghost-bot": 99 },
    {},
    rows,
  );
  assert.deepEqual(pending, []);
});

test("pendingReadSyncs 限制只对 validBotIds 中的合法 Bot 产生补推目标", () => {
  const rows = {
    "小主机": { botId: "小主机", conversationId: "legacy-1", latestSeq: 12, recentSeqs: [12] },
    "bot-8rfn": { botId: "bot-8rfn", conversationId: "dm-1", latestSeq: 20, recentSeqs: [20], readSeq: 10 },
  };
  // 即使 rows 历史残留了"小主机"，但当前合法 Bot 列表只有 bot-8rfn
  const pending = pendingReadSyncs(
    { "小主机": 12, "bot-8rfn": 20 },
    { "bot-8rfn": 10 },
    rows,
    ["bot-8rfn"],
  );
  assert.deepEqual(pending, [{ botId: "bot-8rfn", seq: 20 }]);
});

test("foldUnread 在 replaceAll 时清理已不在服务端 incoming 中的旧水线 key", () => {
  const next = foldUnread({
    rows: {},
    marks: { "小主机": 12, "助理": 5, "bot-8rfn": 10 },
    byBotId: {},
    incoming: [
      { botId: "bot-8rfn", conversationId: "dm-1", latestSeq: 15, recentSeqs: [15], readSeq: 10 },
    ],
    replaceAll: true,
    activeBotId: null,
  });
  assert.deepEqual(next.marks, { "bot-8rfn": 10 });
});

// ------------------------------------------------------------------ 3. SSE read feed & store
test('parseReadEvent validates payloads and attachUnreadFeed dispatches read events', () => {
  assert.deepEqual(parseReadEvent({ botId: 'a', readSeq: 7.9, updatedAt: 123 }), { botId: 'a', readSeq: 7 });
  assert.equal(parseReadEvent(null), null);
  assert.equal(parseReadEvent([]), null);
  assert.equal(parseReadEvent({ botId: '', readSeq: 5 }), null);
  assert.equal(parseReadEvent({ botId: 'a', readSeq: -1 }), null);
  assert.equal(parseReadEvent({ botId: 'a', readSeq: Number.NaN }), null);

  const listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  const source = {
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };

  const receivedReads: Array<{ botId: string; readSeq: number }> = [];
  const errors: string[] = [];
  attachUnreadFeed(source, {
    pull: () => {},
    apply: () => {},
    onRead: (botId: string, readSeq: number) => receivedReads.push({ botId, readSeq }),
    onError: (context: string) => errors.push(context),
  });

  for (const fn of listeners.get('read') ?? []) {
    fn({ data: JSON.stringify({ botId: 'a', readSeq: 12, updatedAt: 100 }) });
    fn({ data: { botId: 'b', readSeq: 5 } });
    fn({ data: 'not-json{' });
    fn({ data: JSON.stringify({ botId: '', readSeq: 1 }) });
  }

  assert.deepEqual(receivedReads, [
    { botId: 'a', readSeq: 12 },
    { botId: 'b', readSeq: 5 },
  ]);
  assert.equal(errors.length, 2);
});

test('store applyUnreadRows and applyReadWatermark synchronize badges and serverReadMarks across devices', () => {
  resetStore();
  actions.session((slice) => ({ ...slice, activeBotId: 'a' }));

  applyUnreadRows(
    [
      { botId: 'a', conversationId: '1', latestSeq: 10, recentSeqs: [10], readSeq: 10 },
      { botId: 'b', conversationId: '2', latestSeq: 15, recentSeqs: [11, 13, 15], readSeq: 10 },
    ],
    { replaceAll: true },
  );

  assert.deepEqual(getServerReadMarks(), { a: 10, b: 10 });
  assert.equal(store.get().unread.byBotId.b, 3);

  // Another device reads bot b up to seq 15 via SSE read.
  applyReadWatermark('b', 15);
  assert.deepEqual(getServerReadMarks(), { a: 10, b: 15 });
  assert.equal(store.get().unread.marks.b, 15);
  assert.equal(store.get().unread.byBotId.b, 0);

  // Stale lower readSeq does not roll back serverReadMarks or local marks.
  recordServerReadMark('b', 12);
  applyReadWatermark('b', 12);
  assert.equal(getServerReadMarks().b, 15);
  assert.equal(store.get().unread.marks.b, 15);

  // Pruning a deleted bot removes both store mark and serverReadMarks entry.
  pruneUnreadBots(['a']);
  assert.deepEqual(getServerReadMarks(), { a: 10 });
  assert.equal('b' in store.get().unread.marks, false);
});

test('fail-closed 默认关闭自动已读，防止密码登录/后台/挂机/未看底误吞未读，且 markActiveBotRead(seq) 不越过未渲染消息', () => {
  resetStore();
  actions.session((slice) => ({ ...slice, activeBotId: 'a' }));

  // resetStore 默认 fail-closed（无需手动 setActiveBotAutoReadAllowed(false)），冷启动/登录刷新绝不误吞未读
  applyUnreadRows(
    [
      { botId: 'a', conversationId: '1', latestSeq: 14, recentSeqs: [14, 12, 10], readSeq: 10 },
      { botId: 'b', conversationId: '2', latestSeq: 8, recentSeqs: [8, 6], readSeq: 6 },
    ],
    { replaceAll: true },
  );

  // 活跃 Bot 'a' 水线保持在 10（绝不自动推进到 14），未读数为 2
  assert.equal(store.get().unread.marks.a, 10);
  assert.equal(store.get().unread.byBotId.a, 2);
  assert.equal(store.get().unread.byBotId.b, 1);

  // 标题栏「其他智能体还有 N 条未读」排除当前活跃 Bot 'a'，只数 'b'
  assert.equal(totalUnread(store.get().unread.byBotId), 3);
  assert.equal(totalUnread(store.get().unread.byBotId, 'a'), 1);

  // 后台期间 'a' 又来一条新回复 16：仍不推进水线（防止误吞手机红点）
  applyUnreadRows([{ botId: 'a', conversationId: '1', latestSeq: 16, recentSeqs: [16, 14, 12, 10] }], {
    replaceAll: false,
  });
  assert.equal(store.get().unread.marks.a, 10);
  assert.equal(store.get().unread.byBotId.a, 3);

  // 本地只渲染到 seq=12 时显式确认：只推进到 12，绝不越过尚未拉取的 14/16
  assert.equal(markActiveBotRead(12), 12);
  assert.equal(store.get().unread.marks.a, 12);
  assert.equal(store.get().unread.byBotId.a, 2);

  // 另一台设备看完 'a' 推来 SSE read=16：即使本端 autoRead 关闭，也立即同步清零红点
  applyReadWatermark('a', 16);
  assert.equal(store.get().unread.marks.a, 16);
  assert.equal(store.get().unread.byBotId.a, 0);

  // 本端收到新回复 18，但正文尚未加载（entries 为空或停留在旧话题 seq=16）：
  // 无论 markActiveBotRead() 还是开启 autoRead + applyUnreadRows，都绝不把已读推过本地已加载正文
  applyUnreadRows([{ botId: 'a', conversationId: '1', latestSeq: 18, recentSeqs: [18, 16] }], {
    replaceAll: false,
  });
  assert.equal(store.get().unread.marks.a, 16);
  assert.equal(store.get().unread.byBotId.a, 1);

  assert.equal(markActiveBotRead(), 16);
  assert.equal(store.get().unread.marks.a, 16);
  assert.equal(store.get().unread.byBotId.a, 1);
  assert.deepEqual(pendingReadSyncs(store.get().unread.rows, store.get().unread.marks, getServerReadMarks()), []);

  setActiveBotAutoReadAllowed(true);
  applyUnreadRows([{ botId: 'a', conversationId: '1', latestSeq: 18, recentSeqs: [18, 16] }], {
    replaceAll: false,
  });
  assert.equal(store.get().unread.marks.a, 16);
  assert.equal(store.get().unread.byBotId.a, 1);

  // /reset 后新话题只加载了 pi.reset 分隔条（seq=19，计入未读的列表为空，但已加载最大 seq=19 >= latestSeq=18）：
  // 此时 markActiveBotRead() 可安全确认到 18，而不会越界写成 19
  actions.threads((slice) => ({
    ...slice,
    entries: [
      { id: 'r-19', conversationId: '1', seq: 19, kind: 'pi.reset', role: 'system', text: '', ts: 19_000 },
    ],
  }));
  assert.equal(markActiveBotRead(), 18);
  assert.equal(store.get().unread.marks.a, 18);
  assert.equal(store.get().unread.byBotId.a, 0);

  // 新回复 20 的 unread 快照先到，而 entries 仍停在 seq=19：即使 autoRead 开启也不提前吞掉 20，水线维持在 18
  applyUnreadRows([{ botId: 'a', conversationId: '1', latestSeq: 20, recentSeqs: [20, 18] }], {
    replaceAll: false,
  });
  assert.equal(store.get().unread.marks.a, 18);
  assert.equal(store.get().unread.byBotId.a, 1);

  // 正文补齐到 seq=20 后，再收到 unread 快照或显式确认才推进到 20
  actions.threads((slice) => ({
    ...slice,
    entries: [
      ...slice.entries,
      { id: 'm-20', conversationId: '1', seq: 20, kind: 'pi.message', role: 'assistant', text: '新回复', ts: 20_000 },
    ],
  }));
  applyUnreadRows([{ botId: 'a', conversationId: '1', latestSeq: 20, recentSeqs: [20, 18] }], {
    replaceAll: false,
  });
  assert.equal(store.get().unread.marks.a, 20);
  assert.equal(store.get().unread.byBotId.a, 0);
});


