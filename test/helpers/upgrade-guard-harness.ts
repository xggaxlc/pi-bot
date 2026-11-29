import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

import type { execGit } from '../../src/cli/update.js';
import type { BoardTask } from '../../src/domain/types.js';
import { createEmptyLedger } from './workitems-ledger.js';

/** Every temp directory a test creates; removed once at the end instead of in each `finally`. */
export const tempDirs: string[] = [];

export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupUpgradeGuardTemps(): void {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- fixtures

export interface HarnessTaskSeed {
  id: number;
  /** Real harness statuses only: the `tasks.status` CHECK constraint rejects anything else. */
  status: 'pending' | 'running' | 'waiting' | 'sleeping' | 'completing' | 'terminal';
  /** 解码后的任务 kind（pi-bot 传给 durable 的那个值，如 `app.routine`）。默认按 durable 的写法存成 JSON 编码。 */
  kind?: string;
  /** 直接写进 `tasks.kind` 列的原文：老库 / 最小形状，以及不是合法 JSON 的怪值。 */
  rawKind?: string;
  /** 任务的 `record` 单元格，默认 `{ id }`。`app.routine` 的相位在 `state.checkpoint.phase` 里。 */
  record?: unknown;
  conversationId?: number;
}

export interface BoardTaskSeed {
  id: string;
  title: string;
  /** The board's own view; the harness status is what decides, this is just what the user sees. */
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  createdAt?: number;
}

export interface DataDirSeed {
  /** Written as `bots/<id>/bot.yaml`, the way the platform stores it. */
  bots?: { id: string; name: string }[];
  boardTasks?: BoardTaskSeed[];
  tasks?: HarnessTaskSeed[];
  /** Rows in a throwaway `marker` table, so a test can tell the live file from the restored copy. */
  markers?: string[];
  /** Skip creating `bot.db` at all (a fresh data directory). */
  withoutBotDb?: boolean;
  /** Skip creating `runtime.db` at all (a data directory that never ran the harness). */
  withoutRuntimeDb?: boolean;
}

/**
 * A data directory shaped like a real one: `bot.db` through the real store (so the queries the guard
 * issues are the ones production sees) and `runtime.db` through pi-durable's own migrations.
 */
export async function makeDataDir(seed: DataDirSeed = {}): Promise<string> {
  const dataDir = tempDir('pi-bot-upgrade-guard-data-');

  if (!seed.withoutBotDb) {
    const { BotDb } = await import('../../src/db.js');
    const store = new BotDb(path.join(dataDir, 'bot.db'));
    try {
      store.db.exec('CREATE TABLE IF NOT EXISTS marker (v TEXT NOT NULL)');
      for (const value of seed.markers ?? []) store.db.prepare('INSERT INTO marker (v) VALUES (?)').run(value);
      // 看板行写 `work_items`（C1-f2 工单 D；`upgrade-guard.readLedger` 读的就是这张表）。走真实的
      // `upsertTask`，列映射与产品一致；`work_items` 的 schema 由 `createEmptyLedger()` 补齐。
      createEmptyLedger(store.db);
      for (const task of seed.boardTasks ?? []) {
        store.upsertTask({
          id: task.id,
          title: task.title,
          spec: 'spec',
          priority: 'normal',
          status: task.status as BoardTask['status'],
          fromBotId: 'b-from',
          fromConversationId: 'c-from',
          toBotId: task.botId,
          conversationId: null,
          runtimeTaskId: task.runtimeTaskId,
          depth: 1,
          progress: '',
          result: '',
          error: '',
          createdAt: task.createdAt ?? 1_700_000_000_000,
          updatedAt: task.createdAt ?? 1_700_000_000_000,
          completedAt: null,
        });
      }
    } finally {
      store.close();
    }
  }

  for (const bot of seed.bots ?? []) {
    fs.mkdirSync(path.join(dataDir, 'bots', bot.id), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'bots', bot.id, 'bot.yaml'), `id: ${bot.id}\nname: ${bot.name}\n`, 'utf8');
  }

  if (!seed.withoutRuntimeDb) {
    const runtimeDb = path.join(dataDir, 'runtime.db');
    // Migrations are durable's; inserting after closing its storage keeps the file byte-identical to one
    // the harness wrote (WAL + STRICT tables + the status CHECK constraint).
    const storage = await openNodeSqliteStorage(runtimeDb);
    await storage.close();
    if ((seed.tasks ?? []).length > 0) {
      const db = new DatabaseSync(runtimeDb);
      try {
        const insert = db.prepare(
          `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
           VALUES (?, ?, ?, ?, 0, 0, ?)`,
        );
        for (const task of seed.tasks ?? []) {
          insert.run(
            task.id,
            task.conversationId ?? 1,
            // pi-durable 的 `tasks.kind` 是 **JSON 编码**过的字符串（`"app.routine"`，前后带引号；见 durable 的
            // `dist/storage/store/tables.js`）。夹具按它的写法来 —— 存裸值等于测一种真库里不存在的形状，
            // G-alarm 那个 `row.kind === 'app.routine'` 恒假就是这么漏过去的。
            task.rawKind ?? JSON.stringify(task.kind ?? 'pi.agent'),
            task.status,
            JSON.stringify(task.record ?? { id: task.id }),
          );
        }
      } finally {
        db.close();
      }
    }
  }

  return dataDir;
}

/** Rows of the `marker` table as they are on disk right now. */
export function readMarkers(dataDir: string): string[] {
  const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
  try {
    return (db.prepare('SELECT v FROM marker ORDER BY rowid').all() as { v: string }[]).map((row) => row.v);
  } finally {
    db.close();
  }
}

export interface FakeGit {
  calls: string[][];
  fn: typeof execGit;
}

/** Records every git invocation and pretends it worked; used where the pipeline must not touch git at all. */
export function fakeGit(): FakeGit {
  const calls: string[][] = [];
  const fn = ((args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  }) as typeof execGit;
  return { calls, fn };
}

export interface FakeCommand {
  calls: { cmd: string; args: string[]; cwd: string }[];
  fn: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Records `npm ci` / `npm run typecheck` / `npm run build:web` without spawning anything. */
export function fakeCommand(): FakeCommand {
  const calls: FakeCommand['calls'] = [];
  const fn: FakeCommand['fn'] = async (cmd, args, cwd) => {
    calls.push({ cmd, args, cwd });
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, fn };
}

export interface FakeService {
  calls: number;
  /** What the fake does on each call, in order; `undefined` means "just succeed". */
  onCall?: (call: number) => void;
  fn: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
}

export function fakeService(onCall?: (call: number) => void): FakeService {
  const state: FakeService = {
    calls: 0,
    onCall,
    fn: async () => {
      state.calls += 1;
      state.onCall?.(state.calls);
      return { ok: true, message: `假重启 #${state.calls}` };
    },
  };
  return state;
}

export interface FakeProbe {
  calls: number;
  fn: (port: number, timeoutMs?: number) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * A health probe that answers `healthy()` on every attempt.
 *
 * `probeTimeoutMs` is set to tens of milliseconds in these tests: `waitForHealth()` waits on the real
 * clock on purpose, so a short window is what keeps the rollback test fast.
 */
export function fakeProbe(healthy: () => boolean): FakeProbe {
  const state: FakeProbe = {
    calls: 0,
    fn: async () => {
      state.calls += 1;
      return healthy() ? { ok: true } : { ok: false, error: '连接被拒绝 (测试注入)' };
    },
  };
  return state;
}

/** A repo the pipeline can really fetch into: a local bare remote plus a clone acting as the live tree. */
export interface FakeRepo {
  seed: string;
  remote: string;
  target: string;
}

export function gitExec(args: string, cwd: string): string {
  return child_process.execSync(`git ${args}`, { cwd, stdio: 'ignore', encoding: 'utf8' });
}

export function makeRepo(files: Record<string, string>): FakeRepo {
  const base = tempDir('pi-bot-upgrade-guard-git-');
  const remote = path.join(base, 'remote.git');
  const seed = path.join(base, 'seed');
  const target = path.join(base, 'target');

  child_process.execSync(`git init --bare "${remote}"`, { stdio: 'ignore' });
  fs.mkdirSync(seed);
  gitExec('init', seed);
  gitExec('config user.email "test@example.com"', seed);
  gitExec('config user.name "Test Runner"', seed);
  writeFiles(seed, files);
  gitExec('add -A', seed);
  gitExec('commit -m "init"', seed);
  gitExec(`remote add origin "${remote}"`, seed);
  gitExec('push origin master', seed);

  child_process.execSync(`git clone "${remote}" "${target}"`, { stdio: 'ignore' });
  gitExec('config user.email "test@example.com"', target);
  gitExec('config user.name "Test Runner"', target);
  return { seed, remote, target };
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
}

/** Commit on top of the seed and push it, i.e. "a new version is available". */
export function pushChange(repo: FakeRepo, files: Record<string, string>, message: string): void {
  writeFiles(repo.seed, files);
  gitExec('add -A', repo.seed);
  gitExec(`commit -m "${message}"`, repo.seed);
  gitExec('push origin master', repo.seed);
}

export function headOf(dir: string): string {
  return child_process.execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** A target directory that is not a git repo: enough for the cases that must stop before git. */
export function makePlainDir(): string {
  const dir = tempDir('pi-bot-upgrade-guard-plain-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  return dir;
}
