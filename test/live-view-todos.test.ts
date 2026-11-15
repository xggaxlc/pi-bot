import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-todos-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createLiveView } = await import('../src/runtime/live-view.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const view = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {} },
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

test('liveFrom omits todos when app.todos doc is empty or absent', () => {
  const absentState = view.liveFrom(conversationView({}));
  assert.equal(absentState.todos, undefined, 'absent doc should leave todos undefined');

  const emptyDocState = view.liveFrom(conversationView({ 'app.todos': { items: [] } }));
  assert.equal(emptyDocState.todos, undefined, 'empty items should leave todos undefined');

  const malformedDocState = view.liveFrom(conversationView({ 'app.todos': { items: null } }));
  assert.equal(malformedDocState.todos, undefined, 'malformed items should leave todos undefined');
});
