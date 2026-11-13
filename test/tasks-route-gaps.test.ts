import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tasks-route-gaps-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('GET /api/tasks 非法 status 返回 400 且包含允许值说明（G-16）', async () => {
  const res = await app.request('http://localhost/api/tasks?status=bogus');
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; code: string; allowed?: string[] };
  assert.equal(body.code, 'invalid_status');
  for (const allowed of ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout']) {
    assert.match(body.error, new RegExp(allowed));
  }
  assert.deepEqual(body.allowed, ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout']);
});

test('GET /api/tasks 未知 botId 保持过滤语义返回 200 空数组（G-16）', async () => {
  const res = await app.request('http://localhost/api/tasks?botId=no-such-bot-xyz');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test('GET /api/tasks 将 status 与 botId 下推到 SQL：超过 500 条时仍能命中第 501+ 条（G-17）', async () => {
  const baseTs = 1_700_000_000_000;
  // 先插 5 条更早的 completed（属于 bot-b）
  for (let i = 0; i < 5; i += 1) {
    platform.db.upsertTask({
      id: `old-completed-${i}`,
      fromBotId: 'bot-lead',
      toBotId: 'bot-b',
      fromConversationId: 'conv-lead',
      conversationId: 'conv-b',
      title: `old-${i}`,
      spec: 'spec',
      status: 'completed',
      priority: 'normal',
      createdAt: baseTs + i,
      updatedAt: baseTs + i,
      completedAt: baseTs + i,
    });
  }
  // 再插 505 条更新的 running（属于 bot-a），把上面的 5 条挤出最新 500 条窗口
  for (let i = 0; i < 505; i += 1) {
    platform.db.upsertTask({
      id: `new-running-${i}`,
      fromBotId: 'bot-lead',
      toBotId: 'bot-a',
      fromConversationId: 'conv-lead',
      conversationId: 'conv-a',
      title: `new-${i}`,
      spec: 'spec',
      status: 'running',
      priority: 'normal',
      createdAt: baseTs + 1_000 + i,
      updatedAt: baseTs + 1_000 + i,
    });
  }

  const byStatus = await app.request('http://localhost/api/tasks?status=completed');
  assert.equal(byStatus.status, 200);
  const completedRows = (await byStatus.json()) as { id: string }[];
  assert.equal(completedRows.length, 5);
  assert.ok(completedRows.every((row) => row.id.startsWith('old-completed-')));

  const byBot = await app.request('http://localhost/api/tasks?botId=bot-b');
  assert.equal(byBot.status, 200);
  const botBRows = (await byBot.json()) as { id: string }[];
  assert.equal(botBRows.length, 5);
  assert.ok(botBRows.every((row) => row.id.startsWith('old-completed-')));

  const byBoth = await app.request('http://localhost/api/tasks?status=completed&botId=bot-b');
  assert.equal(byBoth.status, 200);
  const bothRows = (await byBoth.json()) as { id: string }[];
  assert.equal(bothRows.length, 5);
});

test('GET /api/tasks 在 DB 读取异常时返回固定 500 board_unavailable 且不泄露 SQLite 原文（G-16）', async () => {
  const original = platform.db.listTasks.bind(platform.db);
  platform.db.listTasks = () => {
    throw new Error('SQLITE_ERROR: no such table: work_items');
  };
  try {
    const res = await app.request('http://localhost/api/tasks');
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string; code: string };
    assert.deepEqual(body, { error: '看板暂时不可用', code: 'board_unavailable' });
    assert.doesNotMatch(JSON.stringify(body), /SQLITE_ERROR|work_items|no such table/);
  } finally {
    platform.db.listTasks = original;
  }
});
