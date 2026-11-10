/**
 * G-36：`VACUUM INTO` 不能再跑在主线程上。
 *
 * QA 实测：156.6MB 的 `bot.db` → 主线程一次停顿 **748.7ms**（整轮 766ms，10ms 心跳基线）。每日备份跑在服务进程
 * 里，所以那 748.7ms 是所有聊天请求、SSE 流和 `/health` 一起停。这一轮钉住两件事：
 *   ① 默认路径（子进程）真的把库拷出来、能过 `integrity_check`、行数对得上；
 *   ② 同一份库、同样的工作，子进程版在主线程上留下的停顿远小于同步版（相对值，不吃机器快慢）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-vacuum-child-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { backupDatabases, backupDatabasesSync, verifyBackupFile, vacuumIntoInChild } = await import(
  '../src/cli/upgrade-guard.js'
);

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** 一个带 WAL 内容的库：`copyFileSync` 会漏掉 `-wal` 里的行，`VACUUM INTO` 不会。 */
function makeDb(file: string, rows: number, bytesPerRow = 1024): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT NOT NULL, blob BLOB NOT NULL)');
    const insert = db.prepare('INSERT INTO t (note, blob) VALUES (?, ?)');
    for (let index = 0; index < rows; index += 1) insert.run(`row-${index}`, randomBytes(bytesPerRow));
  } finally {
    db.close();
  }
}

function countRows(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n);
  } finally {
    db.close();
  }
}

/** 跑一次 `run()`，同时用 5ms 心跳记下事件循环最长的一次停顿。 */
async function measureMaxStall(run: () => Promise<unknown>): Promise<{ maxGap: number; total: number }> {
  let last = performance.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    if (now - last > maxGap) maxGap = now - last;
    last = now;
  }, 5);
  // 先让心跳真的跑起来：同步的一轮里 `await` 只走微任务，定时器要等它回来才会命中，
  // 而“回来之后的第一跳”恰好就是那段停顿的长度。
  await new Promise((resolve) => setTimeout(resolve, 25));
  const started = performance.now();
  try {
    await run();
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 25));
    clearInterval(timer);
  }
  return { maxGap: Math.round(maxGap * 10) / 10, total: Math.round(performance.now() - started) };
}

/** 改造前的样子：同一个工作，同步跑在主线程（`VACUUM INTO` + `integrity_check`）。 */
async function inProcessVacuum(source: string, target: string): Promise<{ bytes: number; integrity: string }> {
  const db = new DatabaseSync(source, { readOnly: true });
  let integrity = '';
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    const row = copy.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    integrity = String(row?.integrity_check ?? '');
  } finally {
    copy.close();
  }
  return { bytes: fs.statSync(target).size, integrity };
}

test('vacuumIntoInChild：子进程拷出来的是真库（行数对得上、integrity_check ok）', async () => {
  const dataDir = path.join(ROOT, 'child-copy');
  const source = path.join(dataDir, 'bot.db');
  makeDb(source, 40);
  const target = path.join(dataDir, 'copy.db');

  const copy = await vacuumIntoInChild(source, target);

  assert.equal(copy.integrity, 'ok');
  assert.ok(copy.bytes > 0);
  assert.equal(copy.bytes, fs.statSync(target).size);
  assert.equal(countRows(target), 40);
  assert.deepEqual(verifyBackupFile(target), { ok: true });
});

test('vacuumIntoInChild：失败时把 SQLite 的原文带回来（不是一句“失败了”）', async () => {
  const dataDir = path.join(ROOT, 'child-fail');
  makeDb(path.join(dataDir, 'bot.db'), 5);
  await assert.rejects(
    () => vacuumIntoInChild(path.join(dataDir, 'bot.db'), path.join(dataDir, 'no-such-dir', 'copy.db')),
    /VACUUM INTO 子进程失败[\s\S]*(unable to open|no such file|SQLITE_CANTOPEN)/i,
  );
});

test('G-36：同一份库，子进程版在主线程留下的停顿远小于同步版', async () => {
  const dataDir = path.join(ROOT, 'stall');
  // 96MB 足够让同步 VACUUM 在主线程上停出百毫秒量级，又不至于让整个门禁变慢。
  makeDb(path.join(dataDir, 'bot.db'), 96, 1024 * 1024);

  const child = await measureMaxStall(() =>
    backupDatabases({ dataDir, dir: path.join(dataDir, 'backups-child'), targets: ['bot.db'] }),
  );
  const inProcess = await measureMaxStall(() =>
    backupDatabases({
      dataDir,
      dir: path.join(dataDir, 'backups-sync'),
      targets: ['bot.db'],
      vacuum: inProcessVacuum,
    }),
  );

  // 相对断言是主断言：它只要求「子进程版几乎不停」，不吃测试机的快慢。
  assert.ok(
    child.maxGap * 3 < inProcess.maxGap,
    `子进程版停顿 ${child.maxGap}ms，同步版 ${inProcess.maxGap}ms：搬出主线程没有生效`,
  );
  // 绝对值的兜底：真跑回主线程时这里是几百毫秒，宽松上限也能抓住。
  assert.ok(child.maxGap <= 150, `子进程版仍停顿了 ${child.maxGap}ms（同步版 ${inProcess.maxGap}ms）`);
});

test('backupDatabasesSync：同步调用方（迁移 CLI）拿到同一份产物', async () => {
  const dataDir = path.join(ROOT, 'sync-cli');
  makeDb(path.join(dataDir, 'bot.db'), 20);

  const report = backupDatabasesSync({ dataDir, now: () => Date.parse('2026-11-11T10:20:30.123Z') });

  assert.equal(report.stamp, '2026-11-11T10-20-30-123Z');
  assert.equal(report.files.length, 1);
  assert.equal(countRows(report.files[0]!.file), 20);
  assert.deepEqual(verifyBackupFile(report.files[0]!.file), { ok: true });
});

test('G-36：备份产物仍能过 integrity_check 且与源库行数一致（默认路径端到端）', async () => {
  const dataDir = path.join(ROOT, 'end-to-end');
  makeDb(path.join(dataDir, 'bot.db'), 60);
  makeDb(path.join(dataDir, 'runtime.db'), 3);

  const report = await backupDatabases({ dataDir });
  assert.equal(report.files.length, 2);
  for (const file of report.files) {
    assert.ok(file.bytes > 0);
    assert.deepEqual(verifyBackupFile(file.file), { ok: true }, `${file.target} 没通过 integrity_check`);
    const expected = file.target === 'bot.db' ? 60 : 3;
    assert.equal(countRows(file.file), expected, `${file.target} 的行数对不上`);
  }
});
