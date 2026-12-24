/**
 * #643：「哪些入口写记忆 → 每个入口发几条 `memory` 事件」的清单型守卫。
 *
 * 病根：`notifyWrite(...)` 原来是**手写**在各个写路径里的 5 处调用。将来加第 6 个写路径很容易漏 —— 漏了不会
 * 编译失败、不会报错，只是那个入口写完记忆后工作台「记忆与能力」卡片不刷新（静默退化）。
 *
 * 修法：`MemoryStore.withWriteNotice` 是**唯一**的发布点，每个写入口把正文交给它；它问的是
 * `writeMemoryFile` / `removeMemoryFile`（仅有的两个改记忆文件的地方）留下的账。于是：
 *
 * - 第 1 组：逐个写入口，钉住事件的**条数**与**事件体**（`scope` / `botId`）—— 这是清单；
 * - 第 2 组：失败的写一条都不发（没落盘就没有可重取的新内容）；
 * - 第 3 组：**一次写入只发一次** —— 嵌套写（`provider.onMemoryWrite` 里再写）不翻倍；
 * - 第 4 组：源码级守卫 —— 写文件只剩两个入口、发事件只剩一个调用点。加了第 6 个写路径却绕过它们，这里红。
 *
 * 负对照（手工跑过，还原任一条都必须红）：
 * ① 把 `withWriteNotice` 里 `if (state.landed) this.notifyWrite(...)` 改成无条件发 → 第 2 组红；
 * ② 去掉 `writeStack` / `writeDirty` 的去重（每次 `withWriteNotice` 自己发一条）→ 第 3 组的嵌套用例红；
 * ③ 在任一写入口里另加一句 `this.notifyWrite(...)` → 第 1 组那个入口的条数变成 2，红；
 * ④ 把某个写入口的 `this.writeMemoryFile(...)` 换回 `writeTextAtomic(...)` → 第 1 组那条变 0，红
 *    （第 4 组的调用点数也会红）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-write-notices-'));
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

/** 收集总线上的 `memory` 事件。SSE 路由转发的就是总线上的每一条，所以总线就是被测的接线。 */
function collectMemoryEvents(): { events: MemoryNotice[]; stop: () => void } {
  const events: MemoryNotice[] = [];
  const stop = platform.events.subscribe((event) => {
    if (event.type === 'memory') events.push(event.data as MemoryNotice);
  });
  return { events, stop };
}

const bot = platform.store.createBot({ name: 'WriteNoticeBot' });
const actor = { botId: bot.id, conversationId: null, source: 'tool' as const };
const uiActor = { ...actor, source: 'ui' as const };

/**
 * 每个写入口一行：怎么触发、期望几条、期望的事件体。
 *
 * 期望条数一律是 **1**（成功写一次 = 一个 scope 动了 = 一条事件）；这是重构前后都必须成立的同一件事。
 */
const WRITE_ENTRIES: {
  name: string;
  /** 准备（造出可撤销的变更等）。它自己的写入不该算进这一行的期望条数。 */
  prepare?: () => void;
  run: () => void;
  expected: MemoryNotice[];
}[] = [
  {
    name: 'apply / add（bot scope）',
    run: () => {
      assert.equal(platform.memory.apply('bot', { action: 'add', content: '清单守卫：第一条' }, bot, actor).ok, true);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'apply / replace（bot scope）',
    run: () => {
      const result = platform.memory.apply(
        'bot',
        { action: 'replace', oldText: '清单守卫：第一条', content: '清单守卫：第一条（改）' },
        bot,
        actor,
      );
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'apply / remove（bot scope）',
    run: () => {
      const result = platform.memory.apply('bot', { action: 'remove', oldText: '清单守卫：第一条（改）' }, bot, actor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'apply / add（user scope：不带 botId）',
    run: () => {
      const result = platform.memory.apply('user', { action: 'add', content: '清单守卫：共享偏好' }, bot, actor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'user' }],
  },
  {
    name: 'replaceAll / UI 整篇保存',
    run: () => {
      const result = platform.memory.replaceAll('bot', '清单守卫：整篇保存的一条', bot, uiActor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'writeTopic / 主题文件新建（同时改 MEMORY.md 的索引，仍只算一条）',
    run: () => {
      const result = platform.memory.writeTopic('bot', 'guard-notes', '# 守卫笔记\n正文', bot, actor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'writeTopic / 主题文件覆写',
    run: () => {
      const result = platform.memory.writeTopic('bot', 'guard-notes', '# 守卫笔记\n正文改过', bot, actor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'deleteTopic / 主题文件删除（同样改 MEMORY.md 的索引，仍只算一条）',
    run: () => {
      const result = platform.memory.deleteTopic('bot', 'guard-notes', bot, actor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'undo / L1 条目的撤销',
    prepare: () => {
      // 先造一条**最新的**写入再撤它：撤销只允许撤最后一次写入（撤更早的记录会把之后写的条目一起抹掉，
      // 见 `undo-guard.ts` 的 `staleUndoRefusal`）。prepare 自己的写入不计入这一行的期望条数。
      const added = platform.memory.apply('bot', { action: 'add', content: '清单守卫：待撤销的 L1 条目' }, bot, actor);
      assert.equal(added.ok, true, added.message);
    },
    run: () => {
      const event = platform.memory.history('bot', bot, 5).find((row) => row.op === 'add');
      assert.ok(event, 'L1 写入有审计行');
      const result = platform.memory.undo(event.id, uiActor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'undo / 主题文件写入的撤销',
    prepare: () => {
      assert.equal(platform.memory.writeTopic('bot', 'guard-undo', '# 守卫撤销\n正文', bot, actor).ok, true);
    },
    run: () => {
      const event = platform.memory.history('bot', bot, 50).find((row) => row.op === 'topic:guard-undo.md');
      assert.ok(event, '主题文件写入有审计行');
      const result = platform.memory.undo(event.id, uiActor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
  {
    name: 'undo / 主题文件删除的撤销（文件重新出现）',
    prepare: () => {
      assert.equal(platform.memory.writeTopic('bot', 'guard-restore', '# 守卫恢复\n正文', bot, actor).ok, true);
      assert.equal(platform.memory.deleteTopic('bot', 'guard-restore', bot, actor).ok, true);
    },
    run: () => {
      const event = platform.memory.history('bot', bot, 50).find((row) => row.op === 'topic-delete:guard-restore.md');
      assert.ok(event, '主题文件删除有审计行');
      const result = platform.memory.undo(event.id, uiActor);
      assert.equal(result.ok, true, result.message);
    },
    expected: [{ scope: 'bot', botId: bot.id }],
  },
];

const { events: entryEvents, stop: stopEntries } = collectMemoryEvents();
after(() => stopEntries());

for (const entry of WRITE_ENTRIES) {
  test(`写入口发通知：${entry.name}`, () => {
    entry.prepare?.();
    entryEvents.length = 0;
    entry.run();
    assert.deepEqual(entryEvents, entry.expected, '一次成功写入 = 恰好一条事件，事件体逐字不变');
  });
}

// ---------------------------------------------------------------- 失败的写
test('失败的写一条都不发：重复 add、超上限、密钥、空内容、主题文件超限、删不存在的主题', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    platform.memory.apply('bot', { action: 'add', content: '清单守卫：重复的那条' }, bot, actor);
    events.length = 0;

    const duplicate = platform.memory.apply('bot', { action: 'add', content: '清单守卫：重复的那条' }, bot, actor);
    assert.equal(duplicate.ok, true, '重复 add 是「已存在」，不是错误');
    assert.deepEqual(events, [], '没落盘就没有新内容可重取');

    const limit = platform.memory.read('bot', bot).limit;
    assert.equal(platform.memory.apply('bot', { action: 'add', content: 'x'.repeat(limit + 10) }, bot, actor).ok, false);
    assert.deepEqual(events, [], '超上限被拒绝');

    // 命中的是 `store.ts` 的 `assigned secret` 规则（`password: …`），与「用户真发了个密钥」同一个分支。
    assert.equal(
      platform.memory.apply('bot', { action: 'add', content: 'password: not-a-real-one' }, bot, actor).ok,
      false,
    );
    assert.deepEqual(events, [], '密钥被拒绝');

    assert.equal(platform.memory.apply('bot', { action: 'add', content: '   ' }, bot, actor).ok, false);
    assert.deepEqual(events, [], '空内容被拒绝');

    assert.equal(platform.memory.apply('bot', { action: 'replace', oldText: '不存在的片段', content: '新' }, bot, actor).ok, false);
    assert.deepEqual(events, [], 'oldText 找不到');

    assert.equal(platform.memory.writeTopic('bot', 'huge-guard', 'y'.repeat(9000), bot, actor).ok, false);
    assert.deepEqual(events, [], '主题文件超单篇上限');

    assert.equal(platform.memory.deleteTopic('bot', 'never-existed', bot, actor).ok, false);
    assert.deepEqual(events, [], '删不存在的主题文件');

    // 只读的 view 不是写：重构前后都不发。
    assert.equal(platform.memory.apply('bot', { action: 'view' }, bot, actor).ok, true);
    assert.deepEqual(events, [], 'view 不发事件');
  } finally {
    stop();
  }
});

test('撤销不存在的 / 不可撤销的变更，一条都不发', () => {
  const { events, stop } = collectMemoryEvents();
  try {
    assert.equal(platform.memory.undo(999999, uiActor).ok, false);
    assert.deepEqual(events, [], '没有这条变更');

    platform.searchMemory({ conversationId: 'guard-none', query: '清单守卫', scope: 'memory', via: 'tool' }).catch(() => {});
    const search = platform.memory.history('bot', bot, 50).find((row) => row.op === 'search');
    if (search) {
      events.length = 0;
      assert.equal(platform.memory.undo(search.id, uiActor).ok, false);
      assert.deepEqual(events, [], 'search 是审计行（before/after 为空），撤销会清空文件，必须拒绝且不发事件');
    }
  } finally {
    stop();
  }
});

// ------------------------------------------------------------ 一次只发一次
test('一次写入只发一次：provider 在 onMemoryWrite 里再写同一份记忆，不会变成两条', async () => {
  const db = new MemoryDb(path.join(data, 'nested-memory.db'));
  const notices: MemoryNotice[] = [];
  const bareBot = { ...bot, id: 'guard-nested-provider' };
  let reentered = false;
  const store = new MemoryStore(db, {
    id: 'guard-nested',
    onMemoryWrite: () => {
      if (reentered) return Promise.resolve();
      reentered = true;
      // 同一份记忆、同一个 scope：这一笔算在外层那次写入里，不该再发一条。
      const inner = store.apply('bot', { action: 'add', content: '嵌套写入的一条' }, bareBot, actor);
      assert.equal(inner.ok, true);
      return Promise.resolve();
    },
  });
  store.setWriteListener((notice) => notices.push(notice as MemoryNotice));
  try {
    const result = store.apply('bot', { action: 'add', content: '外层写入的一条' }, bareBot, actor);
    assert.equal(result.ok, true, result.message);
    assert.equal(reentered, true, 'provider 回调确实发生了（否则这条用例证明不了去重）');
    assert.deepEqual(notices, [{ scope: 'bot', botId: bareBot.id }], '外层一次 = 一条，嵌套的那次不翻倍');
  } finally {
    if (db.db.isOpen) db.close();
  }
});

test('一次写入只发一次：不同 scope 的嵌套各发一条（语义与手写的 5 处一致）', () => {
  const db = new MemoryDb(path.join(data, 'nested-scope-memory.db'));
  const notices: MemoryNotice[] = [];
  const bareBot = { ...bot, id: 'guard-nested-scope' };
  const store = new MemoryStore(db);
  store.setWriteListener((notice) => notices.push(notice as MemoryNotice));
  try {
    // 写一个主题文件（bot scope）会顺手改 MEMORY.md 的索引 —— 同一个 scope，一条。
    assert.equal(store.writeTopic('bot', 'nested-scope', '# 标题\n正文', bareBot, actor).ok, true);
    assert.deepEqual(notices, [{ scope: 'bot', botId: bareBot.id }]);
    notices.length = 0;

    // 先写共享记忆再写 bot 记忆：两个 scope，各一条（重构前也是两条）。
    assert.equal(store.apply('user', { action: 'add', content: '嵌套：共享一条' }, bareBot, actor).ok, true);
    assert.equal(store.apply('bot', { action: 'add', content: '嵌套：私有一条' }, bareBot, actor).ok, true);
    assert.deepEqual(notices, [
      { scope: 'user' },
      { scope: 'bot', botId: bareBot.id },
    ]);
  } finally {
    if (db.db.isOpen) db.close();
  }
});

test('一次写入只发一次：监听器自己在回调里写记忆时，那次写入照发自己的一条（重构前也是如此）', () => {
  const db = new MemoryDb(path.join(data, 'reentrant-memory.db'));
  const notices: MemoryNotice[] = [];
  const bareBot = { ...bot, id: 'guard-reentrant' };
  let reentered = false;
  const store = new MemoryStore(db);
  store.setWriteListener((notice) => {
    notices.push(notice as MemoryNotice);
    if (reentered) return;
    reentered = true;
    // 将来若有人把 writeListener 接成镜像 / 联动写入：这次写入属于一个新的最外层，必须自己发一条。
    // 少发 = 界面不刷新（静默退化），而重构前它是照发的（通知是每个写路径的最后一句）。
    assert.equal(store.apply('bot', { action: 'add', content: '监听器里写的那条' }, bareBot, actor).ok, true);
  });
  try {
    assert.equal(store.apply('bot', { action: 'add', content: '外层写的那条' }, bareBot, actor).ok, true);
    assert.equal(reentered, true, '监听器确实重入写了一次（否则这条用例证明不了什么）');
    assert.deepEqual(
      notices,
      [
        { scope: 'bot', botId: bareBot.id },
        { scope: 'bot', botId: bareBot.id },
      ],
      '外层一条 + 重入那条自己一条',
    );
    assert.deepEqual(store.read('bot', bareBot).entries, ['外层写的那条', '监听器里写的那条']);
  } finally {
    if (db.db.isOpen) db.close();
  }
});

// -------------------------------------------------------------- 源码级守卫
/**
 * 一个两格缩进的方法声明的函数体正文，从开口那一行之后到下一个两格缩进的方法声明之前。
 *
 * 写法上不追求解析 TypeScript：`store.ts` 的方法都是类体直接子项（两格缩进），这条规则够用，也不必为一个
 * 断言引入解析器。
 */
function bodyOf(source: string, member: string): string {
  const start = source.indexOf(`\n  ${member}(`);
  assert.ok(start >= 0, `没找到 ${member} 的声明（改名了就把守卫一起改）`);
  const lines = source.slice(start + 1).split('\n');
  const openIndex = lines.findIndex((line) => line.trimEnd().endsWith('{'));
  assert.ok(openIndex >= 0, `${member} 的签名形状变了`);
  const rest = lines.slice(openIndex + 1);
  const stopIndex = rest.findIndex((line) => /^ {2}[A-Za-z_$]/.test(line));
  return (stopIndex >= 0 ? rest.slice(0, stopIndex) : rest).join('\n').trim();
}

/**
 * 静态那一半：改了逐行实现也逃不掉的清单。
 *
 * 这三个数字是这次重构的**形状**：
 * - 改记忆文件只剩两个入口（`writeMemoryFile` / `removeMemoryFile`），`writeTextAtomic` 只出现在前者里；
 * - 发 `memory` 事件只剩一个调用点（`withWriteNotice` 里那句）。
 *
 * 将来有人绕过它们（在第 6 个写路径里直接 `writeTextAtomic`、或又手写一句 `notifyWrite`），这里就红。
 */
test('源码级守卫：改记忆文件只有两个入口，发事件只有一个调用点', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/memory/store.ts'), 'utf8');
  // 注释里提到这些名字不算调用：先整块挖掉注释，只数真代码。
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  const notifyCalls = code.match(/this\.notifyWrite\(/g) ?? [];
  assert.equal(notifyCalls.length, 1, 'notifyWrite 只该在 withWriteNotice 里被调一次');

  const atomicWrites = code.match(/writeTextAtomic\(/g) ?? [];
  assert.equal(
    atomicWrites.length,
    1,
    'writeTextAtomic 只该在 writeMemoryFile 里被调一次（写记忆文件必须走它，否则不会记账）',
  );

  const removals = code.match(/fs\.rmSync\(/g) ?? [];
  assert.equal(removals.length, 1, '删记忆文件只有 removeMemoryFile 一处，否则那次删除不会记账');

  // 每个写入口都必须把正文交给 withWriteNotice —— 它才是唯一的通知发布点。
  //
  // 四个入口的签名一进来就知道自己写哪个 scope，所以第一句就是 `return this.withWriteNotice(...)`。
  // `undo` 是唯一的例外：要先读那条审计行才知道 (scope, owner)（`event.scope` / `event.owner`），
  // 所以它校验的是「查完立刻交给 withWriteNotice，中间不碰文件」。
  for (const entry of ['apply', 'replaceAll', 'writeTopic', 'deleteTopic']) {
    assert.match(
      bodyOf(code, entry),
      /^return this\.withWriteNotice\(/,
      `${entry} 的第一句必须是 withWriteNotice(...)：漏一个就是「写完不通知」的静默退化`,
    );
  }
  assert.match(
    bodyOf(code, 'undo'),
    /return this\.withWriteNotice\(event\.scope, event\.owner,/,
    'undo 拿到审计行的 scope/owner 之后必须立刻交给 withWriteNotice',
  );
});
