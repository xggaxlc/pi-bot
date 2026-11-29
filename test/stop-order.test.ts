import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-'));
process.env.PI_BOT_DATA = data;

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('stop() writes the index and leaves both databases readable', async () => {
  const platform = createPlatform();
  await platform.start();
  platform.store.createBot({ name: 'Stop' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'Stop')!;
  const conversation = await platform.ensureDmThread(bot.id);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, { kind: 'pi.user', model: [{ role: 'user', content: '关机前的消息' }], data: { text: '关机前的消息' } } as never);
  }, BACKGROUND_CONTEXT);
  platform.subscribe(String(conversation.id));
  await new Promise((resolve) => setTimeout(resolve, 5)); // the 50ms batch is still queued here
  await platform.stop();

  // The memory index survived the shutdown …
  const memory = new DatabaseSync(path.join(data, 'memory.db'));
  try {
    const rows = memory.prepare('SELECT bot_id, text FROM chunks').all() as { bot_id: string; text: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.bot_id, bot.id);
    assert.match(rows[0]!.text, /关机前的消息/);
  } finally {
    memory.close();
  }

  // … and nothing holds a lock on the runtime database: it reopens cleanly.
  const storage = await openNodeSqliteStorage(path.join(data, 'runtime.db'));
  try {
    const conversationId = conversation.id;
    assert.ok(await storage.conversation(conversationId), 'the conversation is still readable after stop');
  } finally {
    await storage.close();
  }
});
