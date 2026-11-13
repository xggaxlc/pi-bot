/**
 * 步骤 7 的两道新闸（D214）：`--allow-pruned-source=<N>` 与「旧表不在 = 校验通过」。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | ① | 有裁剪缺口（3 行）+ 不带开关 | 退出 6、不 DROP，**逐行**列出多出来的 3 行（表名 + 主键 + 能认出来的字段） |
 * | ② | 有缺口 + `--allow-pruned-source=<正确数>` | 退出 0、DROP 旧三表；逐行清单照打（写进切换记录） |
 * | ③ | 有缺口 + 数字不对（多报 4 / 少报 2 / 跨两张表只报一张的数） | 都退出 6、不 DROP，提示实际缺口数 |
 * | ④ | 无缺口（回归） | 不带开关也退出 0 |
 * | ⑤ | `--cleanup` 之后 `--verify-only`（P2 回归） | 退出 0，并打「旧三表已删除，无源可比」 |
 * | ⑥ | CLI 参数解析（`scripts/migrate-work-items.ts`，typecheck 覆盖不到） | `=3` 生效；`=abc` / 非 `--cleanup` 上带它 → 退出 2 |
 * | ⑦ | 反控自检：①的判据认得出「只报数字」的退化输出 | 只报数字时逐行清单为 0 行 |
 *
 * **为什么必须是「显式带数目」**（PM 拍板，否掉了「手工 anti-join 剪掉那 32 行」）：缺口来源是
 * `pruneRoutineRows()`（`src/runtime/work-items-mutate.ts`，每计划**每池**留 50 行）只剪 `work_items`、
 * 旧三表切换后冻结不剪，所以缺口**随每次重启变大**（生产实测：旧表 558 / 账本 540，32 行全在
 * `scheduled_task_runs`；见 `docs/ops/cleanup-audit-2026-11-12.md`）。手工剪旧表等于每次重启都要再剪一遍，
 * 而且剪掉的正是这批历史唯一的记录；开关把「我知道这几行是什么」变成一次可审计的显式声明，数字对不上就拒绝。
 *
 * **三个突变对照**（手工跑，PR 里贴红→绿；本文件只钉判据）：
 * 1. `prunedSourceLines()` 里把逐个 `rows` 的 `for` 删掉（只报数字） → ① 必须红（⑦ 钉的就是这条判据）；
 * 2. `verifyWorkItems()` 里把 `options.allowPrunedSource === prunedRows.length` 改成 `!= null`（数字不对也放行）
 *    → ③ 必须红；
 * 3. 把「表不在 = 跳过」改回「与 `work_ledger_meta` 指纹比」 → ⑤ 必须红（P2 原地复活）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录，在 `src/config.ts` 读 `PATHS` 之前就位。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-w7-gate-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { openLegacyBotDb, seedLegacyBoardTables } = await import('./helpers/legacy-bot-db.js');
const { MIGRATE_EXIT, runMigrate } = await import('../src/cli/work-items-migrate.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = 1_700_000_000_000;
/** 迁移时钟：必须晚于夹具里所有源行的时间，否则步骤 7 的「新行闸」会先拒（G-41）。 */
const NOW = T0 + 10_000_000;
/** 每个计划的 `routine_run` 行数；保留窗口留 2 → 缺口 3。 */
const RUNS = 5;
const KEEP = 2;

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
    to_bot_id: 'bot-dev',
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
    bot_id: 'bot-dev',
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
    bot_id: 'bot-dev',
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
    id: 'sr_0',
    schedule_id: 'sc1',
    bot_id: 'bot-dev',
    trigger: 'scheduled',
    status: 'completed',
    worker_conversation_id: '3200',
    runtime_task_id: 'rt-sr-0',
    started_at: T0,
    completed_at: T0 + 5_000,
    turns: 1,
    cost: 0.1,
    result: 'ok',
    error: '',
    notified_at: null,
    ...overrides,
  };
}

/** `runtime.db` 的最小形状：迁移只查 `tasks.status`（全部 terminal 才过步骤 1）。 */
function writeRuntimeDb(dir: string): void {
  const db = new DatabaseSync(path.join(dir, 'runtime.db'));
  try {
    db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT)');
    db.prepare('INSERT INTO tasks (id, conversation_id, kind, status) VALUES (?, ?, ?, ?)').run(1, 2697, 'pi.agent', 'terminal');
  } finally {
    db.close();
  }
}

/** 一份能直接迁移的数据目录：父工单 + 子工单 + 分身 + 计划与 5 条运行（期号越大越新）。 */
function makeDataDir(name: string): string {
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
        from_bot_id: 'bot-dev',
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
    for (let index = 0; index < RUNS; index += 1) {
      insert(
        db.db,
        'scheduled_task_runs',
        runRow({
          id: `sr_${index}`,
          worker_conversation_id: `32${index}0`,
          runtime_task_id: `rt-sr-${index}`,
          started_at: T0 + index * 1_000,
          completed_at: T0 + index * 1_000 + 500,
        }),
      );
    }
  } finally {
    db.close();
  }
  writeRuntimeDb(dir);
  return dir;
}

function withDb<T>(dir: string, fn: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(path.join(dir, 'bot.db'), { readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function exec(dir: string, sql: string, ...params: (string | number)[]): void {
  withDb(dir, (db) => {
    db.prepare(sql).run(...params);
  });
}

function tables(dir: string): string[] {
  return withDb(
    dir,
    (db) =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY 1").all() as { name: string }[]).map(
        (row) => row.name,
      ),
    true,
  );
}

function count(dir: string, sql: string, ...params: (string | number)[]): number {
  return withDb(dir, (db) => Number((db.prepare(sql).get(...params) as { n: number }).n), true);
}

/**
 * 模拟 `pruneRoutineRows(db, keep)` 的效果（**只删 `work_items`**，与保留窗口同一个 `ORDER BY`）：
 * 旧三表照旧冻结不动 —— 缺口就是这么来的（D214 的场景）。
 */
function pruneLikeRetention(dir: string, keep: number): void {
  exec(
    dir,
    `DELETE FROM work_items WHERE kind = 'routine_run' AND id NOT IN (
       SELECT id FROM work_items WHERE kind = 'routine_run'
        ORDER BY started_at DESC, id DESC LIMIT ?
     )`,
    keep,
  );
}

function run(dir: string, mode: Parameters<typeof runMigrate>[0]['mode'], extra: Record<string, unknown> = {}) {
  return runMigrate({ dataDir: dir, mode, deps: { now: () => NOW }, ...extra });
}

/** 逐行清单的行（表名 + `#主键`）；步骤 5 的其他清单不带 `#`，这里靠它区分。 */
function gapListLines(messages: readonly string[]): string[] {
  return messages.filter((line) => /^ {2}- (tasks|subagent_runs|scheduled_task_runs)#/.test(line));
}

function logged(outcome: { messages: string[] }, needle: string): string {
  const line = outcome.messages.find((message) => message.includes(needle));
  assert.ok(line != null, `日志里没有「${needle}」：\n${outcome.messages.join('\n')}`);
  return line;
}

/** `--apply` 必须成功，否则后面的断言都在骗自己。 */
function applied(dir: string): void {
  const outcome = run(dir, 'apply');
  assert.equal(outcome.exitCode, MIGRATE_EXIT.ok, outcome.messages.join('\n'));
}

test('① 有裁剪缺口 + 不带 --allow-pruned-source：退出 6、不 DROP，逐行列出多出来的每一行', () => {
  const dir = makeDataDir('gap-refused');
  applied(dir);
  pruneLikeRetention(dir, KEEP);
  const gap = RUNS - KEEP;
  assert.equal(count(dir, "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'routine_run'"), KEEP);

  const refused = run(dir, 'cleanup');
  assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'verify');
  // 一行都没删：拒绝就是拒绝
  assert.ok(tables(dir).includes('scheduled_task_runs'), '被拒绝还 DROP 了旧表');

  // 逐行：清单行数必须等于缺口数（把逐行删成只报数字，这里立刻红）
  const lines = gapListLines(refused.messages);
  assert.equal(lines.length, gap, `逐行清单应恰好 ${gap} 行：\n${refused.messages.join('\n')}`);
  for (const id of ['sr_0', 'sr_1', 'sr_2']) {
    const line = lines.find((candidate) => candidate.startsWith(`  - scheduled_task_runs#${id}（`));
    assert.ok(line != null, `清单里没有 ${id}：\n${lines.join('\n')}`);
    // 表名 + 主键 + 一个能认出这行的字段（这条计划 / 这一轮 / 状态）
    assert.match(line, /schedule_id=sc1/);
    assert.match(line, /trigger=scheduled/);
    assert.match(line, /started_at=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} UTC/);
    assert.match(line, /status=completed/);
  }
  // 数字与实际缺口都写在提示里，人照着敲就行
  logged(refused, `源表比 work_items 多 ${gap} 行`);
  logged(refused, `没有 --allow-pruned-source 显式放行`);
  logged(refused, `用 --allow-pruned-source=${gap} 重跑`);
  // 步骤 5 仍然报「找不到」，那是拒绝的依据
  assert.ok((refused.verify?.problems ?? []).some((problem) => problem.code === 'id-set'));
});

test('② 有缺口 + --allow-pruned-source=<正确数>：退出 0、DROP 旧三表，清单照打（写进切换记录）', () => {
  const dir = makeDataDir('gap-allowed');
  applied(dir);
  pruneLikeRetention(dir, KEEP);
  const gap = RUNS - KEEP;

  const cleaned = run(dir, 'cleanup', { allowPrunedSource: gap });
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  assert.ok(cleaned.backup != null && !cleaned.backup.reused, 'cleanup 必须现场做备份');
  for (const gone of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.ok(!tables(dir).includes(gone), `${gone} 还在`);
  }
  assert.equal(count(dir, "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'routine_run'"), KEEP);

  // 放行也要留证：清单 + 一句 ⚠️，还有一条步骤 5 的注
  assert.equal(gapListLines(cleaned.messages).length, gap, cleaned.messages.join('\n'));
  logged(cleaned, `⚠️ --allow-pruned-source=${gap}：源表比 work_items 多 ${gap} 行，已显式放行`);
  logged(cleaned, `已用 --allow-pruned-source=${gap} 显式放行`);
  // 其他闸一条没松：DROP 只删旧三表
  assert.ok(tables(dir).includes('scheduled_tasks'));
  assert.ok(tables(dir).includes('work_items'));
});

test('③ 有缺口 + 数字对不上（多报 / 少报 / 只报一张表的数）：一律拒绝，并写出实际缺口', () => {
  const gap = RUNS - KEEP;
  for (const [label, requested] of [
    ['多报', gap + 1],
    ['少报', gap - 1],
  ] as const) {
    const dir = makeDataDir(`gap-wrong-${requested}`);
    applied(dir);
    pruneLikeRetention(dir, KEEP);

    const refused = run(dir, 'cleanup', { allowPrunedSource: requested });
    assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, `${label}：${refused.messages.join('\n')}`);
    assert.equal(refused.stoppedAt, 'verify', label);
    assert.ok(tables(dir).includes('scheduled_task_runs'), `${label}：被拒绝还 DROP 了旧表`);
    logged(refused, `--allow-pruned-source=${requested} 与实际缺口 ${gap} 行不符`);
    logged(refused, requested > gap ? `多报了 ${requested - gap} 行` : `少报了 ${gap - requested} 行`);
    // 逐行清单仍在：让人能逐行核对之后再报正确的数
    assert.equal(gapListLines(refused.messages).length, gap, label);
  }

  // 缺口跨两张表时，N 是**总数**：只报一张表的数同样拒绝（1 行 assignment + 3 行 routine_run = 4）
  const dir = makeDataDir('gap-two-tables');
  applied(dir);
  pruneLikeRetention(dir, KEEP);
  // 删**没有子行**的那张（`tc`）；删 `tp` 会留下 tc 的 parent_work_id 悬空，那是另一项真问题（不该混进来）
  exec(dir, "DELETE FROM work_items WHERE id = 'tc'"); // 真漏迁（或误删）也长这个形状
  const total = gap + 1;

  const partial = run(dir, 'cleanup', { allowPrunedSource: gap });
  assert.equal(partial.exitCode, MIGRATE_EXIT.cleanupBlocked, partial.messages.join('\n'));
  logged(partial, `与实际缺口 ${total} 行不符`);
  const lines = gapListLines(partial.messages);
  assert.equal(lines.length, total, partial.messages.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('  - tasks#tc（')));
  assert.ok(lines.some((line) => line.startsWith('  - scheduled_task_runs#sr_0（')));
  logged(partial, 'title="子工单"');

  const right = run(dir, 'cleanup', { allowPrunedSource: total });
  assert.equal(right.exitCode, MIGRATE_EXIT.ok, right.messages.join('\n'));
});

test('④ 无缺口（回归）：不带开关也退出 0', () => {
  const dir = makeDataDir('no-gap');
  applied(dir);

  const cleaned = run(dir, 'cleanup');
  assert.equal(cleaned.exitCode, MIGRATE_EXIT.ok, cleaned.messages.join('\n'));
  assert.equal(cleaned.stoppedAt, 'done');
  assert.deepEqual(gapListLines(cleaned.messages), [], '没有缺口就不该有逐行清单');
  assert.ok(!cleaned.messages.some((line) => line.includes('--allow-pruned-source')));
  assert.ok(!tables(dir).includes('scheduled_task_runs'));

  // 开关带了但库里没缺口：也是「数字对不上」，拒绝（0 ≠ 3）
  const wrong = makeDataDir('no-gap-but-flag');
  applied(wrong);
  const refused = run(wrong, 'cleanup', { allowPrunedSource: 3 });
  assert.equal(refused.exitCode, MIGRATE_EXIT.cleanupBlocked, refused.messages.join('\n'));
  assert.equal(refused.stoppedAt, 'cleanup-gate');
  logged(refused, '但源表与 work_items 没有缺口（实际 0 行）');
  assert.ok(tables(wrong).includes('scheduled_task_runs'), '被拒绝还 DROP 了旧表');
});

test('⑤ --verify-only 在旧表已删的库上退出 0（P2 回归）：旧三表已删除，无源可比', () => {
  const dir = makeDataDir('verify-after-cleanup');
  applied(dir);
  assert.equal(run(dir, 'cleanup').exitCode, MIGRATE_EXIT.ok);

  // 清理之后账本继续长（切换后新派单）也被保留窗口剪 —— 这两种都会让旧实现的「与指纹比」永久假红
  exec(
    dir,
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES ('tpost', 'assignment', 'bot-dev', 'bot-dev', 'running', '切换后新派单', ?, ?)`,
    NOW + 1_000,
    NOW + 1_000,
  );

  const verified = run(dir, 'verify-only');
  assert.equal(verified.exitCode, MIGRATE_EXIT.ok, verified.messages.join('\n'));
  assert.equal(verified.stoppedAt, 'done');
  assert.deepEqual(verified.verify?.problems ?? [], [], '旧表不在还报问题');
  assert.equal(verified.verify?.counts.source, null);
  logged(verified, '旧三表已删除，无源可比');
  logged(verified, '源表已清理，无源可比（work_ledger_meta 指纹只显示、不比）');
  // 步骤 5 摘要照打（G-43 没被这条改动带走）
  assert.ok(verified.messages.some((line) => line.startsWith('rehearse: source-rows')));
});

test('⑥ CLI 参数：=N 生效、非法值/用错模式一律退出 2（typecheck 覆盖不到 scripts/）', () => {
  const spawn = (args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO_ROOT, 'scripts', 'migrate-work-items.ts'), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, PI_BOT_DATA: 'ignored-for-parse-errors' },
      encoding: 'utf8',
    });

  // 参数解析先于数据目录判断：这两种应当在碰数据之前就退出 2
  for (const args of [
    ['--cleanup', '--allow-pruned-source=abc'],
    ['--cleanup', '--allow-pruned-source'],
    ['--cleanup', '--allow-pruned-source=-1'],
    ['--verify-only', '--allow-pruned-source=3'],
  ]) {
    const spawned = spawn(args);
    assert.equal(spawned.status, MIGRATE_EXIT.invalid, `${args.join(' ')}\n${spawned.stdout}\n${spawned.stderr}`);
  }
  const spaced = spawn(['--cleanup', '--allow-pruned-source', 'abc']);
  assert.equal(spaced.status, MIGRATE_EXIT.invalid, spaced.stderr);

  // 真数据目录：`--allow-pruned-source=<正确数>` 从进程走到 runMigrate，退出 0 且打出清单
  const dir = makeDataDir('cli-flag');
  applied(dir);
  pruneLikeRetention(dir, KEEP);
  const gap = RUNS - KEEP;
  const spawned = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(REPO_ROOT, 'scripts', 'migrate-work-items.ts'), '--cleanup', `--allow-pruned-source=${gap}`, '--data', dir],
    { cwd: REPO_ROOT, env: { ...process.env, PI_BOT_DATA: dir }, encoding: 'utf8' },
  );
  assert.equal(spawned.status, MIGRATE_EXIT.ok, `${spawned.stdout}\n${spawned.stderr}`);
  assert.match(spawned.stdout, new RegExp(`--allow-pruned-source=${gap}：源表比 work_items 多 ${gap} 行`));
  assert.match(spawned.stdout, /^ {2}- scheduled_task_runs#sr_0（/m);
});

test('⑦ 反控自检：①的判据认得出「只报数字」的退化输出', () => {
  // 正常形态：表名 + 主键 + 字段
  assert.equal(gapListLines(['  - scheduled_task_runs#sr_0（schedule_id=sc1 …）']).length, 1);
  assert.equal(gapListLines(['  - tasks#tp（title="一张工单" …）']).length, 1);
  // 退化成只报数字（把逐行的 for 删掉）：判据必须一个字都不认
  const numbersOnly = [
    '[步骤 7] 源表比 work_items 多 3 行（逐行清单如下，共 3 行）',
    '[步骤 7] 拒绝：源表比账本多 3 行，且没有 --allow-pruned-source 显式放行（默认拒绝）',
    '  - sr_0',
    '  - 3 行（scheduled_task_runs）',
  ];
  assert.deepEqual(gapListLines(numbersOnly), []);
});
