import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-dispatch-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { AppMemory } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Same trick as `task-depth.test.ts`: an unresolvable model makes a dispatch fail in `no_model` in ~ms, so these
// tests exercise the dispatch path (memory freeze included) without a single model request.
const noModel = { provider: 'nope', modelId: 'nope' };
const dispatcher = platform.store.createBot({ name: 'MemDispatcher' });
const target = platform.store.createBot({ name: 'MemTarget' });
platform.store.saveBot({ ...dispatcher, model: noModel });
platform.store.saveBot({ ...target, model: noModel });

const dispatcherDm = String((await platform.ensureDmThread(dispatcher.id)).id);
const targetDmId = (await platform.ensureDmThread(target.id)).id;
const targetDm = String(targetDmId);

const botMemoryFile = platform.memory.fileFor('bot', target);

function appendMemory(line: string): void {
  fs.mkdirSync(path.dirname(botMemoryFile), { recursive: true });
  fs.appendFileSync(botMemoryFile, `- ${line}\n`, 'utf8');
}

/** The frozen snapshot the target conversation's prompt would see right now. */
async function snapshot(): Promise<{ user: string; bot: string; takenAt: number }> {
  const doc = await platform.harnessInstance.snapshot(AppMemory, conversationIdOf(targetDm), BACKGROUND_CONTEXT);
  return doc ? { user: doc.user, bot: doc.bot, takenAt: doc.takenAt } : { user: '', bot: '', takenAt: 0 };
}

async function settle(taskId: string | undefined): Promise<void> {
  if (!taskId) return;
  for (let i = 0; i < 80; i++) {
    const row = platform.db.getTask(taskId);
    if (!row || ['completed', 'failed', 'cancelled'].includes(row.status)) return;
    await sleep(50);
  }
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('a hand-off re-freezes the target dm snapshot before it is submitted', async () => {
  const before = await snapshot();
  assert.doesNotMatch(before.bot, /DISPATCH-FRESH-1/, 'the conversation froze its snapshot before the write');

  // Written exactly the way the `memory` tool writes: to disk, which no dispatch path used to re-read.
  appendMemory('DISPATCH-FRESH-1: a hand-off must see entries written after the thread froze');

  const result = await platform.assignTask({
    fromConversationId: dispatcherDm,
    toBotId: target.id,
    title: 'memory freshness',
    spec: 'spec',
    priority: 'normal',
  });
  assert.equal(result.ok, true, result.message);

  const fresh = await snapshot();
  assert.match(fresh.bot, /DISPATCH-FRESH-1/, 'the dispatched conversation re-read memory before the hand-off');
  assert.ok(fresh.takenAt > before.takenAt, 'the snapshot was taken again');

  await settle(result.task?.id);
});

test('a bot message re-freezes the target dm snapshot', async () => {
  appendMemory('DISPATCH-FRESH-2: send_message carries the same guarantee');

  const result = await platform.sendBotMessage({
    fromBotId: dispatcher.id,
    toBotId: target.id,
    text: 'ping',
    mode: 'followUp',
  });
  assert.equal(result.ok, true, result.message);

  const fresh = await snapshot();
  assert.match(fresh.bot, /DISPATCH-FRESH-2/, 'sendBotMessage refreshed memory too');
});

test('a follow-up instruction re-freezes the task conversation', async () => {
  const board = {
    id: 'memtask1',
    title: 'memory freshness',
    spec: 'spec',
    priority: 'normal' as const,
    status: 'running' as const,
    fromBotId: dispatcher.id,
    fromConversationId: dispatcherDm,
    toBotId: target.id,
    conversationId: targetDm,
    taskConversationId: targetDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
  platform.db.upsertTask(board);
  appendMemory('DISPATCH-FRESH-3: message_task carries the same guarantee');

  const result = await platform.messageTask({ taskId: board.id, text: 'keep going', mode: 'followUp', fromBotId: dispatcher.id });
  assert.equal(result.ok, true, result.message);

  const fresh = await snapshot();
  assert.match(fresh.bot, /DISPATCH-FRESH-3/, 'messageTask refreshed memory too');
});
