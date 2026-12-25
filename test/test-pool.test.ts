import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { defaultBuildCommand, runTestPool } from '../scripts/test-pool.mjs';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-pool-'));
  tempDirs.push(d);
  return d;
}

/** Build a pool command that runs `node <scriptPath> <label>`. */
function nodeScriptCommand(scriptFor: (file: string) => string) {
  return (file: string) => ({
    command: process.execPath,
    args: [scriptFor(file)],
    env: {},
  });
}

test('defaultBuildCommand: uses current node + --import tsx + --test-force-exit and temp-cleanup preload', () => {
  const cmd = defaultBuildCommand('test/example.test.ts', { dataDir: '/tmp/example-data' });
  assert.equal(cmd.command, process.execPath);
  assert.deepEqual(cmd.args, [
    '--import',
    'tsx',
    '--test',
    '--test-force-exit',
    '--import',
    './test/helpers/tmp-cleanup.ts',
    'test/example.test.ts',
  ]);
  assert.equal(cmd.env?.PI_BOT_TEST, '1');
  assert.equal(cmd.env?.PI_BOT_DATA, '/tmp/example-data');
});

test('runTestPool: runs all files, collects exit codes, prints failure output, returns status', async () => {
  const dir = makeTempDir();
  const passScript = path.join(dir, 'pass.cjs');
  const failScript = path.join(dir, 'fail.cjs');
  fs.writeFileSync(passScript, 'console.log("PASS_OUT_" + process.argv[2]);\n');
  fs.writeFileSync(failScript, 'console.error("FAIL_OUT_MARKER");\nprocess.exit(3);\n');

  const outLog: string[] = [];
  const errLog: string[] = [];
  const res = await runTestPool({
    files: ['test/a.test.ts', 'test/b.test.ts'],
    cwd: dir,
    concurrency: 2,
    fileTimeoutMs: 10_000,
    totalTimeoutMs: 15_000,
    heartbeatMs: 0,
    printPassingOutput: true,
    buildCommand: (file) => ({
      command: process.execPath,
      args: [file === 'test/a.test.ts' ? passScript : failScript],
    }),
    log: (s) => outLog.push(s),
    logError: (s) => errLog.push(s),
  });

  assert.equal(res.status, 1);
  assert.equal(res.results.length, 2);
  assert.equal(res.results.find((r) => r.file === 'test/a.test.ts')?.status, 0);
  assert.equal(res.results.find((r) => r.file === 'test/b.test.ts')?.status, 3);
  assert.ok(outLog.some((s) => s.includes('test/a.test.ts PASS')));
  assert.ok(errLog.some((s) => s.includes('FAIL_OUT_MARKER')));
});

test('runTestPool: per-file timeout kills stuck child tree, prints running file names, still finishes healthy files', async () => {
  const dir = makeTempDir();
  const hangScript = path.join(dir, 'hang.cjs');
  const passScript = path.join(dir, 'ok.cjs');
  fs.writeFileSync(hangScript, 'setInterval(() => {}, 1000);\n');
  fs.writeFileSync(passScript, 'console.log("healthy done");\n');

  const outLog: string[] = [];
  const errLog: string[] = [];
  const start = Date.now();
  const res = await runTestPool({
    files: ['test/hang.test.ts', 'test/ok.test.ts'],
    cwd: dir,
    concurrency: 2,
    fileTimeoutMs: 600,
    totalTimeoutMs: 20_000,
    heartbeatMs: 0,
    printPassingOutput: false,
    buildCommand: nodeScriptCommand((file) => (file === 'test/hang.test.ts' ? hangScript : passScript)),
    log: (s) => outLog.push(s),
    logError: (s) => errLog.push(s),
  });
  const wallMs = Date.now() - start;

  assert.equal(res.status, 1);
  assert.equal(res.globalTimedOut, false);
  assert.ok(wallMs < 8000, `expected pool to finish quickly after per-file timeout, took ${wallMs}ms`);
  assert.equal(res.results.find((r) => r.file === 'test/hang.test.ts')?.timedOut, true);
  assert.equal(res.results.find((r) => r.file === 'test/ok.test.ts')?.status, 0);
  assert.ok(errLog.some((s) => s.includes('test/hang.test.ts') && s.includes('TIMEOUT')));
});

test('runTestPool: total timeout fires before per-file timeout, lists all running files, fails run', async () => {
  const dir = makeTempDir();
  const hangScript = path.join(dir, 'hang2.cjs');
  fs.writeFileSync(hangScript, 'setInterval(() => {}, 1000);\n');

  const errLog: string[] = [];
  const start = Date.now();
  const res = await runTestPool({
    files: ['test/h1.test.ts', 'test/h2.test.ts'],
    cwd: dir,
    concurrency: 2,
    fileTimeoutMs: 60_000,
    totalTimeoutMs: 700,
    heartbeatMs: 0,
    printPassingOutput: false,
    buildCommand: nodeScriptCommand(() => hangScript),
    log: () => {},
    logError: (s) => errLog.push(s),
  });
  const wallMs = Date.now() - start;

  assert.equal(res.status, 1);
  assert.equal(res.globalTimedOut, true);
  assert.ok(wallMs < 10_000, `expected global timeout to stop run quickly, took ${wallMs}ms`);
  const joined = errLog.join('\n');
  assert.match(joined, /GLOBAL TIMEOUT/);
  assert.ok(joined.includes('test/h1.test.ts') && joined.includes('test/h2.test.ts'), 'global timeout message must name running files');
});

test('runTestPool: resolves on child exit, not close — grandchild holding stdio pipe cannot hang the pool', async () => {
  const dir = makeTempDir();
  const parentScript = path.join(dir, 'pipe-holder-parent.cjs');
  const grandPidFile = path.join(dir, 'grand.pid');
  // Spawn a grandchild that inherits stdout and sleeps 30s; parent exits immediately.
  fs.writeFileSync(
    parentScript,
    [
      `const { spawn } = require('node:child_process');`,
      `const fs = require('node:fs');`,
      `const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] });`,
      `fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid));`,
      `g.unref();`,
      `console.log('parent exiting with grandchild alive');`,
    ].join('\n'),
  );

  const start = Date.now();
  const res = await runTestPool({
    files: ['test/pipe.test.ts'],
    cwd: dir,
    concurrency: 1,
    fileTimeoutMs: 10_000,
    totalTimeoutMs: 15_000,
    heartbeatMs: 0,
    printPassingOutput: false,
    buildCommand: (file) => ({ command: process.execPath, args: [file === 'test/pipe.test.ts' ? parentScript : ''] }),
    log: () => {},
    logError: () => {},
  });
  const wallMs = Date.now() - start;
  assert.equal(res.status, 0, 'grandchild holding stdout open must not cause failure or hang');
  assert.ok(wallMs < 4000, `should resolve right after parent exit, took ${wallMs}ms`);

  // Our group kill on exit must also have cleaned up the grandchild (same process group).
  if (process.platform !== 'win32') {
    const { execFileSync } = await import('node:child_process');
    const grandPid = Number(fs.readFileSync(grandPidFile, 'utf8'));
    const isGoneOrZombie = (): boolean => {
      try {
        const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(grandPid)], { encoding: 'utf8' }).trim();
        return stat.startsWith('Z');
      } catch {
        return true; // ESRCH: reaped
      }
    };
    let cleaned = isGoneOrZombie();
    for (let i = 0; i < 20 && !cleaned; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      cleaned = isGoneOrZombie();
    }
    if (!cleaned) {
      try { process.kill(grandPid, 'SIGKILL'); } catch {}
    }
    assert.equal(cleaned, true, 'grandchild left in the test process group must be killed');
  }
});

test('runTestPool: drains buffered stdout/stderr after exit so trailing failure line is never dropped', async () => {
  const dir = makeTempDir();
  const noisyFail = path.join(dir, 'noisy-fail.cjs');
  fs.writeFileSync(
    noisyFail,
    [
      `const chunk = 'X'.repeat(1024) + '\\n';`,
      `const payload = chunk.repeat(512) + 'FINAL_FAIL_LINE_MARKER\\n';`,
      `process.stdout.write(payload, () => process.exit(2));`,
    ].join('\n'),
  );

  const errLog: string[] = [];
  const res = await runTestPool({
    files: ['test/noisy.test.ts'],
    cwd: dir,
    concurrency: 1,
    fileTimeoutMs: 10_000,
    totalTimeoutMs: 15_000,
    heartbeatMs: 0,
    printPassingOutput: false,
    buildCommand: nodeScriptCommand(() => noisyFail),
    log: () => {},
    logError: (s) => errLog.push(s),
  });

  assert.equal(res.status, 1);
  assert.equal(res.results[0]?.status, 2);
  const joined = errLog.join('\n');
  assert.ok(joined.includes('FINAL_FAIL_LINE_MARKER'), 'last line before exit must survive in failure log');
});

test('runTestPool: detached grandchild holding pipe still cannot hang past the ~1s close drain cap', async () => {
  const dir = makeTempDir();
  const parentScript = path.join(dir, 'detached-pipe-parent.cjs');
  const grandPidFile = path.join(dir, 'detached-grand.pid');
  fs.writeFileSync(
    parentScript,
    [
      `const { spawn } = require('node:child_process');`,
      `const fs = require('node:fs');`,
      `const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });`,
      `fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid));`,
      `g.unref();`,
      `process.stdout.write('DETACHED_PARENT_FINAL\\n', () => process.exit(4));`,
    ].join('\n'),
  );

  const errLog: string[] = [];
  const start = Date.now();
  try {
    const res = await runTestPool({
      files: ['test/detached-pipe.test.ts'],
      cwd: dir,
      concurrency: 1,
      fileTimeoutMs: 10_000,
      totalTimeoutMs: 15_000,
      heartbeatMs: 0,
      printPassingOutput: false,
      buildCommand: nodeScriptCommand(() => parentScript),
      log: () => {},
      logError: (s) => errLog.push(s),
    });
    const wallMs = Date.now() - start;
    assert.equal(res.status, 1);
    assert.equal(res.results[0]?.status, 4);
    assert.ok(wallMs < 4000, `detached grandchild must not hang pool past drain cap, took ${wallMs}ms`);
    assert.ok(errLog.join('\n').includes('DETACHED_PARENT_FINAL'));
  } finally {
    if (fs.existsSync(grandPidFile)) {
      const pid = Number(fs.readFileSync(grandPidFile, 'utf8'));
      if (Number.isFinite(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  }
});
