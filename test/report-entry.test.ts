import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network. The target bot's model cannot resolve, so the
// task fails in `no_model` within milliseconds and still walks the whole `report` phase — no request is paid for.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-report-entry-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const boss = platform.store.createBot({ name: 'ReportBoss' });
const worker = platform.store.createBot({ name: 'ReportWorker' });
const noModel = { provider: 'nope', modelId: 'nope' };
platform.store.saveBot({ ...boss, model: noModel });
platform.store.saveBot({ ...worker, model: noModel });

const bossDm = String((await platform.ensureDmThread(boss.id)).id);
const workerDm = String((await platform.ensureDmThread(worker.id)).id);

/** Run one hand-off to its terminal state and return the board row. */
async function runTask(title: string): Promise<{ id: string; conversationId: string | null }> {
  const result = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title,
    spec: 'spec',
    priority: 'normal',
  });
  assert.equal(result.ok, true, result.message);
  const id = result.task!.id;
  for (let i = 0; i < 120; i += 1) {
    const row = platform.db.getTask(id)!;
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return row;
    await sleep(50);
  }
  throw new Error(`task ${id} never settled`);
}

const replies = async (conversationId: string) =>
  (await platform.transcript(conversationId)).filter(
    (entry) => entry.kind === 'app.bot-message' && entry.direction === 'reply',
  );

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('the reply reaches the delegating conversation (unchanged)', async () => {
  const row = await runTask('回执-发起方');
  const entries = await replies(bossDm);
  const reply = entries.find((entry) => entry.taskId === row.id);
  assert.ok(reply, 'the delegator still gets its app.bot-message reply');
  assert.equal(reply!.from, worker.id);
  assert.equal(reply!.to, boss.id);
  assert.match(reply!.text, new RegExp(`\\[任务 #${row.id}`));
});

test('the executing conversation keeps a symmetric copy of that reply', async () => {
  const row = await runTask('回执-执行方');
  const entries = await replies(workerDm);
  const reply = entries.find((entry) => entry.taskId === row.id);
  assert.ok(reply, "the executor's own dm records that the answer went back");
  assert.equal(reply!.from, worker.id, 'same sender as the copy in the delegator');
  assert.equal(reply!.to, boss.id, 'same recipient');
  assert.match(reply!.text, new RegExp(`\\[任务 #${row.id}`), 'same header + body');
});

test('the executor copy is a display-only write: no extra round, not in the model context', async () => {
  const row = await runTask('回执-不唤醒');
  const entries = await replies(workerDm);
  const reply = entries.find((entry) => entry.taskId === row.id)!;

  // The mirror is a `write` submission, settled `done` the moment it is appended; it starts no run.
  const record = await platform.harnessInstance.commit(
    async (tx) => tx.submissionByRequest(Number(workerDm), `report-copy:${row.id}`),
    BACKGROUND_CONTEXT,
  );
  assert.ok(record, 'the mirror has its own submission');
  assert.equal(record!.type, 'write');
  assert.equal(record!.status, 'done');

  assert.equal(platform.db.getTask(row.id)!.status, 'failed', 'the run still fails on no_model, unchanged');
  const live = await platform.liveState(workerDm);
  assert.equal(live.running, false, 'a display-only write does not wake the executor');

  // A display-only entry has no `model`, so it contributes no messages to the next turn's context.
  const conversation = await platform.harnessInstance.conversation(Number(workerDm), BACKGROUND_CONTEXT);
  const view = await conversation!.context(BACKGROUND_CONTEXT);
  const leaked = view.messages.some((message) => JSON.stringify(message).includes(`[任务 #${row.id}`));
  assert.equal(leaked, false, 'the mirror is bookkeeping, not something the model has to read');
});
