import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-worker-conversation-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { executionConversationId } = await import('../src/domain/types.js');

const executor = platform.store.createBot({ name: 'Executor', model: { provider: 'nope', modelId: 'nope' } });
const workerBot = platform.store.createBot({ name: 'Worker', model: { provider: 'nope', modelId: 'nope' } });
const dm = await platform.ensureDmThread(executor.id);
const worker = await platform.ensureDmThread(workerBot.id);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type Row = Parameters<typeof platform.db.upsertTask>[0];

const boardRow = (overrides: Partial<Row>): Row => ({
  id: `tworker-${Math.random().toString(36).slice(2, 8)}`,
  title: 'worker',
  spec: 'spec',
  priority: 'normal',
  status: 'running',
  fromBotId: 'boss',
  fromConversationId: '1',
  toBotId: executor.id,
  conversationId: String(dm.id),
  runtimeTaskId: '424242',
  depth: 1,
  progress: '执行中',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  ...overrides,
});

/** The anchored request + the text after it: what `transcriptForTask` collects as one task's interval. */
async function seedInterval(conversationId: typeof dm.id, taskId: string, text: string): Promise<void> {
  await platform.harnessInstance.commit(
    async (tx) => {
      await tx.appendEntry(conversationId, {
        kind: 'app.bot-message',
        model: [{ role: 'user', content: [{ type: 'text', text: 'SPEC' }] }],
        data: { from: 'boss', to: executor.id, text: 'SPEC', direction: 'request', taskId, at: Date.now() },
      } as never);
      await tx.appendEntry(conversationId, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
        data: { text, author: 'bot', at: Date.now() },
      } as never);
    },
    BACKGROUND_CONTEXT,
  );
}

test('the column round-trips, and an old-style row simply has none', async () => {
  const withSession = boardRow({ taskConversationId: String(worker.id) });
  platform.db.upsertTask(withSession);
  assert.equal(platform.db.getTask(withSession.id)?.taskConversationId, String(worker.id));

  const withoutSession = boardRow({});
  platform.db.upsertTask(withoutSession);
  assert.equal(platform.db.getTask(withoutSession.id)?.taskConversationId, undefined);

  // The API still hands the row back unchanged.
  const response = await app.request(`/api/tasks/${withSession.id}`);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as Row).taskConversationId, String(worker.id));
});

test('executionConversationId prefers the work-order session and falls back to the dm', () => {
  assert.equal(executionConversationId({ taskConversationId: 'w', conversationId: 'd' }), 'w');
  assert.equal(executionConversationId({ conversationId: 'd' }), 'd');
  assert.equal(executionConversationId({ taskConversationId: 'w' }), 'w');
  assert.equal(executionConversationId({ conversationId: null }), null);
  assert.equal(executionConversationId({}), null);
  // An empty string is not an id: it must fall through, not be handed to `conversationIdOf('')` (NaN).
  assert.equal(executionConversationId({ taskConversationId: '', conversationId: 'dm-1' }), 'dm-1');
  assert.equal(executionConversationId({ taskConversationId: '', conversationId: '' }), null);
});

test('transcriptForTask reads the conversation the task actually ran in', async () => {
  const onDm = boardRow({});
  const onSession = boardRow({ taskConversationId: String(worker.id) });
  platform.db.upsertTask(onDm);
  platform.db.upsertTask(onSession);
  await seedInterval(dm.id, onDm.id, 'DM 里的回答');
  await seedInterval(worker.id, onSession.id, '工单会话里的回答');

  // No session id: the dm, the historical fallback.
  const fromDm = await platform.transcriptForTask(String(dm.id), onDm.id);
  assert.deepEqual(
    fromDm.filter((entry) => entry.role === 'assistant').map((entry) => entry.text),
    ['DM 里的回答'],
  );

  // A work-order session wins, even though the caller passed the dm.
  const fromSession = await platform.transcriptForTask(String(dm.id), onSession.id);
  assert.deepEqual(
    fromSession.filter((entry) => entry.role === 'assistant').map((entry) => entry.text),
    ['工单会话里的回答'],
    'the task detail follows the work-order session, not the dm the caller named',
  );
});

test('messageTask addresses the work-order session, never the executor dm', async () => {
  const session = String(worker.id);
  const row = boardRow({ taskConversationId: session });
  platform.db.upsertTask(row);
  const beforeDm = (await platform.transcript(String(dm.id))).length;

  const result = await platform.messageTask({ taskId: row.id, text: 'PM 改方向了', mode: 'steer', fromBotId: 'boss' });
  assert.equal(result.ok, true, result.message);

  const inSession = await platform.transcript(session);
  assert.ok(
    inSession.some((entry) => entry.text.includes('PM 改方向了')),
    'a follow-up lands in the work-order session',
  );
  assert.equal(
    (await platform.transcript(String(dm.id))).length,
    beforeDm,
    'the executor dm received nothing',
  );

  const unopened = boardRow({});
  platform.db.upsertTask(unopened);
  const missing = await platform.messageTask({
    taskId: unopened.id,
    text: '太早了',
    mode: 'steer',
    fromBotId: 'boss',
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /任务会话还没建好/);
});
