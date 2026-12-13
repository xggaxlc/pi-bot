/**
 * 删除 Bot 被占用（规格 `scratch/win-bot-delete-lockers-spec.md` §3 / §5）：探测与结束的纯逻辑 + service。
 *
 * 全部跑在 Linux 上：Restart Manager 的输出用 fixture JSON 喂进来，「哪些 pid 能杀」用注入的 fake 断言。
 * Windows 真机要验的只剩「scan.ps1 的输出形状对不对」与端到端，那是 pi-bot-windows 的验收项（规格 §5）。
 *
 * 钉住的判据：
 *
 * 1. `isPathInside` 的 win32 语义（大小写、`/` 与 `\`、`bots/x` vs `bots/x2`）—— 判错的后果是「该关的 ACP
 *    会话没关，删 Bot 还是 EPERM」。
 * 2. 合并/排序/截断：同一 pid 只出现一次、files 并集、reason 取更强、kind 取更硬。
 * 3. 安全：self / pid ≤ 4 / 祖先链永不 `canKill`，`kill` 只接受新扫描里出现的 pid。
 * 4. `renameBotDir` 的平台策略：非 Windows 不重试、Windows 先等 500ms 重试一次、仍失败才 409。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

const { isPathInside, relativeToDir } = await import('../src/runtime/delete-lockers/paths.js');
const { buildLockers, parseScanReport, scanBotDirLockers } = await import('../src/runtime/delete-lockers/scan.js');
const { MAX_KILL_PIDS, parseKillPids, validateKillTargets } = await import('../src/runtime/delete-lockers/kill.js');
const { BotDirLockersService, LOCK_RETRY_DELAY_MS, lockedMessage } = await import(
  '../src/runtime/delete-lockers/service.js'
);
const { scanScriptPath } = await import('../src/runtime/delete-lockers/scan.js');

const DIR = 'C:\\Users\\tider\\pi-bot\\bots\\demo';
const SELF_PID = 700;

test('isPathInside：win32 比大小写与分隔符，但按分隔符对齐（bots/x 不含 bots/x2）', () => {
  // 同一个目录的三种写法
  assert.equal(isPathInside(DIR, 'c:\\users\\TIDER\\pi-bot\\bots\\demo', 'win32'), true);
  assert.equal(isPathInside(DIR, 'C:/Users/tider/pi-bot/bots/demo/home', 'win32'), true);
  assert.equal(isPathInside(`${DIR}\\`, `${DIR}\\home\\a.txt`, 'win32'), true);
  // 只差一个字符的兄弟目录不是「里面」
  assert.equal(isPathInside(DIR, 'C:\\Users\\tider\\pi-bot\\bots\\demo2', 'win32'), false);
  assert.equal(isPathInside(DIR, 'C:\\Users\\tider\\pi-bot\\bots\\demo2\\home', 'win32'), false);
  // 上级不是「里面」
  assert.equal(isPathInside(DIR, 'C:\\Users\\tider\\pi-bot\\bots', 'win32'), false);
  assert.equal(isPathInside(DIR, '', 'win32'), false);
  // 盘符根本身
  assert.equal(isPathInside('C:\\', 'C:\\Users', 'win32'), true);
  assert.equal(isPathInside('D:\\', 'C:\\Users', 'win32'), false);
});

test('isPathInside / relativeToDir：posix 行为照旧', () => {
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x2', 'linux'), false);
  assert.equal(isPathInside('/w/bots/x', '/w/bots', 'linux'), false);
  assert.equal(relativeToDir('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), 'home/a.txt');
  assert.equal(relativeToDir(DIR, `${DIR}\\home\\a.txt`, 'win32'), 'home/a.txt');
});

/** 一份形状正确、内容刁钻的 `scan.ps1` 输出：重复 pid、多种证据、祖先、系统进程、越界 pid。 */
function fixtureReport() {
  return {
    ok: true,
    dir: DIR,
    truncated: true,
    ancestors: [SELF_PID, 600, 4],
    processes: [
      {
        pid: 4242,
        parentPid: 700,
        name: 'mcode.exe',
        exePath: 'C:\\Tools\\mcode.exe',
        commandLine: 'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\demo',
        startedAt: '2026-01-01T00:00:00.000Z',
        reasons: ['handle', 'command-line'],
        files: ['home/a.txt', 'home/b.txt'],
      },
      // 同一个 pid 再来一次：files 取并集，reason 不许降级
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: ['home/c.txt', 'C:\\Users\\tider\\pi-bot\\bots\\demo\\home\\d.txt'] },
      { pid: 5555, name: 'Code.exe', reasons: ['command-line'], files: [] },
      { pid: 3, name: 'System', reasons: ['handle'], files: [] },
      { pid: 600, name: 'explorer.exe', reasons: ['command-line'], files: [] },
      { pid: -1, name: 'bogus' },
      { pid: 0, name: 'bogus' },
    ],
  };
}

test('parseScanReport：形状不对返回 undefined，合法 fixture 归一化（越界 pid 丢掉）', () => {
  assert.equal(parseScanReport(undefined), undefined);
  assert.equal(parseScanReport('nope'), undefined);
  assert.equal(parseScanReport({ dir: DIR }), undefined, '没有 ok 字段就当解析失败');
  assert.equal(parseScanReport({ ok: 'yes' }), undefined);

  const report = parseScanReport(fixtureReport());
  assert.ok(report);
  assert.equal(report!.ok, true);
  assert.equal(report!.truncated, true);
  assert.deepEqual(report!.ancestors, [SELF_PID, 600, 4]);
  assert.equal(report!.processes!.length, 5, 'pid 为 -1 / 0 的两条无效条目应当被丢掉');
  assert.deepEqual(report!.processes![0].reasons, ['handle', 'command-line']);
});

test('buildLockers：合并、排序、files 并集与相对化、kind/reason 取更强、截断', () => {
  const report = parseScanReport(fixtureReport())!;
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    ancestors: report.ancestors,
    processes: report.processes,
    platformSessions: [
      // 同一个 pid：平台会话 + RM 命中 → 仍然是 platform，但 reason 升级成 handle
      { pid: 4242, cwd: `${DIR}\\home`, agentId: 'mcode', sessionId: 's-1' },
      // 只在平台记录里出现：cwd 占用，RM 看不到
      { pid: 8888, cwd: DIR, agentId: 'mcode', sessionId: 's-2' },
    ],
    platform: 'win32',
  });

  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason]),
    [
      [4242, 'platform', 'handle'],
      [8888, 'platform', 'cwd'],
      [3, 'external', 'handle'],
      [5555, 'possible', 'command-line'],
      [600, 'self', 'command-line'],
    ],
    '顺序：platform → external → possible → self，同类按 pid 升序',
  );

  const merged = lockers.find((locker) => locker.pid === 4242)!;
  // 去重 + 并集 + 绝对路径相对化 + 最多 5 个
  assert.deepEqual(merged.files, ['home/a.txt', 'home/b.txt', 'home/c.txt', 'home/d.txt']);
  assert.equal(merged.name, 'mcode.exe', 'RM/CIM 报上来的真实进程名盖掉 platform 的占位名');
  assert.equal(merged.note, 'pi-bot 的 ACP 进程');
  assert.equal(merged.exePath, 'C:\\Tools\\mcode.exe');
  assert.equal(merged.canKill, true);

  const sessionOnly = lockers.find((locker) => locker.pid === 8888)!;
  assert.equal(sessionOnly.name, 'pi-bot');
  assert.equal(sessionOnly.reason, 'cwd');

  // 安全：pid ≤ 4 与祖先链永不 canKill
  assert.equal(lockers.find((locker) => locker.pid === 3)!.canKill, false);
  assert.equal(lockers.find((locker) => locker.pid === 600)!.canKill, false);
  assert.equal(lockers.find((locker) => locker.pid === 5555)!.canKill, true);
  assert.equal(lockers.find((locker) => locker.pid === 5555)!.note, '命令行里出现了这个目录');
  // 候选清单里没有自己（`-SelfPid` 不在 processes 里，它的信息靠 ancestors 链描述），
  // 但即使它出现了也只能是 `self` + `canKill:false` —— 见下一条用例。
});

test('buildLockers：命令行截断到 300 字符，files 最多 5 个', () => {
  const longCommandLine = `Code.exe ${'x'.repeat(400)}`;
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    processes: [
      {
        pid: 9001,
        name: 'Code.exe',
        reasons: ['handle'],
        commandLine: longCommandLine,
        files: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      },
    ],
    platform: 'win32',
  });
  assert.equal(lockers[0].commandLine!.length, 300);
  assert.equal(lockers[0].files.length, 5);
  assert.deepEqual(lockers[0].files, ['a', 'b', 'c', 'd', 'e']);
});

test('buildLockers：自己 / 祖先即使被 RM 报成 handle，也只能是 self + 不能结束', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    ancestors: [SELF_PID, 600],
    processes: [
      { pid: SELF_PID, name: 'node.exe', reasons: ['handle'] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'] },
    ],
    platform: 'win32',
  });
  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [
      [600, 'self', 'handle', false],
      [SELF_PID, 'self', 'handle', false],
    ],
  );
});

test('parseKillPids：只接受 1–20 个正整数，去重保序', () => {
  assert.deepEqual(parseKillPids([12, 34, 12]), { ok: true, pids: [12, 34] });
  for (const bad of [undefined, null, [], '1234', [0], [-5], [1.5], ['1234'], [Number.NaN], {}]) {
    assert.equal(parseKillPids(bad).ok, false, `应当拒绝 ${JSON.stringify(bad)}`);
  }
  const tooMany = Array.from({ length: MAX_KILL_PIDS + 1 }, (_, index) => 100 + index);
  assert.equal(parseKillPids(tooMany).ok, false);
  assert.equal(parseKillPids(tooMany.slice(0, MAX_KILL_PIDS)).ok, true);
});

test('validateKillTargets：不在新扫描里 / canKill:false / self / 祖先 / pid≤4 全部拒绝', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    ancestors: [SELF_PID, 600],
    processes: [
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'] },
      { pid: 5555, name: 'Code.exe', reasons: ['command-line'] },
      { pid: 600, name: 'explorer.exe', reasons: ['command-line'] },
      { pid: 3, name: 'System', reasons: ['handle'] },
    ],
    platform: 'win32',
  });
  const { accepted, rejected } = validateKillTargets([4242, 600, 3, 777, SELF_PID, 5555], lockers, SELF_PID);
  assert.deepEqual(accepted.map((locker) => locker.pid), [4242, 5555]);
  assert.deepEqual(rejected.map((failure) => failure.pid), [600, 3, 777, SELF_PID]);
  for (const failure of rejected) assert.ok(failure.message.length > 0);
});

/** 一套可控的 deps：扫描结果固定，`taskkill` 只记下被调的 pid。 */
function fakeService(overrides: {
  platform?: NodeJS.Platform;
  alive?: Set<number>;
  killFailures?: Set<number>;
  keepAlive?: Set<number>;
  scanReport?: unknown;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  const killed: number[] = [];
  const alive = overrides.alive ?? new Set<number>();
  const clock = { value: 0 };
  const service = new BotDirLockersService({
    platform: overrides.platform ?? 'win32',
    botDir: () => DIR,
    runPowerShellScan: async () => ({ ok: true, report: parseScanReport(overrides.scanReport ?? fixtureReport()) }),
    getPlatformSessionLockers: async () => [],
    killProcessTree: async (pid: number) => {
      // taskkill 没成功（权限不足等）：进程不动。
      if (overrides.killFailures?.has(pid)) return false;
      killed.push(pid);
      // taskkill 说成功但进程还在（还没退干净）：用来验「等 4s 之后判失败」那条。
      if (!overrides.keepAlive?.has(pid)) alive.delete(pid);
      return true;
    },
    isAlive: (pid: number) => alive.has(pid),
    now: overrides.now ?? (() => (clock.value += 100)),
    sleep: overrides.sleep ?? (async () => {}),
    selfPid: SELF_PID,
  });
  return { service, killed };
}

test('service.scan：非 Windows 只回 supported:false，不跑 PowerShell', async () => {
  let ran = false;
  const service = new BotDirLockersService({
    platform: 'linux',
    botDir: () => DIR,
    runPowerShellScan: async () => {
      ran = true;
      return { ok: true, report: parseScanReport(fixtureReport()) };
    },
    getPlatformSessionLockers: async () => [],
    selfPid: SELF_PID,
    now: () => 1,
  });
  const scan = await service.scan('demo');
  assert.equal(scan.supported, false);
  assert.deepEqual(scan.lockers, []);
  assert.equal(scan.error, '只有 Windows 支持枚举占用进程');
  assert.equal(scan.scannedAt, 1);
  assert.equal(ran, false);
});

test('service.scan：PowerShell 挂了也把平台会话列出来（supported:false + 人话 error）', async () => {
  const service = new BotDirLockersService({
    platform: 'win32',
    botDir: () => DIR,
    runPowerShellScan: async () => ({ ok: false, error: '枚举占用进程失败（服务端日志里有原文）' }),
    getPlatformSessionLockers: async () => [{ pid: 8888, cwd: `${DIR}\\home`, agentId: 'mcode', sessionId: 's' }],
    selfPid: SELF_PID,
    now: () => 1,
  });
  const scan = await service.scan('demo');
  assert.equal(scan.supported, false);
  assert.equal(scan.lockers.length, 1);
  assert.equal(scan.lockers[0].pid, 8888);
  assert.equal(scan.lockers[0].reason, 'cwd');
  assert.match(scan.error ?? '', /枚举占用进程失败/);
});

test('service.kill：只对合法 pid 调 taskkill，非法/自身/祖先逐项进 failed', async () => {
  const { service, killed } = fakeService({ alive: new Set([4242, 5555, 600]) });
  const result = await service.kill('demo', [4242, 600, SELF_PID, 9999]);
  assert.deepEqual(killed, [4242], '只有 4242 在新扫描里且 canKill');
  assert.deepEqual(result.killed, [4242]);
  assert.deepEqual(
    result.failed.map((failure) => failure.pid),
    [600, SELF_PID, 9999],
    '逐项失败按请求顺序回，界面才能逐行回填',
  );
  assert.equal(result.ok, false);
});

test('service.kill：进程没退出 / taskkill 报错 → 逐项 failed；全部成功时 ok:true', async () => {
  const stubborn = fakeService({ alive: new Set([4242]), keepAlive: new Set([4242]) });
  // taskkill 说成功但进程还在（时钟照走）→ 等到 4s 上限才判失败
  const result = await stubborn.service.kill('demo', [4242]);
  assert.deepEqual(result.killed, []);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /没有退出/);

  const denied = fakeService({ alive: new Set([5555]), killFailures: new Set([5555]) });
  const deniedResult = await denied.service.kill('demo', [5555]);
  assert.deepEqual(deniedResult.killed, []);
  assert.match(deniedResult.failed[0].message, /权限不足/);

  const clean = fakeService({ alive: new Set([5555]) });
  const ok = await clean.service.kill('demo', [5555]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.killed, [5555]);
  assert.deepEqual(ok.failed, []);
});

test('service.kill：pid 数组非法 → 抛 InvalidKillPidsError', async () => {
  const { service, killed } = fakeService({});
  await assert.rejects(() => service.kill('demo', []), /pids/);
  assert.deepEqual(killed, []);
});

test('service.kill：整体 10s 预算用完就收手，剩下的逐项报超时', async () => {
  const killedPids: number[] = [];
  const clock = { value: 0 };
  const service = new BotDirLockersService({
    platform: 'win32',
    botDir: () => DIR,
    runPowerShellScan: async () => ({ ok: true, report: parseScanReport(fixtureReport()) }),
    getPlatformSessionLockers: async () => [],
    killProcessTree: async (pid: number) => {
      killedPids.push(pid);
      return true;
    },
    // 永远活着 + 每次读表跳 6s：第一个 pid 等完就把整体 10s 预算用光了。
    isAlive: () => true,
    now: () => (clock.value += 6_000),
    sleep: async () => {},
    selfPid: SELF_PID,
  });
  const result = await service.kill('demo', [4242, 5555]);
  assert.deepEqual(killedPids, [4242], '整体预算用完之后不许再往 taskkill 上浇');
  assert.deepEqual(
    result.failed.map((failure) => failure.pid),
    [4242, 5555],
  );
  assert.match(result.failed[1].message, /超时/);
});

test('service.kill：枚举失败且一个占用者都列不出来 → 一个都不杀，逐项回人话', async () => {
  const { service, killed } = fakeService({ platform: 'linux' });
  const result = await service.kill('demo', [4242, 5555]);
  assert.deepEqual(killed, [], '没有新证据就没有授权');
  assert.deepEqual(result.killed, []);
  assert.deepEqual(
    result.failed.map((failure) => failure.pid),
    [4242, 5555],
  );
  assert.match(result.failed[0].message, /枚举失败/);
  assert.equal(result.ok, false);
});

test('renameBotDir：非 Windows 只试一次，直接把原错误交回去（今天的 500 文案）', async () => {
  let attempts = 0;
  let slept = 0;
  const { service } = fakeService({ platform: 'linux', sleep: async () => { slept += 1; } });
  const outcome = await service.renameBotDir('demo', () => {
    attempts += 1;
    throw Object.assign(new Error("EPERM: operation not permitted, rename '/w/bots/demo'"), { code: 'EPERM' });
  });
  assert.equal(attempts, 1);
  assert.equal(slept, 0, '非 Windows 不重试：行为要与今天逐字一致');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.kind, 'failed');
});

test('renameBotDir：Windows 先等 500ms 重试一次，第二次成功就不算被占用', async () => {
  const delays: number[] = [];
  const { service } = fakeService({ sleep: async (ms) => { delays.push(ms); } });
  let attempts = 0;
  const outcome = await service.renameBotDir('demo', () => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  assert.deepEqual(delays, [LOCK_RETRY_DELAY_MS]);
  assert.equal(attempts, 2);
  assert.deepEqual(outcome, { ok: true });
});

test('renameBotDir：Windows 两次都 EPERM → 409 分支（扫描 + 文案 + lockers）', async () => {
  const { service } = fakeService({});
  const permissionError = Object.assign(new Error("EBUSY: resource busy or locked, rename 'demo'"), {
    code: 'EBUSY',
  });
  const outcome = await service.renameBotDir('demo', () => {
    throw permissionError;
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok || outcome.kind !== 'locked') throw new Error('应当是 locked 分支');
  assert.equal(outcome.code, 'bot_dir_locked');
  assert.equal(outcome.detail, permissionError.message);
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.error, lockedMessage(outcome.lockers.length));
  assert.deepEqual(outcome.lockers.map((locker) => locker.pid), [3, 4242, 5555, 600]);
});

test('renameBotDir：Windows 上的非占用错误码走 failed（维持今天的 500）', async () => {
  const { service } = fakeService({});
  const outcome = await service.renameBotDir('demo', () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.kind, 'failed');
});

test('lockedMessage：扫得到人报数，扫不到人给下一步', () => {
  assert.match(lockedMessage(2), /2 个进程占用/);
  assert.match(lockedMessage(0), /没能确定是哪个进程/);
});

test('scan.ps1 与 scan.js 同目录（`import.meta.url` 定位，不靠 cwd）', () => {
  assert.equal(path.basename(scanScriptPath()), 'scan.ps1');
  assert.match(scanScriptPath(), /runtime[\\/]delete-lockers[\\/]scan\.ps1$/);
});

test('WarmSessionPool.sessionsUnderDir：只认 cwd 真的在这个目录里的会话（bots/x 不含 bots/x2）', async () => {
  const { WarmSessionPool } = await import('../src/runtime/acp/process-pool.js');
  const pool = new WarmSessionPool(60_000, 8, () => 0);
  const entry = (key: string, pid: number, cwd: string, overrides: Record<string, unknown> = {}) =>
    ({
      key,
      agentId: 'mcode',
      sessionId: key,
      cwd,
      child: { pid, exitCode: null, signalCode: null, once: () => undefined, ...overrides },
    }) as never;

  await pool.register('inside', entry('inside', 111, '/w/bots/x/home'));
  await pool.register('sibling', entry('sibling', 222, '/w/bots/x2/home'));
  await pool.register('exited', entry('exited', 333, '/w/bots/x/home', { exitCode: 0 }));

  assert.deepEqual(
    pool.sessionsUnderDir('/w/bots/x').map((session) => session.pid),
    [111],
    '兄弟目录与已经退出的子进程都不能算「占着这个目录」',
  );
});

test('scanBotDirLockers：报告 ok:false 时不当 500，只回 supported:false + error', async () => {
  const scan = await scanBotDirLockers(DIR, {
    platform: 'win32',
    runPowerShellScan: async () => ({ ok: false, error: '枚举占用进程失败（服务端日志里有原文）' }),
    getPlatformSessionLockers: async () => [],
    selfPid: SELF_PID,
    now: () => 5,
  });
  assert.equal(scan.supported, false);
  assert.equal(scan.error, '枚举占用进程失败（服务端日志里有原文）');
  assert.deepEqual(scan.lockers, []);
});
