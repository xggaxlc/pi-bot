/**
 * C1-f 中段：`work_items` 回填 / 幂等 / 回滚 / 清理（`src/runtime/work-items-write.ts`）。
 *
 * 规格 `docs/refactor/01-spec-workitems-migration.md` §1–§3。每个用例一个 `mkdtemp` 临时库，
 * 源表由 `BotDb` 的 `migrate()` 建好，行用手写 INSERT 铺——迁移看的是库里的列，不是 API。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 干净库回填 | 条目数 = 三表行数，六态分布对，meta / 索引 / 父链都在 |
 * | 2 | 第二遍 | 0 变更：`inserted=0`，`updated_at`、`migrated_at` 都不动 |
 * | 3 | 映射后仍有重复会话 | 整次回滚：连 `work_items` 表都不留（DDL 也在事务里） |
 * | 4 | 父候选不唯一 / 成环 | 中止；ambiguous 单测 `resolveWorkItemParents`，cycle 走完整回填 |
 * | 5 | `missing` / `broken-chain` | 不中止，只进报告 |
 * | 6 | 中途抛错（触发器拒绝一行） | 整次回滚，表里 0 行，meta 不动；修好后能重跑 |
 * | 7 | `dropLegacyTables()` | 旧读法 `SELECT` 失败，保留表 / 新表还在，`phase='cleaned'` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录，在 `src/config.ts` 读 `PATHS` 之前就位。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-write-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { WorkItemsWriteError, backfillWorkItems, dropLegacyTables, resolveWorkItemParents } = await import(
  '../src/runtime/work-items-write.js'
);
const { mapTaskToWorkItem } = await import('../src/runtime/work-items-map.js');

const T0 = 1_700_000_000_000;

/** 每个用例一个库。`BotDb` 的 `migrate()` 建出 `tasks` / `subagent_runs` / `scheduled_task_runs` 等。 */
function freshDb(name: string) {
  return new BotDb(path.join(data, `${name}.db`));
}

type Row = Record<string, string | number | null>;

function insertRow(db: DatabaseSync, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...columns.map((column) => row[column] as string | number | null),
  );
}

/** 一条形状与生产 `tasks` 行一致的源行；会话列是 TEXT（SQLite 里就是这样）。 */
function task(overrides: Row = {}): Row {
  return {
    id: 'tmw1',
    title: '一张工单',
    spec: '按规格做',
    priority: 'normal',
    status: 'completed',
    from_bot_id: 'pi-bot-pm',
    from_conversation_id: '2697',
    to_bot_id: 'pi-bot-2',
    conversation_id: '2725',
    task_conversation_id: '3001',
    pending_change_id: null,
    runtime_task_id: 'rt-1',
    depth: 1,
    progress: '',
    result: '完成',
    error: '',
    created_at: T0,
    updated_at: T0 + 60_000,
    completed_at: T0 + 60_000,
    turns: 3,
    cost: 0.5,
    failure_reason: '',
    resume_round: 0,
    ...overrides,
  };
}

function subagent(overrides: Row = {}): Row {
  return {
    id: 'samw1',
    bot_id: 'pi-bot-2',
    parent_conversation_id: '2697',
    subagent_conversation_id: '3101',
    runtime_task_id: 'rt-sa-1',
    title: '一个分身',
    spec: '查一下',
    status: 'completed',
    progress: '',
    result: '好',
    error: '',
    created_at: T0,
    updated_at: T0 + 30_000,
    completed_at: T0 + 30_000,
    turns: 2,
    cost: 0.25,
    continue_of: null,
    round: 1,
    ...overrides,
  };
}

function plan(overrides: Row = {}): Row {
  return {
    id: 'sc1',
    bot_id: 'pi-bot-2',
    title: '日报',
    prompt: '写日报',
    schedule_kind: 'cron',
    cron_expr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    enabled: 1,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

function run(overrides: Row = {}): Row {
  return {
    id: 'sr_1',
    schedule_id: 'sc1',
    bot_id: 'pi-bot-2',
    trigger: 'scheduled',
    status: 'completed',
    worker_conversation_id: '3201',
    runtime_task_id: 'rt-sr-1',
    started_at: T0,
    completed_at: T0 + 10_000,
    turns: 1,
    cost: 0.1,
    result: 'ok',
    error: '',
    notified_at: T0 + 12_000,
    ...overrides,
  };
}

function rows(db: DatabaseSync, sql: string): Record<string, unknown>[] {
  return db.prepare(sql).all() as Record<string, unknown>[];
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

/** 回滚之后表可能整个不在——按 0 行算，正是「不允许部分写入」的意思。 */
function countWorkItems(db: DatabaseSync): number {
  if (!tableExists(db, 'work_items')) return 0;
  return Number(rows(db, 'SELECT COUNT(*) AS n FROM work_items')[0].n);
}

function metaRow(db: DatabaseSync): Record<string, unknown> {
  return rows(db, 'SELECT * FROM work_ledger_meta WHERE id = 1')[0];
}

function item(db: DatabaseSync, id: string): Record<string, unknown> {
  return rows(db, `SELECT * FROM work_items WHERE id = '${id}'`)[0];
}

test('① 干净库回填：条目数对得上、六态分布对、meta / 索引 / 父链都在', () => {
  const db = freshDb('clean');
  insertRow(db.db, 'tasks', task({ id: 'tp', status: 'completed', task_conversation_id: '3001' }));
  insertRow(db.db, 'tasks', task({ id: 'tc', status: 'failed', task_conversation_id: '3002', from_conversation_id: '3001', depth: 2 }));
  // v2 回填行：执行会话就是执行者 DM（路线 B → session_conversation_id 为 NULL）。
  insertRow(db.db, 'tasks', task({ id: 'tdm', status: 'running', task_conversation_id: '2725' }));
  insertRow(db.db, 'tasks', task({ id: 'tq', status: 'queued', task_conversation_id: '3003' }));
  insertRow(db.db, 'subagent_runs', subagent({ id: 'sa1', status: 'completed', parent_conversation_id: '3001' }));
  insertRow(db.db, 'subagent_runs', subagent({ id: 'sa2', status: 'cancelled', subagent_conversation_id: '3102', parent_conversation_id: '2697' }));
  insertRow(db.db, 'scheduled_tasks', plan({ id: 'sc1', title: '日报' }));
  insertRow(db.db, 'scheduled_task_runs', run({ id: 'sr1', status: 'completed' }));
  // 计划已删的运行：title 退化成 ''，仍然要回填。
  insertRow(db.db, 'scheduled_task_runs', run({ id: 'sr2', schedule_id: 'sc-gone', status: 'timeout', worker_conversation_id: '3202' }));

  const result = backfillWorkItems(db.db, { now: () => T0 + 999 });

  assert.equal(result.inserted, 8, '三表行数 4 + 2 + 2');
  assert.equal(result.unchanged, 0);
  assert.deepEqual(result.counts.byKind, { assignment: 4, subagent: 2, routine_run: 2 });
  assert.deepEqual(result.counts.byStatus, {
    queued: 1,
    running: 1,
    completed: 3,
    failed: 1,
    cancelled: 1,
    timeout: 1,
  });

  // meta：phase 是迁移版本，三个 *_n 是源库指纹，migrated_at 是「时钟与最新源行取大」——
  // `--cleanup` 的新行闸拿它当水线，所以它必须盖过**已经迁进去**的那些行（行比时钟新时取行）。
  const meta = metaRow(db.db);
  assert.equal(meta.phase, 'backfilled');
  assert.equal(meta.tasks_n, 4);
  assert.equal(meta.subagent_n, 2);
  assert.equal(meta.routine_n, 2);
  assert.equal(meta.migrated_at, T0 + 60_000, 'max(T0 + 999, 最新源行 updated_at)');
  assert.equal(result.meta.written, true);

  // 路线 B：等于 DM 的执行会话写 NULL，DM 另存。
  assert.equal(item(db.db, 'tdm').session_conversation_id, null);
  assert.equal(item(db.db, 'tdm').executor_dm_id, '2725');
  assert.equal(item(db.db, 'tp').session_conversation_id, '3001');

  // 父链：来源会话 = 父行的执行会话。工单与分身都走同一条规则。
  assert.equal(item(db.db, 'tc').parent_work_id, 'tp');
  assert.equal(item(db.db, 'sa1').parent_work_id, 'tp');
  assert.equal(result.parents.resolved, 2);
  // 对不上的一律只进报告（4 行从 2697 派出 / 开分身，没有会话 2697 的行）。
  assert.deepEqual(result.parents.report.map((entry) => entry.reason), ['missing', 'missing', 'missing', 'missing']);
  assert.equal(item(db.db, 'sa2').parent_work_id, null);

  // 定时运行：title 来自 LEFT JOIN scheduled_tasks；计划已删就是 ''；meta 只留 trigger。
  assert.equal(item(db.db, 'sr1').title, '日报');
  assert.equal(item(db.db, 'sr2').title, '');
  assert.equal(item(db.db, 'sr1').created_at, T0);
  assert.equal(item(db.db, 'sr1').delivered_at, T0 + 12_000);
  assert.deepEqual(JSON.parse(String(item(db.db, 'sr1').meta)), { trigger: 'scheduled' });

  // 九个索引都在（D137 的 5 个 + 旧热路径 3 个 + C1-f2 的槽位唯一索引）。
  const indexes = rows(db.db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_work_items_%'").map(
    (row) => String(row.name),
  );
  assert.equal(indexes.length, 9, indexes.join(', '));
  db.close();
});

test('② 第二遍幂等：0 变更，updated_at 与 migrated_at 都不动', () => {
  const db = freshDb('idem');
  insertRow(db.db, 'tasks', task({ id: 'tp', task_conversation_id: '3001' }));
  insertRow(db.db, 'tasks', task({ id: 'tc', task_conversation_id: '3002', from_conversation_id: '3001' }));
  insertRow(db.db, 'subagent_runs', subagent({ id: 'sa1', parent_conversation_id: '3001' }));
  insertRow(db.db, 'scheduled_tasks', plan({ id: 'sc1' }));
  insertRow(db.db, 'scheduled_task_runs', run({ id: 'sr1' }));

  const first = backfillWorkItems(db.db, { now: () => T0 + 1 });
  assert.equal(first.inserted, 4);
  const snapshot = rows(db.db, 'SELECT id, updated_at, parent_work_id FROM work_items ORDER BY id');

  // 时钟故意给一个不同的值：第二遍不许动 migrated_at。
  const second = backfillWorkItems(db.db, { now: () => T0 + 5_000_000 });
  assert.equal(second.inserted, 0, 'ON CONFLICT(id) DO NOTHING');
  assert.equal(second.unchanged, 4);
  assert.equal(second.meta.written, false, 'meta 行已存在，不覆盖');
  assert.equal(metaRow(db.db).migrated_at, T0 + 60_000, 'max(时钟, 最新源行)');
  assert.deepEqual(rows(db.db, 'SELECT id, updated_at, parent_work_id FROM work_items ORDER BY id'), snapshot);
  assert.deepEqual(second.counts, first.counts);
  assert.equal(countWorkItems(db.db), 4);
  db.close();
});

test('③ 映射之后仍有重复会话：整次回滚，work_items 0 行', () => {
  const db = freshDb('dup');
  // 工单之间同会话由路线 B 置空（下面有对照）；能活到表里的重复来自跨 kind：
  // 一张工单与一个分身共用执行会话 3001。
  insertRow(db.db, 'tasks', task({ id: 'ta', task_conversation_id: '3001' }));
  insertRow(db.db, 'subagent_runs', subagent({ id: 'sa1', subagent_conversation_id: '3001' }));

  assert.throws(
    () => backfillWorkItems(db.db),
    (error: unknown) =>
      error instanceof WorkItemsWriteError && error.code === 'duplicate-session' && error.ids[0] === '3001',
  );
  // 建表也在事务里：回滚之后连表都不留，不是「表在但 0 行」的半截。
  assert.equal(tableExists(db.db, 'work_items'), false);
  assert.equal(tableExists(db.db, 'work_ledger_meta'), false);
  assert.equal(countWorkItems(db.db), 0);
  // 旧三表一行没动。
  assert.equal(Number(rows(db.db, 'SELECT COUNT(*) AS n FROM tasks')[0].n), 1);
  db.close();

  // 对照：工单之间共用执行会话不算重复——路线 B 在映射时就置空，不触发回滚（规格 §7 #9）。
  const ok = freshDb('dup-route-b');
  insertRow(ok.db, 'tasks', task({ id: 'ta', task_conversation_id: '3001' }));
  insertRow(ok.db, 'tasks', task({ id: 'tb', task_conversation_id: '3001' }));
  const result = backfillWorkItems(ok.db);
  assert.equal(result.inserted, 2);
  assert.equal(item(ok.db, 'ta').session_conversation_id, null);
  assert.equal(item(ok.db, 'tb').session_conversation_id, null);
  assert.equal(item(ok.db, 'ta').executor_dm_id, '2725', 'DM 仍在');
  ok.close();
});

test('④ 父候选不唯一 / 成环：中止（ambiguous 走纯函数，cycle 走完整回填）', () => {
  // ambiguous：重复集合在回填里会先拦住同会话的行，所以这条分支在 resolveWorkItemParents 上单测。
  const mapped = [
    mapTaskToWorkItem(task({ id: 'p1', task_conversation_id: '3001' }) as never),
    mapTaskToWorkItem(task({ id: 'p2', task_conversation_id: '3001' }) as never),
    mapTaskToWorkItem(task({ id: 'c', task_conversation_id: '3002', from_conversation_id: '3001' }) as never),
  ];
  const refs = mapped.map((entry) => ({
    id: entry.id,
    origin_conversation_id: entry.origin_conversation_id,
    session_conversation_id: entry.session_conversation_id,
  }));
  assert.throws(
    () => resolveWorkItemParents(mapped, refs),
    (error: unknown) => error instanceof WorkItemsWriteError && error.code === 'parent-ambiguous',
  );

  // cycle：a 的来源是 b 的会话、b 的来源是 a 的会话；两个会话都只出现一次，重复检查拦不住。
  const db = freshDb('cycle');
  insertRow(db.db, 'tasks', task({ id: 'ca', task_conversation_id: '3001', from_conversation_id: '3002' }));
  insertRow(db.db, 'tasks', task({ id: 'cb', task_conversation_id: '3002', from_conversation_id: '3001' }));
  assert.throws(
    () => backfillWorkItems(db.db),
    (error: unknown) => error instanceof WorkItemsWriteError && error.code === 'parent-cycle',
  );
  assert.equal(countWorkItems(db.db), 0, '环也是整次回滚');
  db.close();
});

test('⑤ missing / broken-chain：不中止，只进报告', () => {
  const db = freshDb('report');
  insertRow(db.db, 'tasks', task({ id: 't1', task_conversation_id: '3001', from_conversation_id: '9999', depth: 1 }));
  // depth>1 且父会话不在三表里：§8.2 只报告，不中止。
  insertRow(db.db, 'tasks', task({ id: 't2', task_conversation_id: '3002', from_conversation_id: '9998', depth: 2 }));

  const result = backfillWorkItems(db.db, { now: () => T0 });
  assert.equal(result.inserted, 2);
  assert.equal(result.parents.resolved, 0);
  assert.deepEqual(result.parents.report, [
    { workItemId: 't1', reason: 'missing', origin: '9999' },
    { workItemId: 't2', reason: 'broken-chain', origin: '9998' },
  ]);
  assert.equal(item(db.db, 't1').parent_work_id, null);
  assert.equal(item(db.db, 't2').parent_work_id, null);
  assert.equal(metaRow(db.db).phase, 'backfilled', '报告不等于失败，meta 照写');
  db.close();
});

test('⑥ 中途抛错：整次回滚，表里 0 行，meta 不动，修好后能重跑', () => {
  const db = freshDb('rollback');
  // 空库先跑一遍：建表 + 写 meta（phase='backfilled'），行数 0。
  const first = backfillWorkItems(db.db, { now: () => T0 });
  assert.equal(first.inserted, 0);
  assert.equal(metaRow(db.db).migrated_at, T0);

  // 故障注入用 SQLite 自己抛：id = 'tboom' 的行被触发器拒绝，不是替身、不是测试开关。
  db.db.exec(
    `CREATE TRIGGER work_items_boom BEFORE INSERT ON work_items WHEN NEW.id = 'tboom'
     BEGIN SELECT RAISE(ABORT, 'boom'); END`,
  );
  insertRow(db.db, 'tasks', task({ id: 'ta1', task_conversation_id: '3001', created_at: T0 + 1 }));
  insertRow(db.db, 'tasks', task({ id: 'tboom', task_conversation_id: '3002', created_at: T0 + 2 }));
  insertRow(db.db, 'tasks', task({ id: 'ta2', task_conversation_id: '3003', created_at: T0 + 3 }));

  assert.throws(() => backfillWorkItems(db.db, { now: () => T0 + 1000 }), /boom/);
  // ta1 已经插进去了，回滚之后一行都不剩。
  assert.equal(countWorkItems(db.db), 0);
  assert.equal(metaRow(db.db).migrated_at, T0, 'meta 也没被写');
  assert.equal(Number(rows(db.db, 'SELECT COUNT(*) AS n FROM tasks')[0].n), 3, '旧表不受影响');

  // 修好（删掉触发器）之后能正常回填；meta 行已在（第一次空跑写的），不覆盖 migrated_at。
  db.db.exec('DROP TRIGGER work_items_boom');
  const retry = backfillWorkItems(db.db, { now: () => T0 + 2000 });
  assert.equal(retry.inserted, 3);
  assert.equal(retry.meta.written, false);
  assert.equal(metaRow(db.db).migrated_at, T0);
  db.close();
});

test('⑦ dropLegacyTables：旧读法 SELECT 失败，保留表与新表还在，phase=cleaned', () => {
  const db = freshDb('cleanup');
  insertRow(db.db, 'tasks', task({ id: 't1', task_conversation_id: '3001' }));
  insertRow(db.db, 'subagent_runs', subagent({ id: 'sa1' }));
  insertRow(db.db, 'scheduled_tasks', plan({ id: 'sc1' }));
  insertRow(db.db, 'scheduled_task_runs', run({ id: 'sr1' }));
  insertRow(db.db, 'approvals', {
    id: 'ap1',
    bot_id: 'pi-bot-2',
    conversation_id: '1',
    task_id: 't1',
    tool: 'bash',
    capability: 'shell',
    args: '{}',
    reason: '',
    status: 'pending',
    created_at: T0,
  });
  insertRow(db.db, 'audit', {
    ts: T0,
    bot_id: 'pi-bot-2',
    conversation_id: '1',
    task_id: 't1',
    tool: 'bash',
    capability: 'shell',
    decision: 'allow',
    detail: '',
  });
  const before = backfillWorkItems(db.db, { now: () => T0 });

  // 没回填就清理 → 拒绝（删了就回不来）。
  const empty = freshDb('cleanup-refuse');
  assert.throws(
    () => dropLegacyTables(empty.db),
    (error: unknown) => error instanceof WorkItemsWriteError && error.code === 'not-backfilled',
  );
  empty.close();

  const dropped = dropLegacyTables(db.db);
  assert.deepEqual([...dropped.dropped].sort(), ['scheduled_task_runs', 'subagent_runs', 'tasks']);
  assert.equal(dropped.alreadyCleaned, false);

  // 「旧代码起不来」的证据：旧读法直接 SELECT 旧表就失败。
  assert.throws(() => db.db.prepare('SELECT * FROM tasks').all(), /no such table: tasks/);
  assert.throws(() => db.db.prepare('SELECT * FROM subagent_runs').all(), /no such table: subagent_runs/);
  assert.throws(() => db.db.prepare('SELECT * FROM scheduled_task_runs').all(), /no such table: scheduled_task_runs/);

  // 该留的还在：计划 / 审批 / 审计 / 新表。
  for (const name of ['scheduled_tasks', 'approvals', 'audit', 'work_items', 'work_ledger_meta']) {
    assert.ok(tableExists(db.db, name), name);
  }
  assert.equal(countWorkItems(db.db), before.inserted, '新表一行不少');
  assert.equal(metaRow(db.db).phase, 'cleaned');

  // 幂等：第二遍什么都不删；清理之后 `--apply` 也当成功返回（规格 §3）。
  assert.deepEqual(dropLegacyTables(db.db).dropped, []);
  assert.equal(dropLegacyTables(db.db).alreadyCleaned, true);
  const after = backfillWorkItems(db.db);
  assert.equal(after.alreadyCleaned, true);
  assert.equal(after.inserted, 0);
  assert.equal(after.meta.phase, 'cleaned');
  db.close();
});
