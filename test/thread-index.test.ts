/**
 * P-b（D178）：线程索引改成 `bot.db` 的 `thread_index` 表之后的三个必须站得住的判据（规格 §5 末段的验证清单）。
 *
 * ① 侧栏读的是 SQL，而且不跨 Bot：A 的 `listThreads` 里不能出现 B 的 dm，响应字段集合与改之前逐字一致。
 * ② 重复 DM 清理仍然**一次扫得到全部 Bot**：它以前是「快照整份索引再在 JS 里分组」，现在是一条
 *    `WHERE kind = 'dm'`，多 Bot 的重复 dm 必须在同一次调用里被处理掉。
 * ③ 没人调 `subscribe` 的时候，新 entry 仍然进 `chunks`：`reindexThreads()` 的订阅名单现在来自 SQL 表，
 *    表里缺一行就是记忆检索少一个会话。这条最容易写假——所以配了正控（两种写法数到两条不同 entry）。
 *
 * 数据目录是本进程私有的临时目录；`PI_BOT_NO_SERVE` 让真实 `server.ts` 起平台但不监听端口。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-thread-index-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');
const { AppThreadIndex } = await import('../src/runtime/docs.js');
const { threadIndexRows } = await import('../src/db/thread-index.js');

/** No provider call ever happens in this file; a bot still needs a model ref to be created. */
const MODEL = { provider: 'nope', modelId: 'nope' };

type TestPlatform = InstanceType<typeof Platform>;

async function openPlatform(): Promise<TestPlatform> {
  const platform = createPlatform();
  await platform.start();
  return platform;
}

let platform = await openPlatform();

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** `ThreadService` is private to `Platform`; the test drives it the way `start()` does. */
const threadsOf = (target: TestPlatform) =>
  (target as unknown as { threads: import('../src/runtime/threads.js').ThreadService }).threads;

/** Poll until `read` yields something: the boot subscriptions seed through storage asynchronously. */
async function waitFor<T>(read: () => T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Append one user message through the real harness path, and return its entry id as text. */
async function appendMessage(target: TestPlatform, conversationId: string, text: string): Promise<string> {
  return target.harnessInstance.commit(async (tx) => {
    // `appendEntry` 的运行时重载按「第一个参数是不是 string」分流（string = `Entry` token 那种三参形式），
    // 所以会话 id 必须是**数字**，传字符串会被当成 token、把草稿当成会话 id。平台自己的 `conversationIdOf()`
    // 就是这个含义。
    const record = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'pi.user',
      model: [{ role: 'user', content: text }],
      data: { text },
    } as never);
    return String(record.id);
  }, BACKGROUND_CONTEXT);
}

test('① the sidebar list is read from SQL and never crosses bots', async () => {
  const a = platform.store.createBot({ name: 'Alpha', model: MODEL });
  const b = platform.store.createBot({ name: 'Beta', model: MODEL });
  const dmA = await platform.ensureDmThread(a.id);
  const dmB = await platform.ensureDmThread(b.id);

  const listedA = await platform.listThreads(a.id);
  assert.deepEqual(
    listedA.map((thread) => thread.conversationId),
    [String(dmA.id)],
    "A 的侧栏只有 A 自己的 dm",
  );
  assert.equal(
    listedA.some((thread) => thread.conversationId === String(dmB.id)),
    false,
    'B 的 dm 不能出现在 A 的列表里',
  );

  // `GET /api/threads` 的 JSON 形状：前端在吃这几个字段（W-f），多一个少一个都是破坏性改动。
  assert.deepEqual(Object.keys(listedA[0] ?? {}).sort(), [
    'archived',
    'botId',
    'conversationId',
    'createdAt',
    'depth',
    'kind',
    'taskId',
    'title',
  ]);
  assert.equal(listedA[0]?.kind, 'dm');
  assert.equal(listedA[0]?.botId, a.id);

  // SQL 是唯一的读源：两条 dm 都在表里，而且 `listThreads()` 不带 botId 时也只返回 dm（task 线程不进侧栏）。
  const all = await platform.listThreads();
  assert.equal(
    all.every((thread) => thread.kind === 'dm'),
    true,
    '不带 botId 时也只返回 DM',
  );
  assert.deepEqual(
    threadIndexRows(platform.db.db, { kind: 'dm' })
      .map((row) => row.conversationId)
      .sort(),
    [String(dmA.id), String(dmB.id)].sort(),
  );
});

test('② duplicate dm cleanup still reaches every bot in one pass', async () => {
  const threads = threadsOf(platform);
  const [liveA] = await platform.listThreads(platform.store.listBots().find((bot) => bot.name === 'Alpha')!.id);
  const [liveB] = await platform.listThreads(platform.store.listBots().find((bot) => bot.name === 'Beta')!.id);
  assert.ok(liveA && liveB, 'precondition: both bots have a live dm from the previous case');

  // 一个 Bot 两条活 dm 是 pre-mutex 竞态的产物（B3）。夹具照旧只写文档，再过一次启动补齐（真实升级路径）。
  // 重复的那条必须是**真会话**：清理会去写它的 `app.thread` 文档，凭空编一个 id 会让事务直接报「会话不存在」。
  const inject = async (botId: string): Promise<string> => {
    const conversation = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    const conversationId = String(conversation.id);
    await platform.harnessInstance.commit(async (tx) => {
      const doc = await tx.doc(AppThreadIndex);
      doc.threads[conversationId] = {
        conversationId,
        botId,
        kind: 'dm',
        taskId: '',
        title: 'duplicate dm',
        depth: 0,
        // 比真实那条**新**：清理要留下最早的那条，也就是留下来的还是真的在用的那条。
        createdAt: Date.now() + 1000,
        archived: false,
      };
    }, BACKGROUND_CONTEXT);
    return conversationId;
  };
  const dupA = await inject(liveA.botId);
  const dupB = await inject(liveB.botId);
  await threads.reconcileThreadIndex();

  assert.deepEqual(
    threadIndexRows(platform.db.db, { kind: 'dm', archived: false }).length,
    4,
    'precondition: four live dm rows across two bots',
  );

  assert.deepEqual(await threads.archiveDuplicateDmThreads(), { archived: 2 }, '两个 Bot 的重复 dm 一次扫完');

  const stillLive = threadIndexRows(platform.db.db, { kind: 'dm', archived: false })
    .map((row) => row.conversationId)
    .sort();
  assert.deepEqual(
    stillLive,
    [liveA.conversationId, liveB.conversationId].sort(),
    '每个 Bot 留下的都是原来那条（最早的一条），注入的两条被归档',
  );
  assert.deepEqual(
    threadIndexRows(platform.db.db, { kind: 'dm', archived: true })
      .map((row) => row.conversationId)
      .sort(),
    [dupA, dupB].sort(),
    '归档标记写回了 SQL 表（不是只写文档）',
  );
  assert.deepEqual(await threads.archiveDuplicateDmThreads(), { archived: 0 }, 'idempotent');
});

test('③ an entry written without any subscribe still reaches chunks (with a control)', async () => {
  const bot = platform.store.createBot({ name: 'Gamma', model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  // 这一条写在「重启之前」：本进程的 dm 没人订阅过（`reindexThreads()` 早就跑完了），所以它进 `chunks` 只能
  // 靠下面那次启动从 SQL 表里读到这一行、把它订阅上。
  const beforeRestart = await appendMessage(platform, conversationId, '重启前的第一条消息');

  await platform.stop();
  platform = await openPlatform();
  assert.equal(
    threadsOf(platform).botIdOf(conversationId),
    bot.id,
    'control: 启动读 SQL 之后 botId 解析得出（这条解析不到，chunks 就会写成没有归属的行）',
  );

  // 正控 1：启动时 `subscribe()` 的 200 条种子把它写进了 chunks —— 两条 assertion 数的是同一条查询，
  // 查询永远返回空的话这条就红。
  await waitFor(
    () => (platform.memoryDb.indexedEntries(conversationId).has(beforeRestart) ? true : undefined),
    'the pre-restart entry to be seeded into chunks',
  );

  // 正控 2：另一次写入（watch 回调那条路）也必须进去，并且**数得到两条**——证明上面不是碰巧撞上了一个总和。
  const afterRestart = await appendMessage(platform, conversationId, '重启后的第二条消息');
  await waitFor(
    () => (platform.memoryDb.indexedEntries(conversationId).has(afterRestart) ? true : undefined),
    'the post-restart entry to be indexed',
  );
  const indexed = platform.memoryDb.indexedEntries(conversationId);
  assert.deepEqual([...indexed].sort(), [beforeRestart, afterRestart].sort(), 'exactly the two entries we wrote');

  // 负控：同一个查询对不存在的会话是空的（不是「什么都返回」）。
  assert.equal(platform.memoryDb.indexedEntries('999999').size, 0);
});
