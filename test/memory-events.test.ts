/**
 * 记忆写入 → SSE `memory` 事件（工作台「记忆与能力」卡片据此自动刷新用量）。
 *
 * 病根：`CapabilitiesSection` 只在挂载 / 换会话时取一次 `/api/memory/bot`，模型用 `memory` 工具或整理记忆
 * （`memory.distill` → `memory.apply`）改了记忆之后，卡片上的百分比不动 —— 用户得关掉侧栏再打开。
 *
 * 修法：`MemoryStore` 是所有记忆落盘路径的唯一出入口（`persist` / `writeTopic` / `deleteTopic` / `undo`），
 * 所以事件也只有一个发布点，由 `Platform` 注入成 `events.publish({ type: 'memory', data })`
 * （`src/runtime/platform.ts`）。这里钉住四件事：
 *
 * 1. 每一种落盘成功都**恰好发一次**（L1 的 add / replace / remove / 整篇保存、主题文件增删、撤销）；
 * 2. 失败的写（超上限、主题文件超限、重复 add）**不发** —— 没落盘就没有可重取的新内容；
 * 3. `user` scope 的事件体**不带 `botId`**（共享记忆，`server.ts` 的 `'botId' in event.data` 过滤因此不会
 *    把它拦在别人的连接外），`bot` scope 带 —— 这一条是前端「谁来刷新」的全部依据；
 * 4. 未注入回调的裸 `new MemoryStore(db)` 照常工作（`test/startup-perf-fixes.test.ts` 就是这么建的）。
 *
 * 负对照：去掉 `src/runtime/platform.ts` 里的 `setWriteListener` 一行，本文件里除最后一条外的用例全红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `global-events.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-events-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { MemoryDb } = await import('../src/memory/db.js');
const { MemoryStore } = await import('../src/memory/store.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 一次 `memory` 事件的事件体（`ServerEvent.data`）。 */
type MemoryNotice = { scope?: string; botId?: string; [key: string]: unknown };

/** 收集总线上的 `memory` 事件。SSE 路由转发的是总线上的每一条（server.ts），所以总线就是被测的接线。 */
function collectMemoryEvents(): { events: MemoryNotice[]; stop: () => void } {
  const events: MemoryNotice[] = [];
  const stop = platform.events.subscribe((event) => {
    if (event.type === 'memory') events.push(event.data as MemoryNotice);
  });
  return { events, stop };
}

const bot = platform.store.createBot({ name: 'MemoryEventsBot' });
const other = platform.store.createBot({ name: 'MemoryEventsOther' });
const actor = { botId: bot.id, conversationId: null, source: 'tool' as const };

test('L1 add / replace / remove 各发一次 bot scope 事件，且带 botId', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    const added = platform.memory.apply('bot', { action: 'add', content: '第一条记忆' }, bot, actor);
    assert.equal(added.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'add 恰好一条，bot scope 带 botId');

    events.length = 0;
    const replaced = platform.memory.apply(
      'bot',
      { action: 'replace', oldText: '第一条记忆', content: '第一条记忆（改过）' },
      bot,
      actor,
    );
    assert.equal(replaced.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'replace 恰好一条');

    events.length = 0;
    const removed = platform.memory.apply('bot', { action: 'remove', oldText: '第一条记忆（改过）' }, bot, actor);
    assert.equal(removed.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'remove 恰好一条');
  } finally {
    stop();
  }
});

test('UI 整篇保存（replaceAll）也发一条', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    const saved = platform.memory.replaceAll('bot', '整篇保存的一条', bot, { ...actor, source: 'ui' });
    assert.equal(saved.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }]);
  } finally {
    stop();
  }
});

test('主题文件写入 / 删除各发一条', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    const written = platform.memory.writeTopic('bot', 'notes', '# 笔记\n正文', bot, actor);
    assert.equal(written.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'writeTopic 一条');

    events.length = 0;
    const deleted = platform.memory.deleteTopic('bot', 'notes', bot, actor);
    assert.equal(deleted.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'deleteTopic 一条');
  } finally {
    stop();
  }
});

test('撤销发一条（L1 与主题文件两条路径都覆盖）', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    platform.memory.writeTopic('bot', 'undo-me', '# 撤销\n内容', bot, actor);
    const topicEvent = platform.memory.history('bot', bot, 5).find((row) => row.op === 'topic:undo-me.md');
    assert.ok(topicEvent, '主题文件写入有审计行');
    events.length = 0;
    const topicUndo = platform.memory.undo(topicEvent.id, { ...actor, source: 'ui' });
    assert.equal(topicUndo.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], '主题文件的撤销也发一条');

    platform.memory.apply('bot', { action: 'add', content: '待撤销的条目' }, bot, actor);
    const entryEvent = platform.memory.history('bot', bot, 5).find((row) => row.op === 'add');
    assert.ok(entryEvent, 'L1 写入有审计行');
    events.length = 0;
    const entryUndo = platform.memory.undo(entryEvent.id, { ...actor, source: 'ui' });
    assert.equal(entryUndo.ok, true);
    assert.deepEqual(events, [{ scope: 'bot', botId: bot.id }], 'L1 的撤销也发一条');
  } finally {
    stop();
  }
});

test('失败的写不发事件：重复 add、超上限、主题文件超限、删除不存在的主题', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    platform.memory.apply('bot', { action: 'add', content: '重复写的那条' }, bot, actor);
    events.length = 0;

    const duplicate = platform.memory.apply('bot', { action: 'add', content: '重复写的那条' }, bot, actor);
    assert.equal(duplicate.ok, true, '重复 add 是「已存在」，不是错误');
    assert.deepEqual(events, [], '没落盘就没有新内容可重取');

    const limit = platform.memory.read('bot', bot).limit;
    const tooLong = platform.memory.apply('bot', { action: 'add', content: 'x'.repeat(limit + 10) }, bot, actor);
    assert.equal(tooLong.ok, false, '超过上限必须被拒绝');
    assert.deepEqual(events, [], '被拒绝的写不发事件');

    const topicTooLong = platform.memory.writeTopic('bot', 'huge', 'y'.repeat(9000), bot, actor);
    assert.equal(topicTooLong.ok, false, '主题文件超单篇上限必须被拒绝');
    assert.deepEqual(events, [], '主题文件被拒绝也不发');

    const missingTopic = platform.memory.deleteTopic('bot', 'never-existed', bot, actor);
    assert.equal(missingTopic.ok, false);
    assert.deepEqual(events, [], '删不存在的主题文件不发');
  } finally {
    stop();
  }
});

test('user scope 的事件不带 botId（共享记忆要刷新所有连接）', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    const added = platform.memory.apply('user', { action: 'add', content: '全局偏好：中文回复' }, bot, actor);
    assert.equal(added.ok, true);
    assert.equal(events.length, 1, '一次写入一条事件');
    const notice = events[0]!;
    assert.equal(notice.scope, 'user');
    assert.equal('botId' in notice, false, 'user scope 不得带 botId —— 否则别的 Bot 的连接会把事件过滤掉');

    // 另一个 Bot 写共享记忆：同样不带 botId（谁写的与谁该刷新无关）
    events.length = 0;
    platform.memory.apply('user', { action: 'add', content: '全局偏好：不要叫老板' }, other, actor);
    assert.deepEqual(events, [{ scope: 'user' }]);
  } finally {
    stop();
  }
});

test('bot scope 的事件带的是写那个 Bot 的 id（SSE 按它过滤）', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    platform.memory.apply('bot', { action: 'add', content: '另一个 Bot 的记忆' }, other, actor);
    assert.deepEqual(events, [{ scope: 'bot', botId: other.id }]);
  } finally {
    stop();
  }
});

test('没有注入回调的裸 MemoryStore 照常写入（不报错、不抛）', () => {
  const db = new MemoryDb(path.join(data, 'bare-memory.db'));
  const bare = new MemoryStore(db);
  // 独立 id：不碰本进程里真 Bot 的记忆文件（`botMemoryDir` 只用到 id）
  const bareBot = { ...bot, id: 'bare-memory-events' };
  try {
    const result = bare.apply('bot', { action: 'add', content: '裸实例写一条' }, bareBot, actor);
    assert.equal(result.ok, true, '未注入回调不影响写入');
    // 显式置空回调也不能炸
    bare.setWriteListener(null);
    assert.equal(bare.apply('bot', { action: 'add', content: '置空回调后再写一条' }, bareBot, actor).ok, true);
    assert.equal(bare.writeTopic('bot', 'bare-notes', '# 裸实例\n正文', bareBot, actor).ok, true);
  } finally {
    if (db.db.isOpen) db.close();
  }
});
