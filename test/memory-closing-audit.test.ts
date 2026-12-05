import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
// 模型目录来自仓库夹具：不该读跑测试那台机器的 `~/.pi/agent/models.json`（CI 的干净 HOME 没有它）。
import './helpers/hermetic-models.js';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-closing-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { AppMemory } = await import('../src/runtime/docs.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'MemBot' });

const searchEvents = (): { op: string; owner: string; before: string; after: string; source: string }[] =>
  platform.memoryDb.db
    .prepare('SELECT op, owner, before, after, source FROM memory_events WHERE op = ? ORDER BY id')
    .all('search') as { op: string; owner: string; before: string; after: string; source: string }[];

test('the prompt does not duplicate the memory guide that the plugin section already provides', async () => {
  // This is the exact object `threads.applyThread` writes into the agent doc; the system prompt is built from
  // it, so asserting here asserts what the model reads (a task runs in the target bot's DM — the `kind: 'task'`
  // branch is legacy only).
  const change = platform.threadService.agentChangeFor(platform.store.getBot(bot.id)!, {
    kind: 'dm',
    title: 'MemBot',
    depth: 0,
  });
  const instructions = String(change.instructions);

  // 记忆沉淀指引只由 memory 插件的 <memory-guide> section 提供；instructions 里不再抄一份（会白白吃 context）。
  // （T-b 删掉了 threads.ts 里那条死代码 `CLOSING_MEMORY_INSTRUCTION`：它从没被拼进 instructions。）
  // The generic `<memory-guide>` section is not part of `instructions` — it is a plugin section. Both reach the
  // model only if the memory plugin is installed for this thread, so pin that too.
  assert.ok(!instructions.includes('<memory-guide>'), 'the guide is a section, not part of instructions');
  assert.ok(
    (change.extensions ?? []).some((extension: { name?: string }) => extension.name === 'memory'),
    'the memory plugin (and therefore its guide section) is installed for this thread',
  );

  // T-b：section 的正文**不自带**标签 —— 包装是 `section()` 干的。以前 GUIDE 里又写了一份 `<memory-guide>`，
  // 模型看到的是嵌套两层的同一段标签。这里断言正文一层都不带，包出来就只有一层。
  const { createMemoryPlugin } = await import('../src/plugins/memory.js');
  const memoryExtension = createMemoryPlugin((platform as unknown as { services: never }).services);
  const guide = (memoryExtension as unknown as { sections: { key: string; render: Function }[] }).sections.find(
    (section) => section.key === 'memory-guide',
  )!;
  const body = String(await guide.render({} as never, BACKGROUND_CONTEXT));
  assert.equal((body.match(/<\/?memory-guide>/g) ?? []).length, 0, '正文不带 <memory-guide> 标签');
  assert.match(body, /^记忆有两个作用域/, '正文第一行就是内容，不是标签');
});

test('a search records exactly one audit row with the counts and without the query', async () => {
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  const before = searchEvents().length;

  await platform.searchMemory({
    conversationId,
    query: '派发前到底查没查记忆 QUERYMARKER',
    scope: 'all',
    limit: 5,
    via: 'tool',
  });

  const events = searchEvents();
  assert.equal(events.length, before + 1, 'one row per search, not one per hit');

  const event = events.at(-1)!;
  assert.equal(event.owner, bot.id, 'attributed to the bot that searched');
  // The query is user text: it must never be stored. `before`/`after` are the only columns that could hold it.
  assert.equal(event.before, '', 'before stays empty');
  assert.equal(event.after, '', 'after stays empty');
  assert.ok(!JSON.stringify(event).includes('QUERYMARKER'), 'the query text is nowhere in the row');
  // Counts ride in `source`, because the table has no numeric column for them and the schema must not change.
  assert.match(event.source, /^memory_search via=tool hits=\d+ docs=\d+ chunks=\d+ scope=all$/);
});

test('a search row cannot be undone into an empty memory file', async () => {
  await platform.searchMemory({
    conversationId: String((await platform.ensureDmThread(bot.id)).id),
    query: '撤销守卫',
    via: 'tool',
  });
  const searchId = Number(
    (platform.memoryDb.db.prepare("SELECT MAX(id) AS id FROM memory_events WHERE op = 'search'").get() as { id: number }).id,
  );

  const result = platform.memory.undo(searchId, { botId: 'user', source: 'test' });
  assert.equal(result.ok, false, 'a read is not a change');
  assert.match(result.message, /search/);
});

test('the audit row says whether the tool or the UI asked', async () => {
  const conversationId = String((await platform.ensureDmThread(bot.id)).id);
  const before = searchEvents().length;

  // Go through the **plugin tool**, not `platform.searchMemory` directly: deleting `via: 'tool'` inside
  // `plugins/memory.ts` must redden this test at runtime, not just fail `tsc`.
  const { createMemoryPlugin } = await import('../src/plugins/memory.js');
  const memoryExtension = createMemoryPlugin((platform as unknown as { services: never }).services);
  const searchTool = (memoryExtension as unknown as { tools: { name: string; execute: Function }[] }).tools.find(
    (tool) => tool.name === 'memory_search',
  )!;
  await searchTool.execute({ query: 'tool 路径' }, { conversationId }, BACKGROUND_CONTEXT);
  // The UI path: the route is what the search box calls, and it must be distinguishable from the bot's own use.
  const response = await app.request(
    `/api/memory-search?conversationId=${encodeURIComponent(conversationId)}&query=${encodeURIComponent('http 路径')}`,
  );
  assert.equal(response.status, 200);

  const rows = searchEvents().slice(before);
  assert.equal(rows.length, 2, 'both calls are recorded');
  assert.match(rows[0].source, /via=tool/);
  assert.match(rows[1].source, /via=http/);
});

test('an empty search says so when the retention window may be the reason', async () => {
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  // Fill past the retention window, then prune exactly like `applyRetention` does at startup (D43).
  for (let entryId = 1; entryId <= 2500; entryId += 1) {
    platform.memoryDb.indexChunk({
      conversationId,
      entryId: String(entryId),
      botId: bot.id,
      kind: 'user',
      ts: Date.now(),
      text: entryId <= 500 ? `PRUNEDMARKER ${entryId}` : `KEEPMARKER ${entryId}`,
    });
  }
  assert.ok(platform.memoryDb.conversationsAtChunkLimit(bot.id) > 0, 'the conversation sits at the cap');
  platform.memoryDb.pruneChunks();

  const pruned = await platform.searchMemory({ conversationId, query: 'PRUNEDMARKER', scope: 'conversations', via: 'tool' });
  assert.match(pruned, /没有找到/, 'the old text is gone from the index');
  assert.match(pruned, /检索窗口上限/, 'and the bot is told why it might be missing');

  const kept = await platform.searchMemory({ conversationId, query: 'KEEPMARKER', scope: 'conversations', via: 'tool' });
  assert.match(kept, /历史会话/, 'kept rows are still searchable');
  assert.doesNotMatch(kept, /检索窗口上限/, 'a search that found something says nothing about the window');
});

test('a whole-file save (edit) can be undone again', () => {
  const original = platform.memory.read('bot', platform.store.getBot(bot.id)!).text;
  const saved = platform.memory.replaceAll('bot', '一条新记忆\n§\n另一条', platform.store.getBot(bot.id)!, {
    botId: bot.id,
    source: 'test',
  });
  assert.equal(saved.ok, true);

  // The newest event for this scope is the whole-file save; `edit` must stay undoable (regression from 247f0ef).
  const eventId = Number(
    (
      platform.memoryDb.db
        .prepare("SELECT MAX(id) AS id FROM memory_events WHERE op = 'edit' AND owner = ?")
        .get(bot.id) as { id: number }
    ).id,
  );
  const undone = platform.memory.undo(eventId, { botId: bot.id, source: 'test' });
  assert.equal(undone.ok, true, undone.message);
  assert.equal(platform.memory.read('bot', platform.store.getBot(bot.id)!).text, original, 'the file is back');
});

test('an ordinary user message does not re-freeze the memory snapshot (D47)', async () => {
  const conversation = await platform.ensureDmThread(bot.id);
  const snapshotOf = async (): Promise<string> => {
    const doc = (await platform.harnessInstance.snapshot(AppMemory, conversation.id, BACKGROUND_CONTEXT)) as
      | { bot?: string }
      | undefined;
    return doc?.bot ?? '';
  };

  const before = await snapshotOf();
  const written = platform.memory.apply('bot', { action: 'add', content: '发送后不该被重冻的一条记忆' }, platform.store.getBot(bot.id)!, {
    botId: bot.id,
    source: 'test',
  });
  assert.equal(written.ok, true);

  // The very thing that used to re-freeze: an ordinary user message. The model still sees a memory it just wrote
  // through the tool result, so the frozen text must stay byte-identical (a changed prompt kills the cache).
  await platform.sendUserMessage({ botId: bot.id, text: '一条普通用户消息' });
  assert.equal(await snapshotOf(), before, 'the snapshot is untouched by a user message');

  // The re-freeze points still work — `reset` is one of them (and the D37 dispatch paths have their own test).
  await platform.resetThread(String(conversation.id));
  assert.match(await snapshotOf(), /发送后不该被重冻的一条记忆/, 'a reset still re-freezes');
});

test('editing the user profile re-freezes the snapshot, because nothing else would (D47 follow-up)', async () => {
  const conversation = await platform.ensureDmThread(bot.id);
  const userSnapshot = async (): Promise<string> => {
    const doc = (await platform.harnessInstance.snapshot(AppMemory, conversation.id, BACKGROUND_CONTEXT)) as
      | { user?: string }
      | undefined;
    return doc?.user ?? '';
  };

  const before = await userSnapshot();
  // 唯一的写入口是 `PUT /api/memory/user`（#655 删掉了绕过 `MemoryStore` 的 `/api/user-profile`），
  // 所以这里走真路由：重冻必须发生在 UI 保存之后，不是发生在某个服务方法里。
  const saved = await app.request('/api/memory/user', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: String(conversation.id), text: '新的用户档案 PROFILEMARKER' }),
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const after = await userSnapshot();

  assert.notEqual(after, before, 'the frozen <user-profile> text changed');
  assert.match(after, /PROFILEMARKER/, 'the edit reached the thread that renders it');
});
