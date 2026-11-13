/**
 * G-30 回滚前置闸门：`npm run upgrade:rollback-check`。
 *
 * 钉三件事：
 *   1. **判据只有一份**：在途清单来自 `checkInFlightWork()`（升级 preflight 用的同一个函数），`sleeping` 也算；
 *   2. **回滚方向更严**：`runtime.db` 缺失 / 读不出来 → 退出 2。升级读失败会放行（D138：备份兜底），回滚没有；
 *   3. **真命令真的交退出码**：脚本入口 `scripts/rollback-check.ts` 跑一次 blocked 的数据目录必须是 1
 *      （不是在测试进程里 return 一个数字就算过）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

// `src/config.ts` 在导入时解析 PATHS；给测试进程一个自己的目录，别碰任何真实数据。
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-rollback-check-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { ROLLBACK_EXIT, main, parseArgs, resolveRollbackDataDir, runRollbackCheck } = await import(
  '../src/cli/rollback-check.js'
);
const { BotDb } = await import('../src/db.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

const tempDirs: string[] = [ROOT];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface HarnessTaskSeed {
  id: number;
  status: 'pending' | 'running' | 'waiting' | 'sleeping' | 'completing' | 'terminal';
  kind?: string;
}

interface BoardSeed {
  tasks?: { id: string; title: string; status: string; runtimeTaskId: string | null; updatedAt?: number }[];
  subagents?: { id: string; title: string; status: string; runtimeTaskId: string | null; updatedAt?: number }[];
}

/** 一个形状真实的数据目录：`bot.db` 走真 store，`runtime.db` 走 pi-durable 自己的迁移。 */
async function makeDataDir(seed: BoardSeed & { harness?: HarnessTaskSeed[]; withoutRuntimeDb?: boolean }): Promise<string> {
  const dataDir = tempDir('pi-bot-rollback-check-data-');
  const store = new BotDb(path.join(dataDir, 'bot.db'));
  try {
    // 看板行写 `work_items`（C1-f2 工单 D；`checkInFlightWork()` 的清单名字就从这里来）。走真实的
    // `upsertTask` / `upsertSubagent`，列映射与产品一致。
    createEmptyLedger(store.db);
    for (const task of seed.tasks ?? []) {
      const at = task.updatedAt ?? 1_700_000_000_000;
      store.upsertTask({
        id: task.id,
        title: task.title,
        spec: 'spec',
        priority: 'normal',
        status: task.status as Parameters<typeof store.upsertTask>[0]['status'],
        fromBotId: 'b-from',
        fromConversationId: 'c-from',
        toBotId: 'b-to',
        conversationId: null,
        runtimeTaskId: task.runtimeTaskId,
        depth: 1,
        progress: '',
        result: '',
        error: '',
        createdAt: 1_700_000_000_000,
        updatedAt: at,
        completedAt: null,
      });
    }
    for (const run of seed.subagents ?? []) {
      const at = run.updatedAt ?? 1_700_000_000_000;
      store.upsertSubagent({
        id: run.id,
        botId: 'b-to',
        parentConversationId: 'c-parent',
        subagentConversationId: null,
        runtimeTaskId: run.runtimeTaskId,
        title: run.title,
        spec: 'spec',
        status: run.status as Parameters<typeof store.upsertSubagent>[0]['status'],
        progress: '',
        result: '',
        error: '',
        createdAt: 1_700_000_000_000,
        updatedAt: at,
        completedAt: null,
      });
    }
  } finally {
    store.close();
  }

  if (!seed.withoutRuntimeDb) {
    const runtimeDb = path.join(dataDir, 'runtime.db');
    const storage = await openNodeSqliteStorage(runtimeDb);
    await storage.close();
    if ((seed.harness ?? []).length > 0) {
      const db = new DatabaseSync(runtimeDb);
      try {
        const insert = db.prepare(
          `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
           VALUES (?, 1, ?, ?, 0, 0, ?)`,
        );
        for (const task of seed.harness ?? []) {
          insert.run(task.id, task.kind ?? 'pi.agent', task.status, JSON.stringify({ id: task.id }));
        }
      } finally {
        db.close();
      }
    }
  }
  return dataDir;
}

// ---------------------------------------------------------------- 0. 参数与默认目录

test('参数：--data 优先于 PI_BOT_DATA；缺参数值当场报错', async () => {
  assert.equal(resolveRollbackDataDir('/tmp/explicit'), path.resolve('/tmp/explicit'));
  assert.equal(resolveRollbackDataDir(undefined), path.resolve(ROOT), '没给 --data 时用 PI_BOT_DATA');

  const missing = parseArgs(['--data']);
  assert.equal(missing.ok, false);
  const unknown = parseArgs(['--force']);
  assert.equal(unknown.ok, false);

  const lines: string[] = [];
  const code = await main(['--data'], { log: (line) => lines.push(line), error: (line) => lines.push(line) });
  assert.equal(code, ROLLBACK_EXIT.unknown, '参数错误不能当成「可以回滚」');
  assert.ok(lines.some((line) => line.includes('需要一个目录参数')));
});

// ---------------------------------------------------------------- 1. 正常：没有在途

test('没有在途工作 → 退出 0，并说清「先停服务 → 再查 → 再回退」的顺序', async () => {
  const dataDir = await makeDataDir({
    tasks: [{ id: 't-done', title: '早就完事的工单', status: 'completed', runtimeTaskId: '11' }],
    harness: [{ id: 11, status: 'terminal', kind: 'app.assignment' }],
  });

  const result = runRollbackCheck({ dataDir });
  assert.equal(result.code, ROLLBACK_EXIT.clear);
  assert.ok(result.report);
  assert.equal(result.report.blocked, false);
  const text = result.lines.join('\n');
  assert.match(text, /✓ 可以回滚/);
  assert.match(text, /先停服务/);
  assert.equal(text.includes('✗'), false);
});

// ---------------------------------------------------------------- 2. 边界：在途（含 sleeping）要拦

test('在途分身 / 工单（sleeping / waiting 也算）→ 退出 1，逐条 list id + kind + status 并给「怎么清」', async () => {
  const dataDir = await makeDataDir({
    tasks: [{ id: 't-night', title: '夜间巡检', status: 'running', runtimeTaskId: '7' }],
    subagents: [{ id: 'sa-1', title: '并行调研', status: 'running', runtimeTaskId: '8' }],
    harness: [
      // v2 的 drain 睡眠窗口：旧版本不唤醒也不报错（G-31），回滚闸门必须把它算成在途。
      { id: 7, status: 'sleeping', kind: 'app.assignment' },
      { id: 8, status: 'waiting', kind: 'app.subagent_run' },
    ],
  });

  const result = runRollbackCheck({ dataDir });
  assert.equal(result.code, ROLLBACK_EXIT.inFlight);
  assert.equal(result.report?.blocked, true);
  assert.equal(result.report?.total, 2);

  const text = result.lines.join('\n');
  assert.match(text, /现在不能回滚/);
  assert.match(text, /\[任务\] t-night · sleeping/);
  assert.match(text, /\[分身\] sa-1 · waiting/);
  assert.match(text, /夜间巡检/);
  assert.match(text, /任务：在任务卡片上点「取消」/);
  assert.match(text, /分身：侧栏「分身」里取消/);
  assert.equal(text.includes('✓ 可以回滚'), false);
});

// ---------------------------------------------------------------- 3. 失败不静默：无法确认 ≠ 没有

test('缺 runtime.db → 退出 2 且不说「可以回滚」（目录给错时最容易假绿）', async () => {
  const dataDir = await makeDataDir({ withoutRuntimeDb: true });
  const result = runRollbackCheck({ dataDir });
  assert.equal(result.code, ROLLBACK_EXIT.unknown);
  assert.equal(result.report, null, '判据没跑成时不能给一份空报告');
  const text = result.lines.join('\n');
  assert.match(text, /无法确认/);
  assert.match(text, /没有找到 runtime\.db/);
  assert.equal(text.includes('✓ 可以回滚'), false);
});

test('runtime.db 读不出来（不是数据库文件）→ 退出 2，并引用 checkInFlightWork 的错误', async () => {
  const dataDir = tempDir('pi-bot-rollback-check-broken-');
  fs.writeFileSync(path.join(dataDir, 'runtime.db'), 'this is not a sqlite file', 'utf8');
  const result = runRollbackCheck({ dataDir });
  assert.equal(result.code, ROLLBACK_EXIT.unknown);
  assert.ok(result.report?.error, '要把读失败的原因带出来');
  const text = result.lines.join('\n');
  assert.match(text, /在途检查没能读取 runtime\.db/);
  assert.equal(text.includes('✓ 可以回滚'), false);
});

// ---------------------------------------------------------------- 4. 真命令：退出码真的交给进程

test('scripts/rollback-check.ts（npm run 的入口）真跑：blocked 数据目录退出码是 1', async () => {
  const dataDir = await makeDataDir({
    subagents: [{ id: 'sa-live', title: '还在跑的分身', status: 'running', runtimeTaskId: '9' }],
    harness: [{ id: 9, status: 'running', kind: 'app.subagent_run' }],
  });

  const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/rollback-check.ts', '--data', dataDir], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 1, `退出码应当是 1，实际 ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  assert.match(run.stdout, /sa-live/);
  assert.match(run.stdout, /现在不能回滚/);
});

test('package.json 接上了 upgrade:rollback-check，且指向 scripts/rollback-check.ts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.['upgrade:rollback-check'], 'tsx scripts/rollback-check.ts');
});
