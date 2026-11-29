import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-flush-'));
process.env.PI_BOT_DATA = data;

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/** Open the index file directly: `stop()` closed the platform's handle on purpose. */
function withMemoryDb<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(data, 'memory.db'));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const botIdRows = (): { bot_id: string; n: number }[] =>
  withMemoryDb((db) =>
    (db.prepare('SELECT bot_id, COUNT(*) AS n FROM chunks GROUP BY bot_id').all() as { bot_id: string; n: number }[]).map(
      // `node:sqlite` rows have a null prototype; plain copies keep `deepEqual` readable.
      (row) => ({ bot_id: row.bot_id, n: Number(row.n) }),
    ),
  );

async function openPlatform(): Promise<InstanceType<typeof Platform>> {
  const platform = createPlatform();
  await platform.start();
  return platform;
}

async function seedEntries(platform: InstanceType<typeof Platform>): Promise<{ conversationId: string; botId: string; entries: number }> {
  platform.store.createBot({ name: 'Flush' });
  const bot = platform.store.listBots().find((entry) => entry.name === 'Flush')!;
  const conversation = await platform.ensureDmThread(bot.id);
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversation.id, { kind: 'pi.user', model: [{ role: 'user', content: '第一条消息' }], data: { text: '第一条消息' } } as never);
    await tx.appendEntry(conversation.id, {
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: '第二条消息' }] }],
    } as never);
  }, BACKGROUND_CONTEXT);
  return { conversationId: String(conversation.id), botId: bot.id, entries: 2 };
}

test('stop() flushes the pending index batch before closing', async () => {
  const platform = await openPlatform();
  const seeded = await seedEntries(platform);
  platform.subscribe(seeded.conversationId);
  await new Promise((resolve) => setTimeout(resolve, 10)); // well inside the 50ms batch window
  await platform.stop();

  const total = withMemoryDb((db) => Number((db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n));
  assert.equal(total, seeded.entries, 'every indexed entry must survive the shutdown');
  assert.deepEqual(botIdRows(), [{ bot_id: seeded.botId, n: seeded.entries }]);
});

test('chunks left with an empty bot_id are backfilled once, then left alone', async () => {
  withMemoryDb((db) => db.prepare("UPDATE chunks SET bot_id = ''").run());
  assert.deepEqual(botIdRows(), [{ bot_id: '', n: 2 }]);

  const first = await openPlatform();
  await first.stop();
  assert.deepEqual(botIdRows(), [{ bot_id: 'flush', n: 2 }], 'the restart must fill in the bot id');

  const second = await openPlatform();
  await second.stop();
  assert.deepEqual(botIdRows(), [{ bot_id: 'flush', n: 2 }], 'a second restart changes nothing');
});
