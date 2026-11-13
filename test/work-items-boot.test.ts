/**
 * C1-f2 工单 A：启动闸门（`src/runtime/work-items-boot.ts`）+ 五列回填。
 *
 * 方案：`docs/archive/refactor/c1f2-plan.md` §2 / §3.1 / §6.2 / §7 A。每个用例一个 `mkdtemp` 临时数据目录，
 * 源表由 `BotDb` 的 `migrate()` 建好、行用手写 INSERT 铺；`runtime.db` 是最小形状（迁移只查 `tasks.status`）。
 * **不打开生产库、不拷金样本**（方案 §7 A 的数据约束）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | N1 | 空库（旧三表 0 行、没有 `runtime.db`） | `phase=backfilled` 全 0，不备份、不读 `runtime.db` |
 * | N2 | 有旧行、没有 `runtime.db` | exit 3，`work_ledger_meta` 不存在 |
 * | N3 | 有旧行、harness 有非终态 | exit 3，没有新表 |
 * | N4 | 有旧行、在途为空 | 提交；日志「未做步骤 7」；五列与源行一致（含一条 `skipped`）；旧表行数不变 |
 * | N5 | N4 之后再启动一次 | `migrated_at` 不变、行数不变、不再做一套备份、日志「跳过补插」 |
 * | N6 | 源表水线变新 / 行数变了 | exit 5，不补插，已有行 status 不变 |
 * | N7 | 表在、删掉 meta 行（旧三表还有行） | exit 5，不插入 |
 * | — | 表在、无 meta、但旧三表 0 行 | 按空库首启补上 meta（§2 表头一行） |
 * | — | `phase=cleaned` 且旧表已 DROP | 跳过，**不建空表** |
 * | — | 按旧 DDL apply 过的副本（缺五列） | 跳过路径把五列 `ALTER` 回来（只补 schema、不碰数据） |
 * | — | 表是旧 DDL（六值 `CHECK`） | 启动不重建表，但必须打一行日志（否则下次写入才炸） |
 * | — | `verifyWorkItems()` 对五列不一致 | `ok=false` + `five-column`（步骤 5 会判失败 → exit 4） |
 * | — | `status='skipped'` 与 `skip_reason` 不自洽 | 只进 `report`，不挡步骤 5（写口不会产生这种行） |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录，在 `src/config.ts` 读 `PATHS` 之前就位。
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-boot-'));
process.env.PI_BOT_DATA = root;

const { BotDb } = await import('../src/db.js');
const { openLegacyBotDb, seedLegacyBoardTables } = await import('./helpers/legacy-bot-db.js');
const { WorkItemsBootError, bootWorkItems } = await import('../src/runtime/work-items-boot.js');
type BackupOutcome = import('../src/cli/work-items-migrate.js').BackupOutcome;
const { applyWorkStatus } = await import('../src/runtime/work-status.js');
const { readLedgerMeta, verifyWorkItems } = await import('../src/runtime/work-items-verify.js');
const { createWorkItemsSchema, staleStatusCheckOf } = await import('../src/runtime/work-items-write.js');
const { useSixValueStatusCheck } = await import('./helpers/workitems-old-check.js');

const T0 = 1_700_000_000_000;
/** 固定的「现在」：比所有源行时间都晚，`migrated_at` 才稳定。 */
const NOW = T0 + 1_000_000;

type Row = Record<string, string | number | null>;

function caseDir(name: string): string {
  return fs.mkdtempSync(path.join(root, `${name}-`));
}

function openBot(dir: string): BotDb {
  return openLegacyBotDb(path.join(dir, 'bot.db'));
}

function insert(db: DatabaseSync, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...(columns.map((column) => row[column]) as (string | number | null)[]),
  );
}

function rows(db: DatabaseSync, sql: string): Record<string, unknown>[] {
  return db.prepare(sql).all() as unknown as Record<string, unknown>[];
}

function one<T extends Record<string, unknown>>(db: DatabaseSync, sql: string): T | undefined {
  return db.prepare(sql).get() as unknown as T | undefined;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return one(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${name}'`) != null;
}

function workItem(db: DatabaseSync, id: string): Record<string, unknown> {
  const row = one(db, `SELECT * FROM work_items WHERE id = '${id}'`);
  assert.ok(row != null, `work_items 里没有 ${id}`);
  return row as Record<string, unknown>;
}

/** `runtime.db` 的最小形状：迁移只查 `tasks.status`；`inFlight` 为真再塞一行 `running`。 */
function writeRuntimeDb(dir: string, options: { inFlight?: boolean } = {}): void {
  const db = new DatabaseSync(path.join(dir, 'runtime.db'));
  try {
    db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT)');
    const insertTask = db.prepare('INSERT INTO tasks (id, conversation_id, kind, status) VALUES (?, ?, ?, ?)');
    insertTask.run(1, 2697, 'pi.agent', 'terminal');
    if (options.inFlight === true) insertTask.run(2, 2725, 'pi.agent', 'running');
  } finally {
    db.close();
  }
}

function backupFiles(dir: string): string[] {
  const backupDir = path.join(dir, 'backups');
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir).sort();
}

/** 一条形状与生产 `tasks` 行一致的源行（含 D146 的两列）。 */
function taskRow(overrides: Row = {}): Row {
  return {
    id: 'tp',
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

function subagentRow(overrides: Row = {}): Row {
  return {
    id: 'sa1',
    bot_id: 'pi-bot-2',
    parent_conversation_id: '3001',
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

function planRow(overrides: Row = {}): Row {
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

/** 一条定时运行；D151 / D157 的三列（槽位 / 跳过原因 / 叫醒时间）按需给。 */
function runRow(overrides: Row = {}): Row {
  return {
    id: 'sr1',
    schedule_id: 'sc1',
    bot_id: 'pi-bot-2',
    trigger: 'scheduled',
    status: 'completed',
    worker_conversation_id: '3201',
    runtime_task_id: 'rt-sr-1',
    started_at: T0 + 200_000,
    completed_at: T0 + 210_000,
    turns: 1,
    cost: 0.1,
    result: 'ok',
    error: '',
    notified_at: T0 + 212_000,
    scheduled_at: T0 + 200_000,
    skip_reason: null,
    woken_at: null,
    ...overrides,
  };
}

/**
 * 一份「切换日」形状的库：父工单 + 子工单（撞过轮次上限）+ 分身 + 计划与两条运行
 * （一条 `skipped/overlap`、一条带 `woken_at` 且 `skip_reason` 是脏值）。
 */
function seedLegacy(db: BotDb): void {
  insert(db.db, 'tasks', taskRow());
  insert(
    db.db,
    'tasks',
    taskRow({
      id: 'tl',
      title: '子工单（续过两轮）',
      status: 'failed',
      from_bot_id: 'pi-bot-2',
      from_conversation_id: '3001',
      to_bot_id: 'pi-bot-3',
      conversation_id: '2726',
      task_conversation_id: '3002',
      runtime_task_id: 'rt-2',
      depth: 2,
      result: '',
      completed_at: T0 + 120_000,
      updated_at: T0 + 120_000,
      turns: null,
      cost: null,
      failure_reason: 'turn_limit',
      resume_round: 2,
    }),
  );
  insert(db.db, 'subagent_runs', subagentRow());
  insert(db.db, 'scheduled_tasks', planRow());
  // D151 的 `status='skipped'` 是 `work_items.status` 的第七值（只由定时运行产生）：这里就要它是真的，
  // 否则「切负日源表里有跳过行」永远只是纸上的一句话。三列（`skip_reason` / `scheduled_at` / `woken_at`）
  // 一起进账本，`sr2` 则守住「`skip_reason` 不在两值里就当 NULL」。
  insert(
    db.db,
    'scheduled_task_runs',
    runRow({
      id: 'sr1',
      status: 'skipped',
      skip_reason: 'overlap',
      worker_conversation_id: null,
      runtime_task_id: null,
      turns: null,
      cost: null,
      result: '',
      completed_at: T0 + 210_000,
    }),
  );
  insert(
    db.db,
    'scheduled_task_runs',
    runRow({
      id: 'sr2',
      worker_conversation_id: '3202',
      started_at: T0 + 300_000,
      completed_at: T0 + 310_000,
      scheduled_at: T0 + 300_000,
      notified_at: T0 + 312_000,
      woken_at: T0 + 311_000,
      // 两值之外：与 `toScheduledTaskRun()` 同一个口径，落列时当 NULL（不中止）。
      skip_reason: 'weird',
    }),
  );
}

function legacyCounts(db: DatabaseSync): string {
  return ['tasks', 'subagent_runs', 'scheduled_task_runs']
    .map((table) => `${table}=${Number(one(db, `SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)}`)
    .join(' ');
}

/** 跑一次闸门，返回日志；抛错时让调用方自己断言（用 {@link bootErrorOf}）。 */
/**
 * 跑一次启动闸门。自动步骤 7 默认**关**：这一组用例钉的是回填 / 跳过 / 拒绝的路径，步骤 7 有自己的一组（`S7-*`），
 * 那里显式打开并注入备份。
 */
function runBoot(
  db: BotDb,
  dir: string,
  options: {
    log?: string[];
    now?: number;
    cleanupLegacy?: boolean;
    backup?: (dataDir: string, now: () => number, reuse: boolean) => BackupOutcome;
  } = {},
): string[] {
  const lines = options.log ?? [];
  const now = options.now ?? NOW;
  bootWorkItems(db.db, {
    dataDir: dir,
    log: (line) => lines.push(line),
    now: () => now,
    cleanupLegacy: options.cleanupLegacy ?? false,
    ...(options.backup === undefined ? {} : { backup: options.backup }),
  });
  return lines;
}

function assertLogged(lines: readonly string[], needle: string): void {
  assert.ok(
    lines.some((line) => line.includes(needle)),
    `日志里没有「${needle}」：\n${lines.join('\n')}`,
  );
}

function bootErrorOf(run: () => void): WorkItemsBootError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof WorkItemsBootError, `抛的不是 WorkItemsBootError：${String(error)}`);
    return error;
  }
  assert.fail('应当抛 WorkItemsBootError，但它正常返回了');
}

// ---------------------------------------------------------------- N1

test('N1 新装：一张旧表都没有，空账本直接写 phase=cleaned（不备份、不读 runtime.db、不做在途检查）', () => {
  const dir = caseDir('n1-fresh');
  // 真的新装：`new BotDb()` 不再建旧三表（`BOT_DB_SCHEMA_VERSION` 2）。
  const db = new BotDb(path.join(dir, 'bot.db'));
  try {
    for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
      assert.equal(tableExists(db.db, table), false, `新装不该有 ${table}`);
    }
    // 自动步骤 7 开着也一样：没有旧表就没有东西要删、要备份。
    const lines = runBoot(db, dir, { cleanupLegacy: true });
    assertLogged(lines, '[c1f2] 新装：没有旧三表；已写空 work_items，phase=cleaned');
    const meta = readLedgerMeta(db.db);
    assert.equal(meta?.phase, 'cleaned');
    assert.deepEqual([meta?.tasks, meta?.subagents, meta?.runs], [0, 0, 0]);
    assert.equal(Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n), 0);
    assert.equal(tableExists(db.db, 'work_item_events'), true);
    assert.equal(fs.existsSync(path.join(dir, 'runtime.db')), false);
    assert.deepEqual(backupFiles(dir), []);
    // 第二次启动：cleaned 分支，什么都不写；重开 `BotDb` 也不把旧表建回来。
    assertLogged(runBoot(db, dir, { cleanupLegacy: true }), 'phase=cleaned');
    const reopened = new BotDb(path.join(dir, 'bot.db'));
    try {
      assert.equal(tableExists(reopened.db, 'tasks'), false);
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
  }
});

test('N1b 老布局、旧三表 0 行：只建空账本（不备份、不读 runtime.db、不做在途检查）', () => {
  const dir = caseDir('n1');
  const db = openBot(dir);
  try {
    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] 旧三表无行；已写空 work_items');
    const meta = readLedgerMeta(db.db);
    assert.equal(meta?.phase, 'backfilled');
    assert.deepEqual([meta?.tasks, meta?.subagents, meta?.runs], [0, 0, 0]);
    assert.equal(meta?.migratedAt, NOW);
    assert.equal(Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n), 0);
    // 没有 runtime.db 也能起来 → 证明这条路没做步骤 1；没有备份产物 → 证明没做步骤 2。
    assert.equal(fs.existsSync(path.join(dir, 'runtime.db')), false);
    assert.deepEqual(backupFiles(dir), []);
    // 第二次启动走跳过路径，不是再建一遍。
    const again = runBoot(db, dir);
    assertLogged(again, '跳过补插');
    assert.equal(readLedgerMeta(db.db)?.migratedAt, NOW);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- N2 / N3

test('N2 有旧行、没有 runtime.db：exit 3，且没有留下新表', () => {
  const dir = caseDir('n2');
  const db = openBot(dir);
  try {
    insert(db.db, 'tasks', taskRow());
    const error = bootErrorOf(() => runBoot(db, dir));
    assert.equal(error.exitCode, 3);
    assert.match(error.message, /\[c1f2\] 中止 exit=3/);
    assert.match(error.message, /runtime\.db 不存在/);
    assert.match(error.message, /下一步/);
    assert.equal(tableExists(db.db, 'work_ledger_meta'), false);
    assert.equal(tableExists(db.db, 'work_items'), false);
  } finally {
    db.close();
  }
});

test('N3 有旧行、harness 有非终态：exit 3，且没有留下新表', () => {
  const dir = caseDir('n3');
  const db = openBot(dir);
  try {
    insert(db.db, 'tasks', taskRow());
    writeRuntimeDb(dir, { inFlight: true });
    const error = bootErrorOf(() => runBoot(db, dir));
    assert.equal(error.exitCode, 3);
    assert.match(error.message, /还有 1 项工作在途/);
    assert.equal(tableExists(db.db, 'work_ledger_meta'), false);
    assert.equal(tableExists(db.db, 'work_items'), false);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- N4

test('N4 有旧行、在途为空：提交；五列与源行一致；旧表行数不变', () => {
  const dir = caseDir('n4');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    const before = legacyCounts(db.db);
    writeRuntimeDb(dir);
    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] 步骤 6 已提交；未做步骤 7（旧三表仍在，不 DROP）');
    assertLogged(lines, '[c1f2] 步骤 2 备份完成');

    const meta = readLedgerMeta(db.db);
    assert.equal(meta?.phase, 'backfilled');
    assert.deepEqual([meta?.tasks, meta?.subagents, meta?.runs], [2, 1, 2]);
    assert.equal(meta?.migratedAt, NOW);
    // 旧表冻结：回填不动它们一行。
    assert.equal(legacyCounts(db.db), before);
    // 步骤 7 没做：旧三表仍在。
    for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
      assert.equal(tableExists(db.db, table), true, `${table} 不该在启动路径里被 DROP`);
    }
    // 备份是步骤 2 的产物。
    assert.ok(backupFiles(dir).some((name) => name.startsWith('bot-')));
    assert.ok(backupFiles(dir).some((name) => name.startsWith('runtime-')));

    // 五列往返（D146 的两列）：
    const tl = workItem(db.db, 'tl');
    assert.equal(tl.failure_reason, 'turn_limit');
    assert.equal(tl.resume_round, 2);
    // 工单没有槽位 / 跳过 / 叫醒的概念。
    assert.equal(tl.scheduled_at, null);
    assert.equal(tl.skip_reason, null);
    assert.equal(tl.woken_at, null);
    // 五列往返（D151 / D157 的三列 + skipped 的槽位）：
    const skipped = workItem(db.db, 'sr1');
    assert.equal(skipped.status, 'skipped', '第七值原样进账本');
    assert.equal(skipped.scheduled_at, T0 + 200_000);
    assert.equal(skipped.skip_reason, 'overlap');
    assert.equal(skipped.woken_at, null);
    const woken = workItem(db.db, 'sr2');
    assert.equal(woken.scheduled_at, T0 + 300_000);
    assert.equal(woken.skip_reason, null, '两值之外的 skip_reason 落列时当 NULL');
    assert.equal(woken.woken_at, T0 + 311_000);
    // 分身没有这五列的来源，一律默认值。
    const sa = workItem(db.db, 'sa1');
    assert.equal(sa.failure_reason, '');
    assert.equal(sa.resume_round, 0);
    assert.equal(sa.scheduled_at, null);
    assert.equal(sa.skip_reason, null);
    assert.equal(sa.woken_at, null);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- N5

test('N5 N4 之后再启动一次：migrated_at 不变、行数不变、不再做一套备份', () => {
  const dir = caseDir('n5');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    const migratedAt = readLedgerMeta(db.db)?.migratedAt;
    const count = Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n);
    const backups = backupFiles(dir);

    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] phase=backfilled；源表不新于 migrated_at；跳过补插');
    assert.equal(readLedgerMeta(db.db)?.migratedAt, migratedAt);
    assert.equal(Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n), count);
    assert.deepEqual(backupFiles(dir), backups, '跳过路径不该再产一套备份');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- G4：事件表无条件建

/**
 * G4 的第一个接线缺口：`createWorkItemEventsSchema()` 必须被调一次，且**不能**只挂在建表路径上。
 *
 * 「存量库」这个形状是判据的全部意义所在：`phase=backfilled` 的分支直接 `return`，永远不会再跑
 * `createWorkItemsSchema()`。所以用一个**已经 backfilled、但事件表被删掉**的库（= G4 之前建出来的库）
 * 走一遍启动，事件表必须照样出现；否则第一次写终态就 `no such table`。负控（先证明不建真的会炸）
 * 放在前面，免得这条用例将来退化成「什么都断言不了」。
 */
test('G4 存量库（phase=backfilled 的跳过路径）启动后也有 work_item_events；漏建则第一次写终态就 no such table', () => {
  const dir = caseDir('g4-events');
  const db = openBot(dir);
  try {
    // 1. 先做一个 backfilled 的库（空库首启），再把事件表删掉：这正是 G4 之前发布出去的库的形状。
    runBoot(db, dir);
    db.db.exec('DROP TABLE work_item_events');
    assert.equal(tableExists(db.db, 'work_item_events'), false);

    insert(db.db, 'work_items', {
      id: 'sr-events',
      kind: 'routine_run',
      owner_bot_id: 'pi-bot-2',
      executor_bot_id: 'pi-bot-2',
      status: 'running',
      title: '一次定时运行',
      created_at: T0,
      updated_at: T0,
    });

    // 2. 负控：表不在时，第一次写终态是真的会响地报错。这条不改，下面「启动之后就没事了」才有意义。
    assert.throws(
      () => applyWorkStatus(db.db, { workId: 'sr-events', from: 'running', to: 'completed', now: NOW, result: 'ok' }),
      /no such table: work_item_events/,
    );
    assert.equal(workItem(db.db, 'sr-events').status, 'running', '失败的写入整次回滚，行停在 running');

    // 3. 存量库启动：走 backfilled 的**跳过**分支（不跑建表），事件表仍然必须建出来。
    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] phase=backfilled；源表不新于 migrated_at；跳过补插');
    assert.equal(tableExists(db.db, 'work_item_events'), true, '存量库启动后仍然没有事件表：终态写不进去');

    // 4. 同一次写终态现在过得去，且只有一行事件。
    const outcome = applyWorkStatus(db.db, {
      workId: 'sr-events',
      from: 'running',
      to: 'completed',
      now: NOW,
      result: 'ok',
    });
    assert.equal(outcome.applied, true);
    assert.equal(outcome.event?.eventKey, 'terminal:completed');
    assert.deepEqual(
      rows(db.db, 'SELECT work_id, event_key FROM work_item_events').map((row) => `${row.work_id}:${row.event_key}`),
      ['sr-events:terminal:completed'],
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- N6 / N7

test('N6 源表水线变新：exit 5，不补插，已有行 status 不变', () => {
  const dir = caseDir('n6');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    const migratedAt = Number(readLedgerMeta(db.db)?.migratedAt);
    // 模拟回滚期间旧代码又写了一次：旧行被改成 cancelled，时间比 migrated_at 晚 5 秒。
    db.db
      .prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = 'tp'")
      .run(migratedAt + 5_000);

    const error = bootErrorOf(() => runBoot(db, dir));
    assert.equal(error.exitCode, 5);
    assert.match(error.message, /\[c1f2\] 中止 exit=5/);
    assert.match(error.message, /晚于 migrated_at/);
    // 不补插：新表里那行还是迁移当时的样子。
    assert.equal(workItem(db.db, 'tp').status, 'completed');
    assert.equal(readLedgerMeta(db.db)?.migratedAt, migratedAt);
  } finally {
    db.close();
  }
});

test('N6b 源表行数与 meta 对不上：同样 exit 5', () => {
  const dir = caseDir('n6b');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    insert(db.db, 'tasks', taskRow({ id: 'tnew', task_conversation_id: '4001', created_at: T0 + 1, updated_at: T0 + 1 }));
    const error = bootErrorOf(() => runBoot(db, dir));
    assert.equal(error.exitCode, 5);
    assert.match(error.message, /tasks 现在 3 行，work_ledger_meta 记的是 2 行/);
  } finally {
    db.close();
  }
});

test('N7 表在、删掉 meta 行（半截）：exit 5，不插入', () => {
  const dir = caseDir('n7');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    const count = Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n);
    db.db.exec('DELETE FROM work_ledger_meta');

    const error = bootErrorOf(() => runBoot(db, dir));
    assert.equal(error.exitCode, 5);
    assert.match(error.message, /半截迁移|没有 id = 1 的行/);
    assert.equal(readLedgerMeta(db.db), null);
    assert.equal(Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n), count, '不补插，也不 DROP');
  } finally {
    db.close();
  }
});

test('N7b 表在、无 meta、但旧三表 0 行：按空库首启补上 meta（不是半截）', () => {
  const dir = caseDir('n7b');
  const db = openBot(dir);
  try {
    // 等价于「上次启动只把 DDL 写完了」：表在、旧三表空、没有 meta 行。
    db.db.exec('BEGIN IMMEDIATE');
    createWorkItemsSchema(db.db);
    db.db.exec('COMMIT');
    assert.equal(readLedgerMeta(db.db), null);

    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] 旧三表无行；已写空 work_items');
    assert.equal(readLedgerMeta(db.db)?.phase, 'backfilled');
    assert.equal(readLedgerMeta(db.db)?.migratedAt, NOW);
    // 没有备份产物：这条路不备份。
    assert.deepEqual(backupFiles(dir), []);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- cleaned / ALTER
test('phase=cleaned 且旧三表已 DROP：直接跳过，不把空表建回来', () => {
  const dir = caseDir('cleaned');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    // 模拟 --cleanup（步骤 7）：DROP 旧三表 + phase='cleaned'。
    for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) db.db.exec(`DROP TABLE ${table}`);
    db.db.exec("UPDATE work_ledger_meta SET phase = 'cleaned' WHERE id = 1");

    const lines = runBoot(db, dir);
    assertLogged(lines, '[c1f2] phase=cleaned；步骤 7 已完成；不补插');
    for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
      assert.equal(tableExists(db.db, table), false, `${table} 不该被建回来`);
    }
    // 第二次也一样（幂等）。
    assertLogged(runBoot(db, dir), 'phase=cleaned');
    // 重启：`new BotDb()` 会再跑一次 `migrate()`。步骤 7 之后那三张表不能再被建回来（工单 D）。
    const reopened = new BotDb(path.join(dir, 'bot.db'));
    try {
      for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
        assert.equal(tableExists(reopened.db, table), false, `重启时 ${table} 不该被建回来`);
      }
      // 读全走 `work_items`：回填过的行还在看板上（否则清理完的第一次重启就像丢了历史）。
      assert.ok(reopened.listTasks({ limit: 10 }).length > 0, '清理后看板仍读得到回填的行');
      // seedLegacy 铺了两条运行（一条正常、一条 `skipped`）：跳过的行也在看板上，只是状态不同。
      assert.equal(reopened.listScheduledTaskRuns({ limit: 10 }).length, 2, '定时运行也一样');
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
  }
});

test('按旧 DDL apply 过的副本（缺五列）：跳过路径把五列 ALTER 回来，且不碰数据', () => {
  const dir = caseDir('alter');
  const db = openBot(dir);
  try {
    // 一个 phase=backfilled、旧三表 0 行的库：等价于「用旧 DDL apply 过、之后没再迁移」。
    db.db.exec('BEGIN IMMEDIATE');
    createWorkItemsSchema(db.db);
    db.db.exec('COMMIT');
    db.db
      .prepare(
        "INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at) VALUES (1, 'backfilled', 0, 0, 0, ?)",
      )
      .run(NOW);
    db.db.exec('DROP INDEX IF EXISTS idx_work_items_routine_slot');
    for (const column of ['failure_reason', 'resume_round', 'scheduled_at', 'skip_reason', 'woken_at']) {
      db.db.exec(`ALTER TABLE work_items DROP COLUMN ${column}`);
    }
    const columnsOf = (): string[] =>
      rows(db.db, 'PRAGMA table_info(work_items)').map((row) => String(row.name));
    assert.equal(columnsOf().includes('resume_round'), false);

    const lines = runBoot(db, dir);
    assertLogged(lines, '跳过补插');
    const columns = columnsOf();
    for (const column of ['failure_reason', 'resume_round', 'scheduled_at', 'skip_reason', 'woken_at']) {
      assert.ok(columns.includes(column), `缺列 ${column}：${columns.join(', ')}`);
    }
    assert.equal(Number(one(db.db, 'SELECT COUNT(*) AS n FROM work_items')?.n), 0, '只补 schema，不写行');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- 步骤 5 的五列对账

test('verifyWorkItems：五列与源行不一致就判失败（步骤 5 → exit 4），不是只进报告', () => {
  const dir = caseDir('verify');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    // 回填之后的正常状态必须是通过的（否则下面的失败断言没有意义）。
    const good = verifyWorkItems(db.db);
    assert.equal(good.ok, true, good.problems.map((problem) => problem.message).join('；'));

    // D146 的一列被写掉：`claimTaskContinue` 会把轮次从 0 再计。
    db.db.exec("UPDATE work_items SET resume_round = 0 WHERE id = 'tl'");
    const missingRound = verifyWorkItems(db.db);
    assert.equal(missingRound.ok, false);
    const roundProblem = missingRound.problems.find((problem) => problem.code === 'five-column');
    assert.ok(roundProblem != null, `没有 five-column：${missingRound.problems.map((item) => item.code).join(', ')}`);
    assert.ok(roundProblem.ids.includes('tl'), roundProblem.message);
    assert.match(roundProblem.message, /resume_round/);

    // D151 的槽位被写掉：同一槽位会重跑。
    db.db.exec("UPDATE work_items SET resume_round = 2 WHERE id = 'tl'");
    db.db.exec("UPDATE work_items SET scheduled_at = NULL WHERE id = 'sr1'");
    const missingSlot = verifyWorkItems(db.db);
    assert.equal(missingSlot.ok, false);
    const slotProblem = missingSlot.problems.find((problem) => problem.code === 'five-column');
    assert.ok(slotProblem != null);
    assert.match(slotProblem.message, /scheduled_at/);
    assert.ok(slotProblem.ids.includes('sr1'));
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- 旧 DDL 的六值 CHECK

test('旧 DDL（status 六值 CHECK）：启动不重建表，但日志必须写明（不许静默坏在下次写入）', () => {
  const dir = caseDir('stale-check');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    // 「用旧代码 apply 过」的形状：phase=backfilled、行数指纹对得上，只是 CHECK 少一个 skipped。
    db.db.exec('BEGIN IMMEDIATE');
    createWorkItemsSchema(db.db);
    db.db.exec('COMMIT');
    useSixValueStatusCheck(db.db);
    db.db
      .prepare(
        "INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at) VALUES (1, 'backfilled', 2, 1, 2, ?)",
      )
      .run(NOW);

    const lines = runBoot(db, dir);
    // 行为不变：水线干净就是跳过，不在这里做表重建。
    assertLogged(lines, '跳过补插');
    assert.equal(staleStatusCheckOf(db.db) != null, true, '启动路径不许偷偷重建表');
    // 但要说话：否则第一次写 skipped 行时才炸在 `CHECK constraint failed` 上，没人知道是表旧。
    assertLogged(lines, 'work_items 是旧 DDL');
    assertLogged(lines, 'DROP TABLE work_items; DROP TABLE work_ledger_meta;');
    assert.equal(readLedgerMeta(db.db)?.phase, 'backfilled', '跳过路径不写库');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- 步骤 5：skipped 与 skip_reason

test('verifyWorkItems：status 与 skip_reason 不自洽只进报告，不挡步骤 5', () => {
  const dir = caseDir('skip-reason');
  const db = openBot(dir);
  try {
    insert(db.db, 'scheduled_tasks', planRow());
    const runOf = (id: string, slot: number, overrides: Row) =>
      insert(
        db.db,
        'scheduled_task_runs',
        runRow({
          id,
          scheduled_at: slot,
          started_at: slot,
          completed_at: slot,
          notified_at: null,
          worker_conversation_id: null,
          runtime_task_id: null,
          turns: null,
          cost: null,
          result: '',
          ...overrides,
        }),
      );
    // 写口产生的形状：skipped 必然带原因（scheduler.ts:672-702 / :890-912）。
    runOf('sr_ok', T0 + 100_000, { status: 'skipped', skip_reason: 'overlap' });
    // 手造 / 未知原因：skipped 但没原因（映射层按 NULL 落列），UI 落到「这次跳过」。
    runOf('sr_no_reason', T0 + 200_000, { status: 'skipped', skip_reason: null });
    // 反方向：不是 skipped 却带了原因（只有手改才会出现）。
    runOf('sr_extra_reason', T0 + 300_000, { status: 'completed', skip_reason: 'overlap' });
    // 两值之外的脏值：两侧都归一成 NULL，不算不自洽（与 toScheduledTaskRun() 同一个口径）。
    runOf('sr_weird', T0 + 400_000, { status: 'failed', skip_reason: 'weird' });
    writeRuntimeDb(dir);
    runBoot(db, dir);

    const result = verifyWorkItems(db.db);
    // 只报告：`ok` 仍然是 true，步骤 5 不会被它挡住（否则又给切换日加了一个阻塞点）。
    assert.equal(result.ok, true, result.problems.map((problem) => problem.message).join('；'));
    assert.deepEqual(
      result.report.skipReasonInconsistent.map((row) => `${row.id}:${row.problem}`),
      ['sr_no_reason:skipped-without-reason', 'sr_extra_reason:reason-without-skipped'],
    );
    assert.ok(
      result.report.notes.some((note) => note.includes('status 与 skip_reason 不自洽')),
      result.report.notes.join('\n'),
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- S7：启动时的自动步骤 7

const { LEGACY_CLEANUP_SOAK_MS } = await import('../src/runtime/work-items-boot.js');
const { ensureBackup } = await import('../src/cli/work-items-migrate.js');
const { schemaShape } = await import('./helpers/db-schema.js');
const LEGACY = ['tasks', 'subagent_runs', 'scheduled_task_runs'] as const;

/** 记下每次调用的 reuse，其余交给真的 `ensureBackup`（VACUUM INTO + integrity_check，写在临时数据目录里）。 */
function recordingBackup(calls: boolean[]) {
  return (dataDir: string, now: () => number, reuse: boolean) => {
    calls.push(reuse);
    return ensureBackup(dataDir, now, reuse);
  };
}

test('S7-1 老布局升级演练：回填 → 满 7 天的那次启动先备份再删旧三表 → 结构与新装逐表一致', () => {
  const dir = caseDir('s7-rehearse');
  const db = openBot(dir);
  const calls: boolean[] = [];
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    // 第一次启动：切换日，回填。同一次启动**不**做步骤 7（刚回填，在 soak 里）。
    const first = runBoot(db, dir, { cleanupLegacy: true, backup: recordingBackup(calls) });
    assertLogged(first, '步骤 6 已提交');
    assert.equal(readLedgerMeta(db.db)?.phase, 'backfilled');
    assert.deepEqual(calls, [true], '回填前一次备份（可沿用）');
    const listed = db.listTasks({ limit: 10 }).length;
    assert.ok(listed > 0);

    // 第二次启动：还在 soak 里 → 不删、不备份。
    const soaking = runBoot(db, dir, { cleanupLegacy: true, now: NOW + 60_000, backup: recordingBackup(calls) });
    assertLogged(soaking, '未做步骤 7：回填才 0 天');
    for (const table of LEGACY) assert.equal(tableExists(db.db, table), true);
    assert.deepEqual(calls, [true]);

    // 第三次启动：满 7 天。备份必须是**新做**的一套（reuse=false），然后 DROP + phase=cleaned。
    const later = NOW + LEGACY_CLEANUP_SOAK_MS + 1;
    const cleaned = runBoot(db, dir, { cleanupLegacy: true, now: later, backup: recordingBackup(calls) });
    assertLogged(cleaned, '步骤 7 完成');
    assert.deepEqual(calls, [true, false]);
    assert.equal(readLedgerMeta(db.db)?.phase, 'cleaned');
    for (const table of LEGACY) assert.equal(tableExists(db.db, table), false, `${table} 应已 DROP`);
    assert.equal(db.listTasks({ limit: 10 }).length, listed, '看板读的是 work_items：删旧表不丢行');
  } finally {
    db.close();
  }

  // 重开：老实例不会把旧表建回来，且结构与一个新装的库逐表一致（升级与新装收敛到同一个形状）。
  const upgraded = new BotDb(path.join(dir, 'bot.db'));
  const freshDir = caseDir('s7-fresh');
  const fresh = new BotDb(path.join(freshDir, 'bot.db'));
  try {
    runBoot(fresh, freshDir, { cleanupLegacy: true });
    assertLogged(runBoot(upgraded, dir, { cleanupLegacy: true, now: NOW + LEGACY_CLEANUP_SOAK_MS + 2 }), 'phase=cleaned');
    assert.deepEqual(schemaShape(upgraded.db), schemaShape(fresh.db));
    const version = (handle: BotDb) => Number((one(handle.db, 'PRAGMA user_version') as { user_version: number }).user_version);
    assert.equal(version(upgraded), version(fresh));
  } finally {
    upgraded.close();
    fresh.close();
  }
});

test('S7-2 备份失败：不删旧三表、phase 仍是 backfilled、启动不中止', () => {
  const dir = caseDir('s7-backup-fail');
  const db = openBot(dir);
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    const lines = runBoot(db, dir, {
      cleanupLegacy: true,
      now: NOW + LEGACY_CLEANUP_SOAK_MS + 1,
      backup: () => {
        throw new Error('disk full');
      },
    });
    assertLogged(lines, '未做步骤 7：备份失败（disk full）');
    assert.equal(readLedgerMeta(db.db)?.phase, 'backfilled');
    for (const table of LEGACY) assert.equal(tableExists(db.db, table), true);
  } finally {
    db.close();
  }
});

test('S7-3 旧三表有不在账本里的行（D214 裁剪缺口）：不自动放行，给出手动命令', () => {
  const dir = caseDir('s7-gap');
  const db = openBot(dir);
  const calls: boolean[] = [];
  try {
    seedLegacy(db);
    writeRuntimeDb(dir);
    runBoot(db, dir);
    // 账本里少一行（= 被保留期裁掉的那种），旧表那一行还在。
    db.db.exec("DELETE FROM work_items WHERE id = 'tl'");
    const lines = runBoot(db, dir, {
      cleanupLegacy: true,
      now: NOW + LEGACY_CLEANUP_SOAK_MS + 1,
      backup: recordingBackup(calls),
    });
    assertLogged(lines, '未做步骤 7');
    assertLogged(lines, '--cleanup --allow-pruned-source=1');
    assert.deepEqual(calls, [], '闸没过就不备份');
    for (const table of LEGACY) assert.equal(tableExists(db.db, table), true);
  } finally {
    db.close();
  }
});

test('S7-4 老布局、旧三表 0 行：没有回填可回滚，同一次启动就做步骤 7（先备份）', () => {
  const dir = caseDir('s7-empty');
  const db = openBot(dir);
  const calls: boolean[] = [];
  try {
    const lines = runBoot(db, dir, { cleanupLegacy: true, backup: recordingBackup(calls) });
    assertLogged(lines, '旧三表无行');
    assertLogged(lines, '步骤 7 完成');
    assert.deepEqual(calls, [false]);
    assert.equal(readLedgerMeta(db.db)?.phase, 'cleaned');
    for (const table of LEGACY) assert.equal(tableExists(db.db, table), false);
  } finally {
    db.close();
  }
});
