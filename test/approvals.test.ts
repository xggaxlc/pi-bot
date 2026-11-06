import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// The data dir is read when `src/config.ts` is first imported, so it has to exist before the dynamic import.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-approvals-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const db = new BotDb();

after(() => {
  db.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test('createApproval stores every field (regression: VALUES/column mismatch)', () => {
  const created = db.createApproval({
    id: 'ap-test',
    botId: 'dev',
    conversationId: '2',
    taskId: 't1',
    tool: 'bash',
    capability: 'shell',
    args: { command: 'ls', nested: { deep: 1 } },
    reason: '执行命令',
    status: 'pending',
    createdAt: 1700000000000,
  });
  assert.equal(created.id, 'ap-test');

  const [pending] = db.listApprovals('pending');
  assert.ok(pending, 'the approval should be readable back');
  assert.equal(pending.id, 'ap-test');
  assert.equal(pending.botId, 'dev');
  assert.equal(pending.conversationId, '2');
  assert.equal(pending.taskId, 't1');
  assert.equal(pending.tool, 'bash');
  assert.equal(pending.capability, 'shell');
  assert.equal(pending.reason, '执行命令');
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.args, { command: 'ls', nested: { deep: 1 } });
});

test('decideApproval moves the row out of pending and records who decided', () => {
  const decided = db.decideApproval('ap-test', 'allowed', 'user');
  assert.ok(decided);
  assert.equal(decided?.status, 'allowed');
  assert.equal(decided?.decidedBy, 'user');
  assert.equal(db.listApprovals('pending').length, 0);
  assert.equal(db.getApproval('ap-test')?.status, 'allowed');
});
