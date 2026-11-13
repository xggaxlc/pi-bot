/**
 * C1-f 后段：迁移 CLI（`src/cli/work-items-migrate.ts` + `scripts/migrate-work-items.ts`）。
 *
 * 规格 `docs/archive/refactor/01-spec-workitems-migration.md` §3 步骤 1–7 / §7 #8；退出码矩阵见脚本头注释与
 * `docs/archive/refactor/c1f-drill-runbook.md`。每个用例一个 `mkdtemp` 数据目录，夹具由 `BotDb` 建表后手写 INSERT。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 默认（`--dry-run`） | 退出 0，`bot.db` 一个字节不变，没有 `work_items` |
 * | 2 | `--apply` | 退出 0，行数/phase 对，脚本进程真退出 0 |
 * | 3 | 有在途工作（`runtime.db` 里 `running`） | 退出 3，`bot.db` 不变 |
 * | 4 | `runtime.db` 缺失 / 0 字节 | 退出 3（`blocked=false` 不算过） |
 * | 5 | 对账不符（`work_items` 多一行） | `--apply` / `--verify-only` 都退出 4，整次 ROLLBACK |
 * | 6 | 生产 / dev / 演练金样本目录 | 退出 2，且不碰文件 |
 * | 7 | `--cleanup` 时源表有比 `migrated_at` 新的行 | 退出 6；`--allow-newer-source` 才过 |
 * | 8 | `--cleanup` 成功 + 二次幂等 | 旧三表没了，`scheduled_tasks`/`approvals`/`audit` 还在，两条都退出 0 |
 * | 9 | `phase='backfilled'` 后源表新增 2 行再 `--apply` | 只补插 2 行、已有行 `updated_at` 不动、`migrated_at` 刷新 |
 * | 10 | `--dry-run` 的步骤 5 摘要（G-43） | 四组数 / depth / 索引 / 源表行数一行一组，可 `grep rehearse:`；差额给名单 |
 * | 11 | `--verify-only` 的步骤 5 摘要（G-43） | 同样打四组数；无差额写「差额 0」 |
 * | 12 | 源行 status 越界（G-42） | 单独文案（数据问题，不是脚本错误）+ 行 id 与值，退出 5 且 ROLLBACK |
 * | 13 | 新行闸提示分两种（G-41） | 行数变了才建议 `--apply`；只 UPDATE 过的行要人确认后 `--allow-newer-source` |
 * | 14 | 库里 `work_items` 是旧 DDL（六值 `CHECK`） | 干跑就拒绝（`stale-status-check`，exit 5），不重建表、`bot.db` 不变 |
 * | 15 | `--apply` 之后往 `work_items` 插「切换后新增」的行再 `--cleanup`（G-54） | 前置过，走到备份 + DROP；`--verify-only` 同一条行仍然 exit 4（双向比未变） |
 * | 16 | 源表有行在 `work_items` 里找不到（真漏迁） | `--cleanup` 仍然 exit 6，不 DROP |
 * | 17 | 观察期对**旧行**点「继续」（`failed→running` + `resume_round+1`，G-57） | `--cleanup` 前置仍过（exit 0），日志写「跳过 N 行」 |
 * | 18 | 观察期旧定时任务写槽位（`scheduled_at` / `skip_reason` / `woken_at`，G-57） | 前置仍过（exit 0）：不比定时槽位列 |
 * | 19 | `work_items` 那侧的 status 在切换后变过（旧 ⑰ 的期望已翻转） | 不比 status：exit 0 |
 * | 20 | 同一个 id 在 `work_items` 里挂了**另一个 kind** | 仍然 exit 6：存在性按 `(id, kind)` 两个键 |
 * | 21 | 新行的 `created_at` 落在 `migrated_at` 水线之下 | migrated 子集按 id 认，仍然 `--cleanup` 通过 |
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录，在 `src/config.ts` 读 `PATHS` 之前就位。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-cli-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { openLegacyBotDb, seedLegacyBoardTables } = await import('./helpers/legacy-bot-db.js');
const { MIGRATE_EXIT, newerSourceHint, refuseKnownDataDir, runMigrate } = await import('../src/cli/work-items-migrate.js');
const { rehearseDiffLine } = await import('../src/runtime/work-items-rehearse.js');
const { createWorkItemsSchema, staleStatusCheckOf } = await import('../src/runtime/work-items-write.js');
const { useSixValueStatusCheck } = await import('./helpers/workitems-old-check.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = 1_700_000_000_000;

type Row = Record<string, string | number | null>;

function insert(db: DatabaseSync, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...(columns.map((column) => row[column]) as (string | number | null)[]),
  );
}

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

function runRow(overrides: Row = {}): Row {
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

/** `runtime.db` 的最小形状：迁移只查 `tasks.status`。`inFlight` 为真就塞一行 `running`。 */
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

/** 一份能直接迁移的数据目录：父工单 + 子工单 + 分身 + 计划与运行。 */
function makeDataDir(name: string, options: { inFlight?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(data, `${name}-`));
  const db = openLegacyBotDb(path.join(dir, 'bot.db'));
  try {
    insert(db.db, 'tasks', taskRow());
    insert(
      db.db,
      'tasks',
      taskRow({
        id: 'tc',
        title: '子工单',
        from_bot_id: 'pi-bot-2',
        from_conversation_id: '3001',
        to_bot_id: 'pi-bot-3',
        conversation_id: '2726',
        task_conversation_id: '3002',
        runtime_task_id: 'rt-2',
        depth: 2,
        status: 'running',
        updated_at: T0 + 70_000,
        completed_at: null,
        result: '',
        turns: null,
        cost: null,
      }),
    );
    insert(db.db, 'subagent_runs', subagentRow());
    insert(db.db, 'scheduled_tasks', planRow());
    insert(db.db, 'scheduled_task_runs', runRow());
  } finally {
    db.close();
  }
  writeRuntimeDb(dir, options);
  return dir;
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * G-43 摘要的形状：1 组重复会话（5000 上两张）+ 1 条「会话 = DM」+ 1 条候选父恰好 1 + 1 条候选父 ≥ 2。
 * 四组数因此是 groups=1 rows=2 / parent-candidates-one=1 / dm-session=1 / parent-candidates-many=1。
 */
function makeRehearseDataDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(data, `${name}-`));
  const db = openLegacyBotDb(path.join(dir, 'bot.db'));
  try {
    // 同一组重复会话：两张工单共用 5000
    insert(db.db, 'tasks', taskRow({ id: 'ta', from_conversation_id: '900', conversation_id: '100', task_conversation_id: '5000', runtime_task_id: 'rt-ta' }));
    insert(db.db, 'tasks', taskRow({ id: 'tb', from_conversation_id: '900', conversation_id: '101', task_conversation_id: '5000', runtime_task_id: 'rt-tb', updated_at: T0 + 1000 }));
    // 执行会话 = 执行者 DM
    insert(db.db, 'tasks', taskRow({ id: 'tm', from_conversation_id: '900', conversation_id: '6000', task_conversation_id: '6000', runtime_task_id: 'rt-tm' }));
    // 候选父恰好 1：唯一候选是上面那张「会话 = DM」的行
    insert(db.db, 'tasks', taskRow({ id: 'tc1', status: 'failed', from_bot_id: 'pi-bot-2', from_conversation_id: '6000', to_bot_id: 'pi-bot-3', conversation_id: '300', task_conversation_id: '7000', runtime_task_id: 'rt-tc1' }));
    // 候选父 ≥ 2：来源会话 5000 上有两张工单
    insert(db.db, 'tasks', taskRow({ id: 'tc2', from_bot_id: 'pi-bot-2', from_conversation_id: '5000', to_bot_id: 'pi-bot-3', conversation_id: '301', task_conversation_id: '7001', runtime_task_id: 'rt-tc2' }));
    insert(db.db, 'subagent_runs', subagentRow());
    insert(db.db, 'scheduled_tasks', planRow());
    insert(db.db, 'scheduled_task_runs', runRow());
  } finally {
    db.close();
  }
  writeRuntimeDb(dir);
  return dir;
}

function tables(dir: string): string[] {
  const db = new DatabaseSync(path.join(dir, 'bot.db'), { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY 1").all() as { name: string }[]).map(
      (row) => row.name,
    );
  } finally {
    db.close();
  }
}

function query<T>(dir: string, sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(path.join(dir, 'bot.db'), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function exec(dir: string, sql: string, ...params: (string | number)[]): void {
  const db = new DatabaseSync(path.join(dir, 'bot.db'));
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function run(dir: string, mode: Parameters<typeof runMigrate>[0]['mode'], extra: Record<string, unknown> = {}) {
  return runMigrate({ dataDir: dir, mode, ...extra });
}

/** 日志里要能直接读出来的一句话（PM 要求补插必须写明行数）。 */
function logged(outcome: { messages: string[] }, needle: string): string {
  const line = outcome.messages.find((message) => message.includes(needle));
  assert.ok(line != null, `日志里没有「${needle}」：\n${outcome.messages.join('\n')}`);
  return line;
}

function insertRow(dir: string, table: string, row: Row): void {
  const db = new DatabaseSync(path.join(dir, 'bot.db'));
  try {
    insert(db, table, row);
  } finally {
    db.close();
  }
}

test('① 默认只报告：退出 0，bot.db 一个字节不变，没有 work_items', () => {
  const dir = makeDataDir('dry');
  const before = sha256(path.join(dir, 'bot.db'));
  const outcome = run(dir, 'report');

  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));
  assert.equal(outcome.stoppedAt, 'done');
  assert.equal(sha256(path.join(dir, 'bot.db')), before, 'dry-run 动了 bot.db');
  assert.deepEqual(
    tables(dir).filter((name) => name === 'work_items' || name === 'work_ledger_meta'),
    [],
    'dry-run 之后留下了新表',
  );
  // 报告的是「如果真的提交会写几行」，不是已提交的行数
  assert.equal(outcome.inserted, 4);
  logged(outcome, '本次补插 4 行');
  logged(outcome, 'ROLLBACK');
  assert.equal(query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM tasks')[0].n, 2);
});

test('② --apply：退出 0 且落库；scripts/migrate-work-items.ts 进程也真退出 0', () => {
  const dir = makeDataDir('apply');
  const outcome = run(dir, 'apply');

  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));
  assert.equal(outcome.stoppedAt, 'done');
  assert.equal(outcome.inserted, 4);
  assert.equal(query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM work_items')[0].n, 4);
  assert.equal(query<{ phase: string }>(dir, 'SELECT phase FROM work_ledger_meta')[0].phase, 'backfilled');  // 步骤 2 的产物与打印：bot.db + runtime.db 各一份
  assert.ok(outcome.backup != null);
  assert.equal(outcome.backup.files.length, 2);
  for (const file of outcome.backup.files) {
    assert.ok(fs.existsSync(file.file), `备份文件不在：${file.file}`);
    logged(outcome, path.basename(file.file));
  }
  // 旧三表一行没动
  assert.equal(query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM scheduled_task_runs')[0].n, 1);

  // 端到端：脚本自己 `process.exit`
  const spawned = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(REPO_ROOT, 'scripts', 'migrate-work-items.ts'), '--verify-only'],
    { cwd: REPO_ROOT, env: { ...process.env, PI_BOT_DATA: dir }, encoding: 'utf8' },
  );
  assert.equal(spawned.status, 0, `${spawned.stdout}\n${spawned.stderr}`);
  assert.match(spawned.stdout, /退出码 0/);
  // G-43：进程的 stdout 里直接能 grep 到步骤 5 摘要（行首就是 `rehearse:`）
  assert.match(spawned.stdout, /^rehearse: dup-conversations /m);
});

test('③ 有在途工作：退出 3，0 变更', () => {
  const dir = makeDataDir('inflight', { inFlight: true });
  const before = sha256(path.join(dir, 'bot.db'));
  const outcome = run(dir, 'apply');

  assert.equal(outcome.exitCode, MIGRATE_EXIT.inFlight, outcome.messages.join('\n'));
  assert.equal(outcome.stoppedAt, 'in-flight');
  assert.equal(sha256(path.join(dir, 'bot.db')), before, '在途时还写了 bot.db');
  assert.deepEqual(tables(dir).filter((name) => name === 'work_items'), []);
  assert.ok(outcome.messages.some((line) => line.includes('running')), '在途清单里没写出那一行');
});

test('④ runtime.db 缺失 / 0 字节：一律中止（blocked=false 不算过）', () => {
  const dir = makeDataDir('no-runtime');
  const before = sha256(path.join(dir, 'bot.db'));

  fs.rmSync(path.join(dir, 'runtime.db'));
  const missing = run(dir, 'report');
  assert.equal(missing.exitCode, MIGRATE_EXIT.inFlight, missing.messages.join('\n'));
  assert.equal(missing.stoppedAt, 'in-flight');
  logged(missing, 'runtime.db 不存在');

  fs.writeFileSync(path.join(dir, 'runtime.db'), '');
  const empty = run(dir, 'report');
  assert.equal(empty.exitCode, MIGRATE_EXIT.inFlight, empty.messages.join('\n'));
  assert.equal(empty.stoppedAt, 'in-flight');
  logged(empty, '读 runtime.db 失败');

  assert.equal(sha256(path.join(dir, 'bot.db')), before, '中止之后 bot.db 变了');
  assert.deepEqual(tables(dir).filter((name) => name === 'work_items'), []);
});

test('⑤ 对账不符（一行只在新表）：--apply / --verify-only 都退出 4', () => {
  const dir = makeDataDir('mismatch');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  exec(
    dir,
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES ('tghost', 'assignment', 'pi-bot-2', 'pi-bot-2', 'completed', '幽灵', ?, ?)`,
    T0,
    T0,
  );
  const count = query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM work_items')[0].n;

  const applied = run(dir, 'apply');
  assert.equal(applied.exitCode, MIGRATE_EXIT.verifyFailed, applied.messages.join('\n'));
  assert.equal(applied.stoppedAt, 'verify');
  assert.ok(applied.messages.some((line) => line.includes('tghost')), '没报出不一致的 id');
  assert.equal(
    query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM work_items')[0].n,
    count,
    '对账不符还写了行',
  );

  const verified = run(dir, 'verify-only');
  assert.equal(verified.exitCode, MIGRATE_EXIT.verifyFailed, verified.messages.join('\n'));
  assert.ok(verified.verify != null && !verified.verify.ok);
  assert.ok(verified.verify.problems.some((problem) => problem.code === 'id-set'));
});

test('⑥ 拒绝生产 / dev / 演练金样本目录：退出 2，且不碰文件', () => {
  // 三个路径各一条：前两个只问判定函数（不能让一个回归真的打开 dev 目录）
  assert.ok(refuseKnownDataDir('/home/user/.pi-bot') != null, '生产目录没被拒绝');
  assert.ok(refuseKnownDataDir('/home/user/pi-bot-dev-data') != null, 'dev 数据目录没被拒绝');
  // 本机额外登记的目录走环境变量，仓库里不写真实路径
  const prevRefuse = process.env.PI_BOT_MIGRATE_REFUSE_DIRS;
  process.env.PI_BOT_MIGRATE_REFUSE_DIRS = ['/srv/example/data', '/srv/example/other'].join(path.delimiter);
  try {
    assert.ok(refuseKnownDataDir('/srv/example/other') != null, '环境变量登记的目录没被拒绝');
    assert.equal(refuseKnownDataDir('/srv/example/scratch'), null, '没登记的目录被误拒');
  } finally {
    if (prevRefuse === undefined) delete process.env.PI_BOT_MIGRATE_REFUSE_DIRS;
    else process.env.PI_BOT_MIGRATE_REFUSE_DIRS = prevRefuse;
  }
  // 第三条走完整 CLI：名字里带 pi-bot-rehearse-data 的目录，内容由本用例自己造
  const rehearse = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-rehearse-data-'));
  const botDb = path.join(rehearse, 'bot.db');
  fs.writeFileSync(botDb, 'not-a-database');
  const refused = run(rehearse, 'cleanup');
  assert.equal(refused.exitCode, MIGRATE_EXIT.invalid, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'dir-guard');
  assert.equal(fs.readFileSync(botDb, 'utf8'), 'not-a-database', '被拒绝的目录还是被打开了');

  // `~/.pi-bot` 这条规则对任何用户都成立：拿一个同名临时目录证明它挡住的是路径，不是某个绝对路径
  const homeLike = fs.mkdtempSync(path.join(os.tmpdir(), 'home-like-'));
  const dotPiBot = path.join(homeLike, '.pi-bot');
  fs.mkdirSync(dotPiBot);
  fs.writeFileSync(path.join(dotPiBot, 'bot.db'), 'not-a-database');
  assert.ok(refuseKnownDataDir(dotPiBot) != null, '~/.pi-bot 形状的路径没被拒绝');
  assert.equal(run(dotPiBot, 'apply').exitCode, MIGRATE_EXIT.invalid);
  assert.equal(fs.readFileSync(path.join(dotPiBot, 'bot.db'), 'utf8'), 'not-a-database');

  // 显式开关只跳过这一道：之后的判断照跑（空文件打不开 → 非 0，且不是 0/2）
  const bypass = run(rehearse, 'report', { allowRefusedDataDir: true });
  assert.ok(bypass.exitCode !== MIGRATE_EXIT.ok, bypass.messages.join('\n'));
  logged(bypass, '--i-know-what-im-doing');
});

test('⑦ --cleanup：源表有晚于 migrated_at 的行就拒绝（6），--allow-newer-source 才过', () => {
  const dir = makeDataDir('cleanup-gate');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const migratedAt = query<{ migrated_at: number }>(dir, 'SELECT migrated_at FROM work_ledger_meta')[0].migrated_at;
  // 只改行内容、不动 id / status / 行数：步骤 5 看不出来，靠新行闸拦
  exec(dir, 'UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?', '回滚后改过', migratedAt + 5000, 'tp');

  const refused = run(dir, 'cleanup');
  assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'cleanup-gate');
  logged(refused, '源表有晚于');
  // G-41：只 UPDATE 过、行数没变 —— `--apply` 只会补插 0 行、`migrated_at` 不刷新，提示必须换一种
  logged(refused, '源表被改过但行数无变化');
  assert.ok(
    refused.messages.some((line) => line.includes('--allow-newer-source')),
    `没给出人工确认后的做法：\n${refused.messages.join('\n')}`,
  );
  assert.ok(
    !refused.messages.some((line) => line.includes('只补插这些行')),
    '行数没变还在建议先 --apply（会空转）',
  );
  assert.ok(tables(dir).includes('tasks'), '被拒绝还删了表');

  const allowed = run(dir, 'cleanup', { allowNewerSource: true });
  assert.equal(allowed.exitCode, MIGRATE_EXIT.ok, allowed.messages.join('\n'));
  assert.ok(!tables(dir).includes('tasks'));
});

test('⑧ --cleanup 成功 + 二次幂等', () => {
  const dir = makeDataDir('cleanup');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);

  const first = run(dir, 'cleanup');
  assert.equal(first.exitCode, MIGRATE_EXIT.ok, first.messages.join('\n'));
  assert.equal(first.stoppedAt, 'done');
  // 步骤 7 不可回滚：不复用旧一套备份
  assert.ok(first.backup != null && !first.backup.reused, 'cleanup 沿用了旧备份');

  const names = tables(dir);
  for (const gone of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.ok(!names.includes(gone), `${gone} 还在`);
  }
  for (const kept of ['scheduled_tasks', 'approvals', 'audit', 'work_items']) {
    assert.ok(names.includes(kept), `${kept} 被删了`);
  }
  assert.equal(query<{ phase: string }>(dir, 'SELECT phase FROM work_ledger_meta')[0].phase, 'cleaned');

  const second = run(dir, 'cleanup');
  assert.equal(second.exitCode, MIGRATE_EXIT.ok, second.messages.join('\n'));
  logged(second, '无需变更');
});

test('⑨ phase=backfilled 之后源表新增 2 行：只补插 2 行，已有行 updated_at 不动', () => {
  const dir = makeDataDir('backfill');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const before = query<{ id: string; updated_at: number }>(dir, 'SELECT id, updated_at FROM work_items ORDER BY id');
  const migratedAt = query<{ migrated_at: number }>(dir, 'SELECT migrated_at FROM work_ledger_meta')[0].migrated_at;

  for (const [index, id] of ['tnew1', 'tnew2'].entries()) {
    insertRow(
      dir,
      'tasks',
      taskRow({
        id,
        title: `回滚后新增 ${id}`,
        conversation_id: `299${index}`,
        task_conversation_id: `399${index}`,
        runtime_task_id: `rt-${id}`,
        created_at: migratedAt + 1000 + index,
        updated_at: migratedAt + 1000 + index,
      }),
    );
  }

  const outcome = run(dir, 'apply');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));
  assert.equal(outcome.inserted, 2);
  logged(outcome, '本次补插 2 行');

  const after = query<{ id: string; updated_at: number }>(dir, 'SELECT id, updated_at FROM work_items ORDER BY id');
  assert.equal(after.length, before.length + 2);
  for (const row of before) {
    const found = after.find((candidate) => candidate.id === row.id);
    assert.ok(found != null, `${row.id} 不见了`);
    assert.equal(found.updated_at, row.updated_at, `${row.id} 的 updated_at 被覆盖了`);
  }

  const meta = query<{ migrated_at: number; tasks_n: number }>(dir, 'SELECT migrated_at, tasks_n FROM work_ledger_meta')[0];
  assert.equal(meta.tasks_n, 4, '补插之后 tasks_n 没跟上');
  assert.ok(meta.migrated_at > migratedAt, '补插之后 migrated_at 没刷新');
  assert.ok(meta.migrated_at >= migratedAt + 1001, 'migrated_at 要盖过最新源行');

  // 补插把水线推到了最新源行，cleanup 的新行闸因此放行
  assert.equal(run(dir, 'cleanup').exitCode, MIGRATE_EXIT.ok);
});

test('⑩ --dry-run 打步骤 5 摘要：四组数一行一组，可 grep', () => {
  const dir = makeRehearseDataDir('rehearse-dry');
  const outcome = run(dir, 'report');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));

  // 四组数：金样本是 9 组 / 63 行、62、66、105，这里每样造了一条
  logged(outcome, 'rehearse: dup-conversations groups=1 rows=2');
  logged(outcome, 'rehearse: parent-candidates-one rows=1');
  logged(outcome, 'rehearse: dm-session rows=1');
  logged(outcome, 'rehearse: parent-candidates-many rows=1');
  // depth 分布 / work_items 索引数 / 源表三项行数
  logged(outcome, 'rehearse: tasks-depth depth1=5');
  logged(outcome, 'rehearse: work-items-indexes n=10');
  logged(outcome, 'rehearse: source-rows tasks=5 subagent_runs=1 scheduled_task_runs=1');
  // 行首就是 `rehearse:`：切换日 `grep -E '^rehearse:'` 能直接用
  assert.ok(
    outcome.messages.some((line) => line.startsWith('rehearse: dup-conversations ')),
    '摘要行没有从行首开始，grep 会对不上',
  );
  // 差额不为 0 时逐条名单（id + 差额原因）
  assert.ok(
    outcome.messages.some((line) => line.startsWith('rehearse: diff dm-session 差额 ')),
    `没有差额那一行：\n${outcome.messages.join('\n')}`,
  );
  logged(outcome, '- tm 执行会话 = 执行者 DM');
  logged(outcome, '- tc2 来源会话 5000 上有 2 张工单');
  // dry-run 仍然没写库
  assert.deepEqual(tables(dir).filter((name) => name === 'work_items'), []);
});

test('⑪ --verify-only 也打步骤 5 摘要；无差额写「差额 0」', () => {
  const dir = makeRehearseDataDir('rehearse-verify');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const outcome = run(dir, 'verify-only');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));

  logged(outcome, 'rehearse: dup-conversations groups=1 rows=2');
  logged(outcome, 'rehearse: parent-candidates-one rows=1');
  logged(outcome, 'rehearse: dm-session rows=1');
  logged(outcome, 'rehearse: parent-candidates-many rows=1');
  // 已经 --apply 过：索引数是 DDL 建的那 10 条（不含 TEXT 主键的 autoindex）
  logged(outcome, 'rehearse: work-items-indexes n=10');

  // 「差额 0」：库里凑不出 9/63/62/66/105，用纯函数验这一支
  assert.equal(
    rehearseDiffLine({ key: 'dm-session', values: [{ key: 'rows', value: 66 }], baseline: [{ key: 'rows', value: 66 }], rows: [] }),
    'rehearse: diff dm-session 差额 0（金样本 rows=66）',
  );
});

test('⑫ 源行 status 越界：单独文案（数据问题）+ 行 id 与值，退出 5 且 ROLLBACK', () => {
  const dir = makeDataDir('bad-status');
  insertRow(
    dir,
    'tasks',
    taskRow({ id: 'tbad', status: 'suspended', conversation_id: '2990', task_conversation_id: '3990', runtime_task_id: 'rt-bad' }),
  );
  // 夹具写完再取指纹：要比的是「迁移到底有没有动过库」
  const before = sha256(path.join(dir, 'bot.db'));

  const outcome = run(dir, 'report');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.aborted, outcome.messages.join('\n'));
  assert.equal(outcome.stoppedAt, 'write');
  logged(outcome, '源数据有越界状态值，这是数据问题，不是脚本错误');
  // 行 id 与值都要在日志里
  assert.match(logged(outcome, 'tbad'), /status="suspended"/);
  assert.ok(
    !outcome.messages.some((line) => line.includes('中止（unexpected）')),
    `数据问题还是被标成了 unexpected：\n${outcome.messages.join('\n')}`,
  );
  // 行为不变：整次 ROLLBACK，库一个字节不改
  assert.deepEqual(tables(dir).filter((name) => name === 'work_items'), []);
  assert.equal(sha256(path.join(dir, 'bot.db')), before, '中止之后 bot.db 变了');
});

test('⑬ 新行闸提示分两种：行数变了才建议 --apply', () => {
  const unchanged = newerSourceHint({
    rowsChanged: false,
    counts: { tasks: 2, subagents: 1, runs: 1 },
    meta: { tasks: 2, subagents: 1, runs: 1 },
  }).join('\n');
  assert.match(unchanged, /源表被改过但行数无变化/);
  assert.match(unchanged, /--allow-newer-source/);
  assert.ok(!unchanged.includes('只补插这些行'), '行数没变还在建议先 --apply');

  const changed = newerSourceHint({
    rowsChanged: true,
    counts: { tasks: 3, subagents: 1, runs: 1 },
    meta: { tasks: 2, subagents: 1, runs: 1 },
  }).join('\n');
  assert.match(changed, /先 --apply/);
  assert.ok(!changed.includes('行数无变化'));
});

test('⑭ 旧库的 work_items 是六值 CHECK：干跑就明确拒绝（exit 5），不重建表、不改库', () => {
  const dir = makeDataDir('stale-check');
  // 「用旧代码 apply 过」：phase 在、行数指纹在，只是 CHECK 少一个 skipped。
  const db = new BotDb(path.join(dir, 'bot.db'));
  try {
    db.db.exec('BEGIN IMMEDIATE');
    createWorkItemsSchema(db.db);
    db.db.exec('COMMIT');
    useSixValueStatusCheck(db.db);
    db.db
      .prepare(
        "INSERT INTO work_ledger_meta (id, phase, tasks_n, subagent_n, routine_n, migrated_at) VALUES (1, 'backfilled', 2, 1, 1, ?)",
      )
      .run(T0 + 100_000);
    // 0.3.0 之后源表开始有跳过行：补插会撞 CHECK，所以必须在写之前就拒。
    insert(
      db.db,
      'scheduled_task_runs',
      runRow({ id: 'sr_skip', status: 'skipped', skip_reason: 'overlap', scheduled_at: T0 + 200_000, worker_conversation_id: null }),
    );
  } finally {
    db.close();
  }
  const before = sha256(path.join(dir, 'bot.db'));

  const outcome = run(dir, 'report');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.aborted, outcome.messages.join('\n'));
  assert.equal(outcome.stoppedAt, 'write');
  // 单独文案：不是数据问题，也不是脚本 bug；要敲的两句在错误里。
  logged(outcome, 'stale-status-check');
  logged(outcome, 'DROP TABLE work_items; DROP TABLE work_ledger_meta;');
  assert.ok(
    !outcome.messages.some((line) => line.includes('中止（unexpected）')),
    `表形状旧被标成了 unexpected：\n${outcome.messages.join('\n')}`,
  );
  assert.equal(sha256(path.join(dir, 'bot.db')), before, '守卫在 BEGIN 之前：bot.db 一个字节不改');
  // 表还是旧的：没有偷偷重建。
  const after = new BotDb(path.join(dir, 'bot.db'));
  try {
    assert.equal(staleStatusCheckOf(after.db) != null, true);
  } finally {
    after.close();
  }
});

/**
 * G-54：切换之后 `work_items` 只会长。`--cleanup` 的前置只问「源表的行是不是都还在」，
 * 逐状态计数只比 migrated 子集——否则步骤 7 在会话一多之后就永远跑不动。
 */
test('⑮ --cleanup 前置：切换后新增的行不参与对账，步骤 7 能走到备份 + DROP（G-54）', () => {
  const dir = makeDataDir('cleanup-cutover');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const migratedAt = query<{ migrated_at: number }>(dir, 'SELECT migrated_at FROM work_ledger_meta')[0].migrated_at;
  // 切换之后新派单 / 新分身只写 work_items（旧三表一行不动），状态也不是源表那一套。
  // 双向比在这份夹具上就是 6 项中止级（两个 kind × 行数 / id 集合 / status 分布）。
  for (const row of [
    { id: 'tpost', kind: 'assignment', status: 'running', title: '切换后新派单' },
    { id: 'sapost', kind: 'subagent', status: 'completed', title: '切换后新分身' },
  ]) {
    exec(
      dir,
      `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
       VALUES (?, ?, 'pi-bot-2', 'pi-bot-2', ?, ?, ?, ?)`,
      row.id,
      row.kind,
      row.status,
      row.title,
      migratedAt + 1000,
      migratedAt + 1000,
    );
  }

  // 迁移口径没变：--verify-only 在同一条多余行上仍然是双向比、仍然 exit 4。
  const verified = run(dir, 'verify-only');
  assert.equal(verified.exitCode, MIGRATE_EXIT.verifyFailed, verified.messages.join('\n'));
  assert.ok(verified.verify?.problems.some((problem) => problem.code === 'row-count'));
  logged(verified, '新表有 1 个源没有');

  // cleanup 口径：前置过，真走到备份 + DROP
  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  assert.ok(cleaned.backup != null && !cleaned.backup.reused, 'cleanup 必须现场做备份');
  for (const gone of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.ok(!tables(dir).includes(gone), `${gone} 还在`);
  }
  // DROP 只删旧三表：切换后新增的行一行不少
  assert.equal(query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM work_items')[0].n, 6);
  assert.deepEqual(
    query<{ id: string }>(dir, "SELECT id FROM work_items WHERE id IN ('tpost','sapost') ORDER BY id").map((row) => row.id),
    ['sapost', 'tpost'],
  );
  // 口径与 migrated 子集都写在日志里
  logged(cleaned, '只验「源表每一行都还在 work_items 里（按 id + kind）」');
  logged(cleaned, 'migrated 子集 2 行参与对账，另有 1 行是切换后新增的，不参与');
});

test('⑯ --cleanup 反向保护：源表有行在 work_items 里找不到 → 仍然中止（6），不 DROP', () => {
  const dir = makeDataDir('cleanup-missing-row');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  // 真的漏迁（或迁移之后被误删）：源表那一行新表里没有。放宽方向不等于放过这个。
  exec(dir, "DELETE FROM work_items WHERE id = 'sa1'");

  const refused = run(dir, 'cleanup');
  assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'verify');
  assert.ok(
    (refused.verify?.problems ?? []).some((problem) => problem.code === 'id-set'),
    `没报 id-set：\n${refused.messages.join('\n')}`,
  );
  logged(refused, '在 work_items(kind=subagent) 里找不到');
  assert.ok(tables(dir).includes('subagent_runs'), '被拒绝还删了表');
  assert.ok(tables(dir).includes('tasks'), '被拒绝还删了表');
});

/**
 * G-57（PM 裁定口径②，决策 D166）：cleanup 前置**只**问「旧三表的每一行还在 `work_items` 里吗（按 id + kind）」。
 * 迁移时刻对不对（status / 五列 / 计数）在 `--apply` 那一刻已经双向验过；切换之后对**旧行**做的合法动作
 * （对 `failure_reason='turn_limit'` 的旧工单点「继续」= status `failed→running` + `resume_round+1`，
 * 旧写口 `claimTaskContinue` / 新写口 `claimAssignmentContinue` 同一个口径）不是迁移错。观察期 7 天里必然发生，
 * 拿它卡前置就是步骤 7 当天没法收。
 *
 * 这里刻意不动 `updated_at`：新行闸（D155 决定 4 / G-41）判的是「源表有晚于 `migrated_at` 的行」，那是**另一道**闸
 * （`--allow-newer-source` 可放行），本单不改，也不拿它冒充对账结果。
 */
test('⑰ 观察期点过「继续」的旧行：cleanup 前置仍过（exit 0），日志写明跳过几行（G-57）', () => {
  const dir = makeDataDir('cleanup-observed-continue');
  // 迁移时那条工单就是「撞轮次上限的失败行」：点继续是 failed→running + resume_round+1。
  exec(dir, "UPDATE tasks SET status = 'failed', failure_reason = 'turn_limit' WHERE id = 'tp'");
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const migratedAt = query<{ migrated_at: number }>(dir, 'SELECT migrated_at FROM work_ledger_meta')[0].migrated_at;
  // 观察期：回滚窗口里旧代码对旧行点「继续」（只改 status / resume_round / progress）。
  exec(
    dir,
    "UPDATE tasks SET status = 'running', resume_round = resume_round + 1, progress = '继续中（第 1 轮）' WHERE id = 'tp'",
  );
  // 新行闸的水线没动：卡住这件事的是对账口径，不是时间戳
  assert.equal(query<{ v: number }>(dir, 'SELECT MAX(updated_at) AS v FROM tasks')[0].v <= migratedAt, true);

  // `migration` 口径一字未改（G-57 的边界）：同一份库里 `--verify-only` 仍然双向比、仍然 exit 4
  const verified = run(dir, 'verify-only');
  assert.equal(verified.exitCode, MIGRATE_EXIT.verifyFailed, verified.messages.join('\n'));
  assert.ok(
    (verified.verify?.problems ?? []).some((problem) => problem.code === 'status-count'),
    `migration 口径不再比 status 了：\n${verified.messages.join('\n')}`,
  );
  assert.ok(
    (verified.verify?.problems ?? []).some((problem) => problem.code === 'five-column'),
    `migration 口径不再比五列了：\n${verified.messages.join('\n')}`,
  );

  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  // PM 钉死的可 grep 注：跳过几行、为什么
  logged(cleaned, '跳过 1 行（切换后被修改的旧行不参与状态比对');
  logged(cleaned, 'migrated 子集 2 行参与对账');
  for (const gone of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.ok(!tables(dir).includes(gone), `${gone} 还在`);
  }
  // 被改过的旧行一行不少（DROP 之后只能从新表看）
  assert.deepEqual(
    query<{ id: string; status: string; resume_round: number }>(
      dir,
      "SELECT id, status, resume_round FROM work_items WHERE id = 'tp'",
    ).map((row) => [row.id, row.status, row.resume_round]),
    [['tp', 'failed', 0]],
  );
});

/**
 * 为什么 migrated 子集按 id 认、不按 `created_at <= migrated_at` 水线：切换之后新代码写的行也在新表里，
 * 而 `--apply` 在 `phase='backfilled'` 之后再跑会把 `migrated_at` 推到最新源行（`refreshMeta`）——
 * 新行一旦落在水线之下（时钟偏 / 两次 apply 之间写的），时间判据就会把它当成 migrated → 假红。
 * 回填 id 原样保留、新代码生成新 id，所以 id 判据不依赖时钟。
 */
test('⑱ 观察期旧定时任务写槽位：不比 scheduled_at / skip_reason / woken_at，前置仍过（G-57）', () => {
  const dir = makeDataDir('cleanup-observed-slot');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  // 旧代码写槽位：认领到的槽位 = next_run_at；撞上自己上一轮 / 停机错过就落 skipped + 原因（D151）。
  // 不动 started_at / completed_at —— 那是新行闸的水线。
  exec(
    dir,
    "UPDATE scheduled_task_runs SET status = 'skipped', scheduled_at = ?, skip_reason = 'overlap', woken_at = ? WHERE id = 'sr_1'",
    T0 + 3_600_000,
    T0 + 3_600_000,
  );

  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  logged(cleaned, '跳过 1 行（切换后被修改的旧行不参与状态比对');
  assert.ok(!tables(dir).includes('scheduled_task_runs'), 'scheduled_task_runs 还在');
});

test('⑲ cleanup 不比 status：`work_items` 那侧在切换后变过也 exit 0（旧 ⑰ 的期望已翻转）', () => {
  const dir = makeDataDir('cleanup-new-table-drift');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  // 切换之后新写口在推进同一行：status 与 resume_round 都是「本来就该变」的列。
  exec(dir, "UPDATE work_items SET status = 'failed', resume_round = 1 WHERE id = 'tp'");

  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  logged(cleaned, '跳过 1 行（切换后被修改的旧行不参与状态比对');
  assert.equal(
    query<{ status: string; resume_round: number }>(dir, "SELECT status, resume_round FROM work_items WHERE id = 'tp'")[0].status,
    'failed',
  );
});

/**
 * PM 钉死的「两个键都要」：三张源表的 id 空间不共享（`tasks` / `scheduled_task_runs` 各自生成 `t…` / `sr_…`），
 * 只比 id 会把「同一个 id 挂在另一个 kind 上」当成存在，于是一条真漏迁被放过。
 */
test('⑳ 存在性按 (id, kind)：同一个 id 换了 kind 仍然 exit 6，不 DROP', () => {
  const dir = makeDataDir('cleanup-id-kind');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  // 分身的 id 还挂在 `work_items` 里，但 kind 变成了 assignment
  exec(dir, "DELETE FROM work_items WHERE id = 'sa1'");
  exec(
    dir,
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES ('sa1', 'assignment', 'pi-bot-2', 'pi-bot-2', 'completed', '抢了分身 id 的工单', ?, ?)`,
    T0,
    T0 + 30_000,
  );

  const refused = run(dir, 'cleanup');
  assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'verify');
  assert.ok(
    (refused.verify?.problems ?? []).some((problem) => problem.code === 'id-set'),
    `没报 id-set：\n${refused.messages.join('\n')}`,
  );
  logged(refused, '在 work_items(kind=subagent) 里找不到');
  assert.ok(tables(dir).includes('subagent_runs'), '被拒绝还删了表');
});

test('㉑ migrated 子集按 id 认：created_at 早于水线的新行也不算 migrated，cleanup 仍然通过', () => {
  const dir = makeDataDir('cleanup-sub-watermark');
  assert.equal(run(dir, 'apply').exitCode, MIGRATE_EXIT.ok);
  const migratedAt = query<{ migrated_at: number }>(dir, 'SELECT migrated_at FROM work_ledger_meta')[0].migrated_at;
  // 切换后新派单（旧三表不动），created_at 刻意落在水线之下：`created_at <= migrated_at` 的判据会把它算进
  // migrated（行数 3vs2、status 多一个 running）→ 假红；id 判据不会。
  exec(
    dir,
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES ('tbelowwatermark', 'assignment', 'pi-bot-2', 'pi-bot-2', 'running', '水线下的新派单', ?, ?)`,
    migratedAt - 5000,
    migratedAt - 5000,
  );

  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  logged(cleaned, 'migrated 子集 2 行参与对账，另有 1 行是切换后新增的，不参与');
  assert.equal(query<{ n: number }>(dir, 'SELECT COUNT(*) AS n FROM work_items')[0].n, 5);
});
