/**
 * 数据目录 / 默认端口的单一读取口（架构降熵第 4 批 / EG-5）。
 *
 * 所有会改环境变量的用例都在子进程里跑，避免与并行测试抢 `process.env`。
 * 不要改 `test/cli-doctor.test.ts` 里对 import `config.js` 守卫的既有期望。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FATAL = '[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。';
const prodPath = path.resolve(path.join(os.homedir(), '.pi-bot'));

function runEval(code: string, env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['--import', 'tsx', '-e', code], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  return {
    status: res.status,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function childEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

test('生产默认：未设 PI_BOT_TEST / PI_BOT_DATA 时与 productionDataDir（~/.pi-bot）对拍', () => {
  const code = `
    const { resolveDataDir, productionDataDir } = await import('./src/config-data-dir.ts');
    const resolved = resolveDataDir();
    if (resolved !== productionDataDir()) throw new Error('mismatch ' + resolved);
    console.log(resolved);
  `;
  const res = runEval(code, childEnv({ PI_BOT_TEST: '', PI_BOT_DATA: '' }));
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), prodPath);
});

test('PI_BOT_TEST=1 且 PI_BOT_DATA 为空：resolveDataDir / upgrade-backup / CLI 解析均拒绝', () => {
  const code = `
    const { resolveDataDir } = await import('./src/config-data-dir.ts');
    const backup = await import('./src/cli/upgrade-backup.ts');
    if (backup.resolveDataDir !== resolveDataDir) throw new Error('upgrade-backup.resolveDataDir 不是同一函数');
    try {
      resolveDataDir();
      console.log('UNEXPECTED_SUCCESS');
      process.exit(1);
    } catch (err) {
      console.error(err.message);
      process.exit(42);
    }
  `;
  const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: '' }));
  assert.equal(res.status, 42, res.stderr + res.stdout);
  assert.ok(res.stderr.includes(FATAL), res.stderr);
});

test('PI_BOT_TEST=1 且 PI_BOT_DATA 指向 ~/.pi-bot 或其子路径：拒绝，不落进家目录', () => {
  for (const data of [prodPath, path.join(prodPath, 'sub', 'dir')]) {
    const code = `
      const { resolveDataDir } = await import('./src/config-data-dir.ts');
      try {
        console.log(resolveDataDir());
        process.exit(1);
      } catch (err) {
        console.error(err.message);
        process.exit(43);
      }
    `;
    const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: data }));
    assert.equal(res.status, 43, `${data}: ${res.stderr}${res.stdout}`);
    assert.ok(res.stderr.includes(FATAL), res.stderr);
    assert.equal(res.stdout.includes(prodPath), false, '不得把生产路径打印成成功结果');
  }
});

test('PI_BOT_TEST=1 且显式参数指向生产目录：同样拒绝', () => {
  const code = `
    const { resolveDataDir } = await import('./src/config-data-dir.ts');
    try {
      resolveDataDir(${JSON.stringify(prodPath)});
      process.exit(1);
    } catch (err) {
      console.error(err.message);
      process.exit(44);
    }
  `;
  const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: '' }));
  assert.equal(res.status, 44, res.stderr);
  assert.ok(res.stderr.includes(FATAL), res.stderr);
});

test('PI_BOT_TEST=1：合法临时目录放行；显式 --data 优先于环境变量', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-data-dir-ok-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-data-dir-explicit-'));
  try {
    const code = `
      const { resolveDataDir } = await import('./src/config-data-dir.ts');
      const envDir = resolveDataDir();
      const explicit = resolveDataDir(${JSON.stringify(other)});
      console.log(JSON.stringify({ envDir, explicit }));
    `;
    const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: temp }));
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as { envDir: string; explicit: string };
    assert.equal(parsed.envDir, path.resolve(temp));
    assert.equal(parsed.explicit, path.resolve(other));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('upgrade-backup 只读路径：import 模块本身无副作用；resolveDataDir 与权威函数相同且仍守卫', () => {
  const code = `
    const backup = await import('./src/cli/upgrade-backup.ts');
    const { resolveDataDir } = await import('./src/config-data-dir.ts');
    if (backup.resolveDataDir !== resolveDataDir) throw new Error('not same function');
    console.log('imported');
    try {
      backup.resolveDataDir();
      process.exit(1);
    } catch (err) {
      console.error(err.message);
      process.exit(45);
    }
  `;
  const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: '' }));
  assert.equal(res.status, 45, res.stderr + res.stdout);
  assert.ok(res.stdout.includes('imported'), 'import upgrade-backup 不得在模块加载时抛错');
  assert.ok(res.stderr.includes(FATAL), res.stderr);
});

test('upgrade-backup.ts 源码不 import config.ts', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/cli/upgrade-backup.ts'), 'utf8');
  assert.equal(/from ['"][^'"]*config\.js['"]/.test(source), false);
  assert.equal(/from ['"][^'"]*config\.ts['"]/.test(source), false);
});

test('version 接口：dataDir / port 分别来自 PATHS.data 与 DEFAULTS.port，与解析函数对拍', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-version-dir-'));
  try {
    const code = `
      const { PATHS, DEFAULTS } = await import('./src/config.ts');
      const { resolveDataDir, resolvePort } = await import('./src/config-data-dir.ts');
      if (PATHS.data !== resolveDataDir()) throw new Error('PATHS.data mismatch');
      if (DEFAULTS.port !== resolvePort()) throw new Error('DEFAULTS.port mismatch');
      process.env.PI_BOT_NO_SERVE = '1';
      const { app } = await import('./src/server.ts');
      const res = await app.request('/api/system/version');
      const body = await res.json();
      console.log('VERSION_JSON:' + JSON.stringify({ dataDir: body.dataDir, port: body.port, expectedDir: PATHS.data, expectedPort: DEFAULTS.port }));
    `;
    const res = runEval(code, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: temp, PI_BOT_PORT: '3456', PI_BOT_NO_SERVE: '1' }));
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const line = res.stdout.split(/\r?\n/).find((row: string) => row.startsWith('VERSION_JSON:'));
    assert.ok(line, `missing VERSION_JSON in stdout: ${res.stdout}`);
    const parsed = JSON.parse(line.slice('VERSION_JSON:'.length)) as {
      dataDir: string;
      port: number;
      expectedDir: string;
      expectedPort: number;
    };
    assert.equal(parsed.dataDir, path.resolve(temp));
    assert.equal(parsed.dataDir, parsed.expectedDir);
    assert.equal(parsed.port, 3456);
    assert.equal(parsed.port, parsed.expectedPort);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolvePort：缺省 3210，显式参数优先，环境变量次之', () => {
  const code = `
    const { resolvePort, DEFAULT_PORT } = await import('./src/config-data-dir.ts');
    if (DEFAULT_PORT !== 3210) throw new Error('DEFAULT_PORT changed');
    console.log(JSON.stringify({
      fromEnv: resolvePort(),
      explicit: resolvePort(3999),
    }));
  `;
  const res = runEval(code, childEnv({ PI_BOT_PORT: '3501' }));
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { fromEnv: 3501, explicit: 3999 });

  const unset = runEval(
    `
      const { resolvePort } = await import('./src/config-data-dir.ts');
      console.log(String(resolvePort()));
    `,
    childEnv({ PI_BOT_PORT: undefined }),
  );
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(unset.stdout.trim(), '3210');
});

test('doctor 保留 options.dataDir 覆盖；无覆盖时走 resolveDataDir 守卫', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-doctor-override-'));
  try {
    const override = `
      const { runDoctor } = await import('./src/cli/doctor.ts');
      const result = await runDoctor({ dataDir: ${JSON.stringify(temp)}, port: 3999 });
      console.log(JSON.stringify({ path: result.dataDir.path, port: result.port.port }));
    `;
    // 子进程环境故意指到另一个目录，确认 options.dataDir 优先
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-doctor-env-'));
    try {
      const res = runEval(override, childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: other, PI_BOT_PORT: '3210' }));
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout.trim()) as { path: string; port: number };
      assert.equal(parsed.path, path.resolve(temp));
      assert.equal(parsed.port, 3999);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }

    const unguarded = runEval(
      `
        const { runDoctor } = await import('./src/cli/doctor.ts');
        await runDoctor();
        console.log('UNEXPECTED_SUCCESS');
      `,
      childEnv({ PI_BOT_TEST: '1', PI_BOT_DATA: '' }),
    );
    assert.notEqual(unguarded.status, 0);
    assert.ok((unguarded.stderr + unguarded.stdout).includes(FATAL));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
