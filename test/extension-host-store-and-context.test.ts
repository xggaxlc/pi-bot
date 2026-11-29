import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-host-'));
process.env.PI_BOT_DATA = tmpRoot;

const { SecretRefStore } = await import('../src/runtime/extension-host.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('SecretRefStore enforces single-use, scope binding, and TTL expiry', () => {
  let clock = 1_000;
  const store = new SecretRefStore(() => clock);

  const ref1 = store.create({ value: 'super-secret-value', botId: 'bot-a', extId: 'ext-1', cardId: 'card-1' });
  assert.ok(ref1.startsWith('sec_'));

  // Cross-extension attempt rejected and does NOT consume the ref
  assert.equal(store.consume(ref1, 'ext-2'), undefined);
  assert.equal(store.has(ref1), true);

  // Valid extension consumes once
  const ok = store.consume(ref1, 'ext-1');
  assert.ok(ok);
  assert.equal(ok.value, 'super-secret-value');
  assert.equal(ok.botId, 'bot-a');
  assert.equal(ok.cardId, 'card-1');

  // Second consume fails (single-use)
  assert.equal(store.consume(ref1, 'ext-1'), undefined);

  // Expired ref fails
  const ref2 = store.create({ value: 'temp', botId: 'bot-a', extId: 'ext-1', cardId: 'card-1', ttlMs: 500 });
  clock += 600;
  assert.equal(store.consume(ref2, 'ext-1'), undefined);

  // Explicit revoke cleans up unused refs
  const ref3 = store.create({ value: 'unused', botId: 'bot-a', extId: 'ext-1', cardId: 'card-1' });
  store.revoke(ref3);
  assert.equal(store.consume(ref3, 'ext-1'), undefined);
});

test('buildExtensionConversationContext resolves dm, subagent, work order, routine, and remote env without leaking legacy DM task parents', async () => {
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  const { buildExtensionConversationContext } = await import('../src/runtime/platform-boot.js');

  const docs = new Map<string, { botId: string; kind: 'dm' | 'task'; taskId?: string; env?: string }>([
    ['101', { botId: 'bot-a', kind: 'dm' }],
    ['102', { botId: 'bot-a', kind: 'dm', env: 'ssh-prod' }],
    ['103', { botId: 'bot-a', kind: 'task', taskId: 'sa_1' }],
    ['104', { botId: 'bot-b', kind: 'task', taskId: 't_1' }],
    ['105', { botId: 'bot-a', kind: 'task', taskId: 'sched:r_1' }],
  ]);

  let snapshotCalls = 0;
  const indexedDocs = new Map<string, { botId: string; kind: 'dm' | 'task'; taskId?: string }>([
    ['ext-test-conv', { botId: 'bot-b', kind: 'dm' }],
  ]);

  const fakeDeps = {
    harness: {
      snapshot: async (_doc: unknown, cid: unknown) => {
        snapshotCalls += 1;
        // Simulate pi-durable `ownerId()` throwing TypeError on non-safe-integer IDs
        if (typeof cid !== 'number' || !Number.isSafeInteger(cid)) {
          throw new TypeError('Document app.thread requires a conversation ID');
        }
        return docs.get(String(cid));
      },
    } as never,
    store: {
      getBot: (botId: string) => ({ id: botId, defaultEnv: botId === 'bot-b' ? 'ssh-b' : 'local' }),
    } as never,
    db: {
      subagentByConversation: (cid: string) => {
        if (cid === '103') {
          return { id: 'sa_1', botId: 'bot-a', subagentConversationId: '103', parentConversationId: '101' };
        }
        if (cid === '203') {
          return { id: 'sa_2', botId: 'bot-b', subagentConversationId: '203', parentConversationId: '101' };
        }
        return undefined;
      },
      taskByConversation: (cid: string) => {
        if (cid === '101') {
          // Legacy task row pointing directly at DM must NOT leak parentConversationId onto a DM thread
          return { id: 'legacy-1', toBotId: 'bot-a', conversationId: '101', fromConversationId: '199' };
        }
        if (cid === '201') {
          // Legacy task row pointing directly at DM when both threadDoc and indexed are missing must NOT leak
          return { id: 'legacy-2', toBotId: 'bot-b', conversationId: '201', fromConversationId: '199' };
        }
        if (cid === '104') {
          return { id: 't_1', toBotId: 'bot-b', conversationId: '106', taskConversationId: '104', fromConversationId: '101' };
        }
        if (cid === '204') {
          return { id: 't_2', toBotId: 'bot-b', conversationId: '106', taskConversationId: '204', fromConversationId: '' };
        }
        return undefined;
      },
      scheduledRunByWorkerConversation: (cid: string) => {
        if (cid === '105') return { id: 'run_1', botId: 'bot-a', scheduleId: 'r_1', workerConversationId: '105' };
        if (cid === '205') return { id: 'run_2', botId: 'bot-b', scheduleId: 'r_2', workerConversationId: '205' };
        return undefined;
      },
    } as never,
    threads: {
      botIdOf: (cid: string) => docs.get(cid)?.botId,
      thread: async (cid: string) => indexedDocs.get(cid),
    } as never,
  };

  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '101', BACKGROUND_CONTEXT), {
    threadKind: 'dm',
    envId: 'local',
    isLocalEnv: true,
  });

  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '102', BACKGROUND_CONTEXT), {
    threadKind: 'dm',
    envId: 'ssh-prod',
    isLocalEnv: false,
  });

  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '103', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 'sa_1',
    envId: 'local',
    isLocalEnv: true,
    parentConversationId: '101',
    workId: 'sa_1',
  });

  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '104', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 't_1',
    envId: 'ssh-b',
    isLocalEnv: false,
    parentConversationId: '101',
    workId: 't_1',
  });

  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '105', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 'sched:r_1',
    envId: 'local',
    isLocalEnv: true,
    workId: 'run_1',
  });

  // Edge case 1: non-numeric and empty conversationId must not call harness.snapshot or throw
  const callsBeforeNonNumeric = snapshotCalls;
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, 'ext-test-conv', BACKGROUND_CONTEXT), {
    threadKind: 'dm',
    envId: 'ssh-b',
    isLocalEnv: false,
  });
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '', BACKGROUND_CONTEXT), {
    threadKind: 'dm',
    envId: 'local',
    isLocalEnv: true,
  });
  assert.equal(snapshotCalls, callsBeforeNonNumeric);

  // Edge case 2: missing threadDoc + missing indexed falls back to DB to infer task kind, botId, and bot.defaultEnv
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '203', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 'sa_2',
    envId: 'ssh-b',
    isLocalEnv: false,
    parentConversationId: '101',
    workId: 'sa_2',
  });
  // Work order with empty fromConversationId omits parentConversationId while preserving workId & remote env
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '204', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 't_2',
    envId: 'ssh-b',
    isLocalEnv: false,
    workId: 't_2',
  });
  // Routine run missing threadDoc + indexed infers taskId & remote env
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '205', BACKGROUND_CONTEXT), {
    threadKind: 'task',
    taskId: 'sched:r_2',
    envId: 'ssh-b',
    isLocalEnv: false,
    workId: 'run_2',
  });
  // Legacy DM task row without taskConversationId when threadDoc + indexed are missing must stay dm and never leak parent
  assert.deepEqual(await buildExtensionConversationContext(fakeDeps, '201', BACKGROUND_CONTEXT), {
    threadKind: 'dm',
    envId: 'local',
    isLocalEnv: true,
  });
});
