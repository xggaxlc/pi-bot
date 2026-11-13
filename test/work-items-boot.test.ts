/**
 * 启动账本闸门测试（`src/runtime/work-items-boot.ts`，D232）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-boot-'));
process.env.PI_BOT_DATA = root;

const { BotDb } = await import('../src/db.js');
const { WorkItemsBootError, bootWorkItems, createEmptyLedger } = await import('../src/runtime/work-items-boot.js');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');

const T0 = 1_700_000_000_000;

function caseDir(name: string): string {
  return fs.mkdtempSync(path.join(root, `${name}-`));
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

test('1. 新装空库：初始化 work_items / work_item_events / work_ledger_meta (phase=cleaned)', () => {
  const dir = caseDir('fresh');
  const bot = new BotDb(path.join(dir, 'bot.db'));
  try {
    const logs: string[] = [];
    const report = bootWorkItems(bot.db, { dataDir: dir, now: () => T0, log: (line) => logs.push(line) });

    assert.deepEqual(report, { action: 'empty-ledger', phase: 'cleaned', backupPath: null });
    assert.equal(tableExists(bot.db, 'work_items'), true);
    assert.equal(tableExists(bot.db, 'work_item_events'), true);
    assert.equal(tableExists(bot.db, 'work_ledger_meta'), true);

    const meta = bot.db.prepare('SELECT phase, tasks_n, subagent_n, routine_n, migrated_at FROM work_ledger_meta WHERE id = 1').get() as {
      phase: string;
      tasks_n: number;
      subagent_n: number;
      routine_n: number;
      migrated_at: number;
    };
    assert.deepEqual({ ...meta }, { phase: 'cleaned', tasks_n: 0, subagent_n: 0, routine_n: 0, migrated_at: T0 });
    assert.ok(logs.some((line) => line.includes('phase=cleaned')));
  } finally {
    bot.close();
  }
});

test('2. 已清理账本二次启动：返回 noop-cleaned 且不覆盖原有行与 migrated_at', () => {
  const dir = caseDir('already-cleaned');
  const bot = new BotDb(path.join(dir, 'bot.db'));
  try {
    bootWorkItems(bot.db, { dataDir: dir, now: () => T0 });
    bot.db
      .prepare(
        `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
         VALUES ('w1', 'assignment', 'a', 'b', 'completed', '保留行', ?, ?)`,
      )
      .run(T0, T0);

    const report = bootWorkItems(bot.db, { dataDir: dir, now: () => T0 + 5_000 });
    assert.deepEqual(report, { action: 'noop-cleaned', phase: 'cleaned', backupPath: null });

    const row = bot.db.prepare('SELECT id, title FROM work_items WHERE id = ?').get('w1') as { id: string; title: string };
    assert.equal(row.title, '保留行');

    const meta = bot.db.prepare('SELECT phase, migrated_at FROM work_ledger_meta WHERE id = 1').get() as {
      phase: string;
      migrated_at: number;
    };
    assert.equal(meta.phase, 'cleaned');
    assert.equal(meta.migrated_at, T0, 'noop-cleaned 不改写原 migrated_at');
  } finally {
    bot.close();
  }
});

test('3. 已有 work_items 且残留旧三表：清理旧三表并将 work_ledger_meta.phase 置为 cleaned', () => {
  const dir = caseDir('leftover-legacy');
  const bot = new BotDb(path.join(dir, 'bot.db'));
  try {
    createWorkItemsSchema(bot.db);
    bot.db
      .prepare(
        `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
         VALUES (1, 'backfilled', 1, 1, 1, ?)`,
      )
      .run(T0);
    bot.db
      .prepare(
        `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
         VALUES ('w-keep', 'assignment', 'a', 'b', 'completed', '已迁移工单', ?, ?)`,
      )
      .run(T0, T0);
    bot.db.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY);
      CREATE TABLE subagent_runs (id TEXT PRIMARY KEY);
      CREATE TABLE scheduled_task_runs (id TEXT PRIMARY KEY);
    `);

    const report = bootWorkItems(bot.db, { dataDir: dir, now: () => T0 + 10_000 });
    assert.deepEqual(report, { action: 'cleaned-legacy', phase: 'cleaned', backupPath: null });
    assert.equal(tableExists(bot.db, 'tasks'), false);
    assert.equal(tableExists(bot.db, 'subagent_runs'), false);
    assert.equal(tableExists(bot.db, 'scheduled_task_runs'), false);
    assert.equal(tableExists(bot.db, 'work_items'), true);
    assert.equal(tableExists(bot.db, 'work_item_events'), true);

    const kept = bot.db.prepare('SELECT id FROM work_items WHERE id = ?').get('w-keep') as { id: string } | undefined;
    assert.equal(kept?.id, 'w-keep');

    const meta = bot.db.prepare('SELECT phase FROM work_ledger_meta WHERE id = 1').get() as { phase: string };
    assert.equal(meta.phase, 'cleaned');
  } finally {
    bot.close();
  }
});

test('4. pre-0.6.0 旧库（旧三表有行且无 work_items）：抛出 WorkItemsBootError(exitCode=5)', () => {
  for (const legacyTable of ['tasks', 'subagent_runs', 'scheduled_task_runs'] as const) {
    const dir = caseDir(`pre-060-${legacyTable}`);
    const file = path.join(dir, 'bot.db');
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE ${legacyTable} (id TEXT PRIMARY KEY)`);
    raw.exec(`INSERT INTO ${legacyTable} (id) VALUES ('legacy-1')`);
    raw.close();

    const bot = new BotDb(file);
    try {
      assert.throws(
        () => bootWorkItems(bot.db, { dataDir: dir }),
        (error: unknown) => {
          assert.ok(error instanceof WorkItemsBootError);
          assert.equal(error.exitCode, 5);
          assert.match(error.message, /不再支持从 v0\.6\.0 之前的旧三表直接迁移/);
          return true;
        },
      );
      assert.equal(tableExists(bot.db, legacyTable), true, '拒绝时不动旧表');
    } finally {
      bot.close();
    }
  }
});

test('5. createEmptyLedger 直接调用幂等建出三张账本表与 cleaned 元数据', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createEmptyLedger(db, T0);
    createEmptyLedger(db, T0 + 1);
    assert.equal(tableExists(db, 'work_items'), true);
    assert.equal(tableExists(db, 'work_item_events'), true);
    assert.equal(tableExists(db, 'work_ledger_meta'), true);
    const meta = db.prepare('SELECT phase, migrated_at FROM work_ledger_meta WHERE id = 1').get() as {
      phase: string;
      migrated_at: number;
    };
    assert.equal(meta.phase, 'cleaned');
    assert.equal(meta.migrated_at, T0);
  } finally {
    db.close();
  }
});

test('6. 旧三表都在但 0 行、没有 work_items：建空账本并删掉空旧表（不是 exit 5）', () => {
  const dir = caseDir('empty-legacy');
  const file = path.join(dir, 'bot.db');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY);
    CREATE TABLE subagent_runs (id TEXT PRIMARY KEY);
    CREATE TABLE scheduled_task_runs (id TEXT PRIMARY KEY);
  `);
  raw.close();

  const bot = new BotDb(file);
  try {
    const report = bootWorkItems(bot.db, { dataDir: dir, now: () => T0 });
    assert.deepEqual(report, { action: 'empty-ledger', phase: 'cleaned', backupPath: null });
    for (const name of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
      assert.equal(tableExists(bot.db, name), false, `${name} 是空表，应被删除`);
    }
    assert.equal(tableExists(bot.db, 'work_items'), true);
    assert.equal(tableExists(bot.db, 'work_item_events'), true);
    const meta = bot.db.prepare('SELECT phase, migrated_at FROM work_ledger_meta WHERE id = 1').get() as {
      phase: string;
      migrated_at: number;
    };
    assert.deepEqual({ ...meta }, { phase: 'cleaned', migrated_at: T0 });

    // 二次启动：普通的 cleaned 库。
    assert.equal(bootWorkItems(bot.db, { dataDir: dir, now: () => T0 + 1 }).action, 'noop-cleaned');
  } finally {
    bot.close();
  }
});

function seedLedgerWithLegacyRows(bot: { db: DatabaseSync }, phase: 'backfilled' | 'cleaned' | null): void {
  createWorkItemsSchema(bot.db);
  if (phase !== null) {
    bot.db
      .prepare(
        `INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at)
         VALUES (1, ?, 1, 0, 0, ?)`,
      )
      .run(phase, T0);
  }
  bot.db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY);
    CREATE TABLE subagent_runs (id TEXT PRIMARY KEY);
    CREATE TABLE scheduled_task_runs (id TEXT PRIMARY KEY);
    INSERT INTO tasks (id) VALUES ('legacy-1');
  `);
}

test('7. 旧三表有行 + work_items 已在：只有 phase=backfilled / cleaned 才删旧表', () => {
  for (const phase of ['backfilled', 'cleaned'] as const) {
    const dir = caseDir(`legacy-rows-${phase}`);
    const bot = new BotDb(path.join(dir, 'bot.db'));
    try {
      seedLedgerWithLegacyRows(bot, phase);
      const report = bootWorkItems(bot.db, { dataDir: dir, now: () => T0 });
      assert.deepEqual(report, { action: 'cleaned-legacy', phase: 'cleaned', backupPath: null });
      assert.equal(tableExists(bot.db, 'tasks'), false);
      const meta = bot.db.prepare('SELECT phase FROM work_ledger_meta WHERE id = 1').get() as { phase: string };
      assert.equal(meta.phase, 'cleaned');
    } finally {
      bot.close();
    }
  }
});

test('8. 旧三表有行 + work_items 已在但没有 work_ledger_meta 行（半截）：exit 5，不删旧表', () => {
  const dir = caseDir('legacy-rows-no-meta');
  const bot = new BotDb(path.join(dir, 'bot.db'));
  try {
    seedLedgerWithLegacyRows(bot, null);
    assert.throws(
      () => bootWorkItems(bot.db, { dataDir: dir, now: () => T0 }),
      (error: unknown) => {
        assert.ok(error instanceof WorkItemsBootError);
        assert.equal(error.exitCode, 5);
        assert.match(error.message, /不自动删除旧表/);
        return true;
      },
    );
    assert.equal(tableExists(bot.db, 'tasks'), true, '拒绝时不动旧表');
    const left = bot.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number };
    assert.equal(left.n, 1);
  } finally {
    bot.close();
  }
});
