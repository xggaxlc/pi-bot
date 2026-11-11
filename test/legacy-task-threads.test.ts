import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-legacy-task-threads-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { AppThreadIndex } = await import('../src/runtime/docs.js');

const bot = platform.store.createBot({ name: 'Legacy', model: { provider: 'nope', modelId: 'nope' } });
const dm = await platform.ensureDmThread(bot.id);

/** `ThreadService` is private to `Platform`; the test drives it the way `start()` does. */
const threads = (platform as unknown as { threads: import('../src/runtime/threads.js').ThreadService }).threads;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** A `kind: 'task'` thread as the pre-M1 code left them behind: index entry only, no conversation behind it. */
async function addLegacyTaskThread(conversationId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppThreadIndex);
    doc.threads[conversationId] = {
      conversationId,
      botId: bot.id,
      kind: 'task',
      taskId: 't-legacy',
      title: 'legacy task',
      depth: 1,
      createdAt: Date.now(),
      archived: false,
    };
  }, BACKGROUND_CONTEXT);
  // P-b（D178）：读路径改成 `bot.db` 的 `thread_index` 之后，「只写了文档」的旧状态要过一次启动补齐才会出现在
  // 表里。真实升级路径就是 `reconcileThreadIndex()`，所以夹具照它来——直接写表的话，这条用例就测不到补齐了。
  await threads.reconcileThreadIndex();
}

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row>): Row => ({
  id: `tlegacy-${Math.random().toString(36).slice(2, 8)}`,
  title: 'legacy',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: 'boss',
  fromConversationId: '1',
  toBotId: bot.id,
  conversationId: String(dm.id),
  runtimeTaskId: '777',
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

const indexedIds = async (): Promise<string[]> => (await threads.threads()).map((thread) => thread.conversationId);

test('only task threads no board row points at are hidden', async () => {
  // 9001: an old-style task thread a row still uses as its dm.
  // 9002: a work-order session — only `taskConversationId` points at it.
  // 9003: nothing points at it: legacy junk, exactly what this cleanup is for.
  await addLegacyTaskThread('9001');
  await addLegacyTaskThread('9002');
  await addLegacyTaskThread('9003');
  platform.db.upsertTask(boardRow({ conversationId: '9001' }));
  platform.db.upsertTask(boardRow({ conversationId: String(dm.id), taskConversationId: '9002' }));

  assert.deepEqual(await threads.hideLegacyTaskThreads(), { hidden: 1 }, 'only the unreferenced one is archived');

  const ids = await indexedIds();
  assert.ok(ids.includes('9001'), 'a referenced task thread stays in the index (the row still runs there)');
  assert.ok(ids.includes('9002'), 'a work-order session stays too: `taskConversationId` counts as a reference');
  assert.equal(ids.includes('9003'), false, 'an unreferenced legacy thread is gone');

  // What the index entry buys us: `botIdOf` still resolves after a restart-shaped read, so `liveFrom()` keeps a
  // context window and the task-detail view can find its conversation.
  await threads.threads();
  assert.equal(threads.botIdOf('9001'), bot.id);
  assert.equal(threads.botIdOf('9002'), bot.id);
});

test('the sidebar still lists one window per bot: dms only', async () => {
  const listed = await platform.listThreads(bot.id);
  assert.deepEqual(
    listed.map((thread) => thread.conversationId),
    [String(dm.id)],
    'task threads stay in the index but never become a window',
  );
  const all = await platform.listThreads();
  assert.equal(
    all.every((thread) => thread.kind === 'dm'),
    true,
  );
});

test('a second run is a no-op, and rows that lose their reference do not resurrect anything', async () => {
  assert.deepEqual(await threads.hideLegacyTaskThreads(), { hidden: 0 }, 'idempotent');

  // Deleting the only row that referenced 9001 makes it legacy junk on the next start.
  for (const task of platform.db.listTasks({ limit: 1000 })) {
    if (task.conversationId === '9001') platform.db.upsertTask({ ...task, conversationId: null });
  }
  assert.deepEqual(await threads.hideLegacyTaskThreads(), { hidden: 1 });
  assert.equal((await indexedIds()).includes('9001'), false);
});
