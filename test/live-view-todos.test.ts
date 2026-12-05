import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-todos-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createLiveView } = await import('../src/runtime/live-view.js');
const { Platform } = await import('../src/runtime/platform.js');
const { AppTodos } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

let platform: InstanceType<typeof Platform>;

before(async () => {
  platform = new Platform();
  await platform.start();
});

after(async () => {
  await platform.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const view = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
} as unknown as Parameters<typeof createLiveView>[0]);

const conversationView = (docs: Record<string, unknown>): Parameters<typeof view.liveFrom>[0] =>
  ({ conversation: { id: 1 }, entries: [], docs }) as unknown as Parameters<typeof view.liveFrom>[0];

test('liveFrom exposes app.todos as liveState.todos with normalized statuses', () => {
  const state = view.liveFrom(
    conversationView({
      'app.todos': {
        items: [
          { id: 't1', text: ' 第一步调研 ', status: 'completed' },
          { id: 't2', text: '第二步开发', status: 'in_progress' },
          { id: '', text: '第三步测试', status: 'pending' },
          { id: 't4', text: '第四步交付', status: 'unknown_status' },
        ],
      },
    }),
  );

  assert.ok(Array.isArray(state.todos), 'state.todos must be an array');
  assert.equal(state.todos.length, 4);
  assert.deepEqual(state.todos, [
    { id: 't1', text: '第一步调研', status: 'completed' },
    { id: 't2', text: '第二步开发', status: 'in_progress' },
    { id: 't3', text: '第三步测试', status: 'pending' },
    { id: 't4', text: '第四步交付', status: 'pending' },
  ]);
});

test('liveFrom prioritizes explicitTodosDoc over conversationView docs', () => {
  const explicit = {
    items: [{ id: 'explicit-1', text: '从独立文档读取', status: 'in_progress' as const }],
  };
  const state = view.liveFrom(conversationView({}), explicit);
  assert.deepEqual(state.todos, [{ id: 'explicit-1', text: '从独立文档读取', status: 'in_progress' }]);
});

test('liveFrom omits todos when app.todos doc is empty or absent', () => {
  const absentState = view.liveFrom(conversationView({}));
  assert.equal(absentState.todos, undefined, 'absent doc should leave todos undefined');

  const emptyDocState = view.liveFrom(conversationView({ 'app.todos': { items: [] } }));
  assert.equal(emptyDocState.todos, undefined, 'empty items should leave todos undefined');

  const malformedDocState = view.liveFrom(conversationView({ 'app.todos': { items: null } }));
  assert.equal(malformedDocState.todos, undefined, 'malformed items should leave todos undefined');
});

test('liveFrom shares normalizeTodoItems rules: single in_progress, no synthetic ID collision, and max items cap', () => {
  const dirtyItems = [
    { id: '', text: '   ', status: 'pending' },
    { id: '', text: '缺 id 在前面', status: 'in_progress' },
    { id: 't1', text: '显式 t1 在后面', status: 'in_progress' },
    ...Array.from({ length: 35 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      text: `条目 ${idx + 1}`,
      status: 'pending',
    })),
  ];
  const state = view.liveFrom(conversationView({ 'app.todos': { items: dirtyItems } }));
  assert.ok(state.todos, 'todos must be present');
  assert.equal(state.todos.length, 30, 'liveFrom 同样受 TODO_MAX_ITEMS=30 上限约束');
  assert.equal(state.todos[0]!.id, 't2', '缺 id 条目分配不与后续 t1 冲突的 id');
  assert.equal(state.todos[0]!.status, 'in_progress');
  assert.deepEqual(state.todos[1], { id: 't1', text: '显式 t1 在后面', status: 'pending' });
});

test('Platform liveState and subscribe project app.todos in real-time across commits', async () => {
  const bot = platform.store.createBot({ name: 'TodoIntegrationBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const dm = String(conversation.id);
  const cid = conversationIdOf(dm);
  const ctx = BACKGROUND_CONTEXT;

  // 1. Initial commit
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppTodos, cid);
    doc.items = [{ id: 't1', text: '初始待办', status: 'pending' }];
  }, ctx);

  const initialLive = await platform.liveState(dm);
  assert.deepEqual(initialLive.todos, [{ id: 't1', text: '初始待办', status: 'pending' }]);

  // 2. Subscribe and real-time streaming
  const receivedTodos: unknown[] = [];
  const unsub = platform.subscribe(dm, {
    onLive(l) {
      if (l.todos) receivedTodos.push(l.todos);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 100));

  // 3. Mutate doc via commit (simulating todo_write updates)
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppTodos, cid);
    doc.items = [
      { id: 't1', text: '初始待办', status: 'completed' },
      { id: 't2', text: '第二项进行中', status: 'in_progress' },
    ];
  }, ctx);

  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.ok(receivedTodos.length >= 1, 'must have received live update after commit');
  const latest = receivedTodos[receivedTodos.length - 1];
  assert.deepEqual(latest, [
    { id: 't1', text: '初始待办', status: 'completed' },
    { id: 't2', text: '第二项进行中', status: 'in_progress' },
  ]);

  // 4. resetThread clears app.todos and broadcasts todos: undefined via commit observer
  let clearedObserved = false;
  const unsubReset = platform.subscribe(dm, {
    onLive(l) {
      if (l.todos === undefined) clearedObserved = true;
    },
  });
  await platform.resetThread(dm);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const afterReset = await platform.liveState(dm);
  assert.equal(afterReset.todos, undefined, 'resetThread 后 liveState.todos 必须清空');
  assert.equal(clearedObserved, true, 'resetThread 后订阅端必须收到 todos=undefined');

  unsubReset();
  unsub();
});
