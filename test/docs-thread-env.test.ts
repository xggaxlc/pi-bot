import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import type { ThreadDoc } from '../src/domain/docs.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-docs-thread-env-'));
process.env.PI_BOT_DATA = data;

const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { resolveConversationEnvId } = await import('../src/runtime/conversation-env.js');
const { AppThread } = await import('../src/domain/docs.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('ThreadDoc allows omitting env and legacy app.thread docs without env read as undefined', async () => {
  // Type-level check: a ThreadDoc value may omit `env` completely.
  const legacyShape: ThreadDoc = {
    botId: 'bot-1',
    kind: 'dm',
    taskId: '',
    title: 'Legacy',
    depth: 0,
    createdAt: 1,
    archived: false,
    frozenAt: 0,
    frozenPeers: '',
    frozenRemote: '',
  };
  assert.equal(legacyShape.env, undefined);

  const storage = new MemoryStorage();
  const registry = createRegistry();
  const harness = await Harness.open(
    storage,
    {
      models: () => ({}) as never,
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT);
    const cid = conversationIdOf(String(conv.id));

    await harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      doc.botId = 'bot-1';
      doc.title = 'Legacy';
      delete doc.env;
    }, BACKGROUND_CONTEXT);

    const legacyRead = await harness.snapshot(AppThread, cid, BACKGROUND_CONTEXT);
    assert.ok(legacyRead);
    assert.equal(legacyRead.env, undefined);
    assert.equal(resolveConversationEnvId(legacyRead.env, undefined), 'local');
    assert.equal(resolveConversationEnvId(legacyRead.env, 'prod-vps'), 'prod-vps');

    await harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      doc.env = 'staging-vps';
    }, BACKGROUND_CONTEXT);

    const boundRead = await harness.snapshot(AppThread, cid, BACKGROUND_CONTEXT);
    assert.equal(boundRead?.env, 'staging-vps');
    assert.equal(resolveConversationEnvId(boundRead?.env, 'prod-vps'), 'staging-vps');
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});
