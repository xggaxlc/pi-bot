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
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const { isPathInside, relativeToDir } = await import('../src/runtime/delete-lockers/paths.js');
const { buildLockers, commandLineMentionsDir, parseScanReport, scanBotDirLockers } = await import(
  '../src/runtime/delete-lockers/scan.js'
);
const { MAX_KILL_PIDS, parseKillPids, validateKillTargets } = await import('../src/runtime/delete-lockers/kill.js');
const { BotDirLockersService, LOCK_RETRY_DELAY_MS, lockedMessage } = await import(
  '../src/runtime/delete-lockers/service.js'
);
const { scanScriptPath } = await import('../src/runtime/delete-lockers/scan.js');

/**
 * 换行归一：CRLF → LF。只动 CRLF 里的 `\r`，单个 `\r`（老 Mac）与其它字节原样保留。
 *
 * 为什么需要：`scan.ps1` 的断言判据（`continue\n`、`^...$` 等）都是按 LF 写的，而 Windows 工作树
 * `core.autocrlf=true` 会把 checkout 写成 CRLF —— 脚本本身没问题，是读源码的测试误红。
 */
function normalizeScriptNewlines(raw: string): string {
  return raw.replace(/\r\n/g, '\n');
}

/** 读脚本源码：统一成 LF 再断言（Windows 的 core.autocrlf 会把工作树写成 CRLF）。 */
function readScriptSource(): string {
  return normalizeScriptNewlines(fs.readFileSync(scanScriptPath(), 'utf8'));
}

const DIR = 'C:\\Users\\tider\\pi-bot\\bots\\demo';
const SELF_PID = 700;

test('isPathInside：win32 比大小写与分隔符，但按分隔符对齐（bots/x 不含 bots/x2）', () => {
  // 同一个目录的三种写法
  assert.equal(isPathInside(DIR, 'c:\\users\\TIDER\\pi-bot\\bots\\demo', 'win32'), true);
  assert.equal(isPathInside(DIR, `${DIR.replace(/\\/g, '/')}/home`, 'win32'), true);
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

test('isPathInside：win32 先归一化 `.` 与 `..`（目录外的写法骗不过去，P2-7）', () => {
  // `..` 逃出去：字符串前缀看着像在 demo 里，磁盘上是兄弟目录 demo2
  assert.equal(isPathInside(DIR, `${DIR}\\..\\demo2`, 'win32'), false);
  assert.equal(isPathInside(DIR, `${DIR}\\..\\demo2\\home`, 'win32'), false);
  assert.equal(isPathInside(DIR, `${DIR}\\home\\..\\..\\..`, 'win32'), false);
  // 绕一圈回到原处：仍算在里面
  assert.equal(isPathInside(DIR, `${DIR}\\home\\..\\home\\a.txt`, 'win32'), true);
  // `.` 段两种写法是同一个目录（相等 → 里面）
  assert.equal(isPathInside('C:\\a\\b\\.\\c', 'C:\\a\\b\\c', 'win32'), true);
  assert.equal(isPathInside('C:\\a\\b\\c', 'C:\\a\\b\\.\\c', 'win32'), true);
  // posix 侧同样先归一化；末尾分隔符不影响「相等」
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x/../x2', 'linux'), false);
  assert.equal(isPathInside('/w/bots/x/', '/w/bots/x', 'linux'), true);
});

test('isPathInside：win32 去掉 `\\?\` / `\??\` 命名空间前缀后再比较（#905 顺手 P2-2）', () => {
  assert.equal(isPathInside(DIR, `\\\\?\\${DIR}\\home`, 'win32'), true);
  assert.equal(isPathInside(DIR, `\\??\\${DIR}\\home`, 'win32'), true);
  assert.equal(isPathInside(`\\\\?\\${DIR}`, `\\\\?\\${DIR}\\home`, 'win32'), true);
  assert.equal(isPathInside(`\\??\\${DIR}`, `\\??\\${DIR}\\home`, 'win32'), true);
  assert.equal(isPathInside(DIR, `\\\\?\\${DIR}2\\home`, 'win32'), false, '前缀不改变兄弟目录边界');
  assert.equal(isPathInside(DIR, `\\??\\${DIR}\\..\\demo2\\home`, 'win32'), false, '前缀下 `..` 逃出仍拒绝');
  assert.equal(
    isPathInside('\\\\srv\\share\\bots\\demo', '\\\\?\\UNC\\srv\\share\\bots\\demo\\home', 'win32'),
    true,
    '`\\?\UNC\` 前缀还原成 UNC 路径比较',
  );
});

test('isPathInside / relativeToDir：posix 行为照旧', () => {
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x2', 'linux'), false);
  assert.equal(isPathInside('/w/bots/x', '/w/bots', 'linux'), false);
  assert.equal(relativeToDir('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), 'home/a.txt');
  assert.equal(relativeToDir(DIR, `${DIR}\\home\\a.txt`, 'win32'), 'home/a.txt');
});

test('relativeToDir：目录外的绝对路径回空串，相对路径原样给（P2-6）', () => {
  assert.equal(relativeToDir(DIR, 'C:\\other\\secret.txt', 'win32'), '', '别的目录的文件不该进 files');
  assert.equal(relativeToDir(DIR, 'C:\\Users\\tider\\pi-bot\\bots\\demo2\\home\\a.txt', 'win32'), '', '兄弟目录也不行');
  assert.equal(relativeToDir(DIR, 'D:\\bots\\demo\\home\\a.txt', 'win32'), '', '盘符不同也不行');
  // 已经是相对路径（`scan.ps1` 输出的就是这个形状）：原样给，分隔符统一成 `/`
  assert.equal(relativeToDir(DIR, 'home\\a.txt', 'win32'), 'home/a.txt');
  assert.equal(relativeToDir(DIR, 'home\\sub\\b.txt', 'win32'), 'home/sub/b.txt');
  // 相对路径借 `..` 往上爬：不许可
  assert.equal(relativeToDir(DIR, '..\\demo2\\home\\a.txt', 'win32'), '');
  assert.equal(relativeToDir('/w/bots/x', '/other/secret.txt', 'linux'), '');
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

test('parseScanReport：reasons 认 `cwd`，`cwd` 字段原样解析（服务端复核用）', () => {
  const report = parseScanReport({
    ok: true,
    dir: DIR,
    processes: [
      { pid: 6666, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home` },
      { pid: 6667, name: 'node.exe', reasons: ['handle', 'cwd', 'bogus'], cwd: `${DIR}\\home` },
      { pid: 6668, name: 'node.exe', reasons: ['cwd'], cwd: '   ' },
    ],
  })!;
  assert.deepEqual(report.processes![0].reasons, ['cwd'], '`cwd` 必须在 reasons 白名单里，不许被过滤掉');
  assert.equal(report.processes![0].cwd, `${DIR}\\home`);
  assert.deepEqual(report.processes![1].reasons, ['handle', 'cwd'], '不认识的 reason 仍然丢掉');
  assert.equal(report.processes![2].cwd, undefined, '空白的 cwd 当作缺失');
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

test('buildLockers：commandLine / exePath 不下发（P7），files 最多 5 个', () => {
  const longCommandLine = `Code.exe --token super-secret ${DIR} ${'x'.repeat(400)}`;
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
  assert.equal(lockers[0].files.length, 5);
  assert.deepEqual(lockers[0].files, ['a', 'b', 'c', 'd', 'e']);
  // 409 body / GET 响应就是这个数组：命令行可能带 token、用户名，安装路径也在其中，UI 从来不渲染它们。
  assert.equal('commandLine' in lockers[0], false, '命令行不许进 API 响应');
  assert.equal('exePath' in lockers[0], false, '可执行文件路径不许进 API 响应');
  assert.equal(JSON.stringify(lockers).includes('super-secret'), false, 'JSON 里也不能有命令行原文');
});

test('commandLineMentionsDir：按路径边界匹配，demo2 / demo-old / demo.old 不算（P1）', () => {
  const matches = (commandLine: string): boolean => commandLineMentionsDir(commandLine, DIR, 'win32');
  // 正斜杠写法在运行时拼出来：行内不出现形如真实家目录的示例路径（check-deploy-facts 会拦）。
  const slashDir = DIR.replace(/\\/g, '/');
  const homeFile = ['home', 'a.js'].join('/');

  for (const commandLine of [
    `mcode --cwd ${DIR}`,
    `Code.exe "${DIR}"`,
    `pwsh -Command cd '${DIR}'`,
    `node ${DIR}\\home\\a.js`,
    `node ${slashDir}/${homeFile}`,
    slashDir,
  ]) {
    assert.equal(matches(commandLine), true, `应当命中：${commandLine}`);
  }

  for (const commandLine of [
    'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\demo2',
    'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\demo2\\home',
    'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\demo-old',
    'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\demo.old',
    'mcode --cwd C:\\Users\\tider\\pi-bot\\bots\\xdemo',
    `mcode --cwd ${slashDir}2/${homeFile}`,
  ]) {
    assert.equal(matches(commandLine), false, `兄弟前缀不许命中：${commandLine}`);
  }

  // 目录本身带结尾分隔符时，规则不变（TrimEnd 之后再判边界）。
  assert.equal(commandLineMentionsDir(`Code.exe ${DIR}\\home`, `${DIR}\\`, 'win32'), true);
  assert.equal(commandLineMentionsDir('Code.exe C:\\Users\\tider\\pi-bot\\bots\\demo2', `${DIR}\\`, 'win32'), false);
  // 大小写不敏感（Windows 路径语义）。
  assert.equal(matches(`CODE.EXE C:\\USERS\\TIDER\\PI-BOT\\BOTS\\DEMO`), true);
  // 空命令行不算。
  assert.equal(matches(''), false);
});

test('buildLockers：只有兄弟前缀命令行的进程不进列表（P1 夹具级）', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [
      { pid: 4242, name: 'Code.exe', reasons: ['command-line'], commandLine: 'Code.exe C:\\Users\\tider\\pi-bot\\bots\\demo2' },
      { pid: 4243, name: 'Code.exe', reasons: ['command-line'], commandLine: 'Code.exe C:\\Users\\tider\\pi-bot\\bots\\demo-old' },
      { pid: 4244, name: 'Code.exe', reasons: ['command-line'], commandLine: `Code.exe ${DIR}` },
      // 有真实文件句柄的进程，命令行提到的是兄弟目录也不影响它进列表（证据以 handle 为准）。
      { pid: 4245, name: 'Code.exe', reasons: ['handle'], commandLine: 'Code.exe C:\\Users\\tider\\pi-bot\\bots\\demo2' },
    ],
  });
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    [4245, 4244],
    'demo2 / demo-old 的命令行不算「占着 demo」；排序仍是 external → possible',
  );
  assert.equal(lockers.find((locker) => locker.pid === 4244)!.kind, 'possible');
});

test('buildLockers：目录外的绝对路径不进 files（不把用户名与其它目录带给前端，P2-6）', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [
      {
        pid: 4242,
        name: 'mcode.exe',
        reasons: ['handle'],
        files: [
          'home/a.txt',
          'C:\\other\\secret.txt',
          'C:\\Users\\tider\\pi-bot\\bots\\demo2\\home\\z.txt',
          '..\\escape.txt',
        ],
      },
    ],
  });
  assert.deepEqual(lockers[0].files, ['home/a.txt'], '只留 Bot 目录里的相对路径');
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

test('buildLockers：只有 cwd 证据的进程（nohup node serve.mjs，命令行只有相对路径）→ external / cwd / 可结束', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [{ pid: 7001, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home` }],
  });
  assert.deepEqual(lockers, [
    { pid: 7001, name: 'node.exe', kind: 'external', reason: 'cwd', files: [], canKill: true },
  ]);
  assert.equal('note' in lockers[0], false, 'cwd 不写 note：界面按 reason 自己渲染文案');
});

test('buildLockers：cwd 必须复核 —— 兄弟目录 / `..` 逃出 / cwd 缺失都不算占用', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [
      { pid: 7101, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}2\\home` },
      { pid: 7102, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\..\\demo2\\home` },
      { pid: 7103, name: 'node.exe', reasons: ['cwd'], cwd: 'C:\\Windows\\System32' },
      { pid: 7104, name: 'node.exe', reasons: ['cwd'] },
      { pid: 7105, name: 'node.exe', reasons: ['cwd'], cwd: DIR },
      { pid: 7106, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\` },
    ],
  });
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    [7105, 7106],
    '只有真的在目录里（含目录本身）的 cwd 才算；兄弟目录、`..` 逃出、缺失的 cwd 不能盲信 reasons',
  );
  assert.ok(lockers.every((locker) => locker.reason === 'cwd'));
});

test('buildLockers：cwd 与 handle / command-line 合并的优先级，self / 祖先只能是 self', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    ancestors: [SELF_PID, 600],
    platform: 'win32',
    processes: [
      { pid: 7201, name: 'Code.exe', reasons: ['cwd', 'handle'], cwd: `${DIR}\\home`, commandLine: `Code.exe ${DIR}` },
      { pid: 7202, name: 'node.exe', reasons: ['cwd', 'command-line'], cwd: `${DIR}\\home`, commandLine: `node ${DIR}` },
      { pid: 7203, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home`, commandLine: `node ${DIR}` },
      // 命令行没有提到这个目录，但 cwd 就在里面：cwd 是强证据，不能被命令行拖下去。
      { pid: 7204, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home`, commandLine: 'node serve.mjs' },
      { pid: 600, name: 'explorer.exe', reasons: ['cwd'], cwd: `${DIR}\\home` },
      { pid: SELF_PID, name: 'node.exe', reasons: ['cwd'], cwd: DIR },
    ],
  });
  const byPid = new Map(lockers.map((locker) => [locker.pid, locker]));
  assert.equal(byPid.get(7201)!.reason, 'handle', 'handle > cwd');
  assert.equal(byPid.get(7201)!.kind, 'external');
  assert.equal(byPid.get(7202)!.reason, 'cwd', 'cwd > command-line');
  assert.equal(byPid.get(7202)!.kind, 'external');
  assert.equal(byPid.get(7202)!.note, undefined, 'cwd 命中不写「命令行里出现了这个目录」的 note');
  assert.equal(byPid.get(7203)!.reason, 'cwd');
  assert.deepEqual([byPid.get(7204)!.kind, byPid.get(7204)!.reason], ['external', 'cwd']);
  assert.deepEqual([byPid.get(600)!.kind, byPid.get(600)!.canKill], ['self', false], '祖先带 cwd 也只能是 self');
  assert.deepEqual([byPid.get(SELF_PID)!.kind, byPid.get(SELF_PID)!.canKill], ['self', false]);
});

test('buildLockers：cwd 命中的 pid 同时在平台会话里 → 仍是 platform，reason 取 cwd', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    platformSessions: [{ pid: 7301, cwd: `${DIR}\\home`, agentId: 'mcode', sessionId: 's-1' }],
    processes: [{ pid: 7301, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home` }],
  });
  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [[7301, 'platform', 'cwd', true]],
    'KIND_RANK：platform 比 external 强，合并后仍是平台自己的进程',
  );
  assert.equal(lockers[0].name, 'node.exe', '真实进程名盖掉 platform 的占位名');
});

test('buildLockers：直传非字符串 cwd 不抛错（绕过 parseScanReport 的调用方）', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [
      { pid: 7351, name: 'node.exe', reasons: ['cwd'], cwd: 123 as unknown as string },
      { pid: 7352, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home` },
    ],
  });
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    [7352],
    '非字符串 cwd 当缺失处理，合法的 cwd 仍列出',
  );
});

test('buildLockers：command-line 条目先入表、cwd 条目后入表 → reason 升级为 cwd 且不留 command-line 的 note', () => {
  const processEntries = [
    { pid: 7361, name: 'node.exe', reasons: ['command-line'], commandLine: `node ${DIR}\\home\\serve.mjs` },
    { pid: 7361, name: 'node.exe', reasons: ['cwd'], cwd: `${DIR}\\home` },
  ];
  for (const processes of [processEntries, [...processEntries].reverse()]) {
    const lockers = buildLockers({ dir: DIR, selfPid: SELF_PID, platform: 'win32', processes });
    assert.deepEqual(
      lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.note]),
      [[7361, 'external', 'cwd', undefined]],
      '最终证据是 cwd 时，command-line 的 note 必须清掉',
    );
  }
});

test('buildLockers：cwd 证据不下发（JSON 里没有 cwd 字段 / 命令行 / 绝对路径）', () => {
  const lockers = buildLockers({
    dir: DIR,
    selfPid: SELF_PID,
    platform: 'win32',
    processes: [
      {
        pid: 7401,
        name: 'node.exe',
        reasons: ['cwd'],
        cwd: `${DIR}\\home`,
        commandLine: `node ${DIR}\\home\\serve.mjs`,
      },
    ],
  });
  const json = JSON.stringify(lockers);
  assert.equal(json.includes('"cwd":'), false, 'cwd 只用于服务端复核，不进 API 响应');
  assert.equal(json.includes('commandLine'), false, '命令行不进 API 响应');
  assert.equal(json.includes('serve.mjs'), false);
  assert.equal(json.includes('Users'), false, '绝对路径（带用户名）不许回给前端');
  assert.deepEqual(Object.keys(lockers[0]).sort(), ['canKill', 'files', 'kind', 'name', 'pid', 'reason']);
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

/**
 * P2-6：前端勾选上限与后端整单上限必须相等。两套 tsconfig，前端只能搬数字（`MAX_KILL_LOCKERS`），乘了一边
 * 就是「勾满 21 行 → 整单 400 `invalid_pids` → 一条都没结束」。就地对源码取值，靠值对齐而不是靠 import 耦合。
 */
test('勾选上限与 MAX_KILL_PIDS 一致：前端 MAX_KILL_LOCKERS === 后端上限', () => {
  const webSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'web', 'src', 'lib', 'botData.ts'), 'utf8');
  const declared = /export const MAX_KILL_LOCKERS = (\d+);/.exec(webSource);
  assert.ok(declared, 'web/src/lib/botData.ts 里必须有 `export const MAX_KILL_LOCKERS = <n>;`');
  assert.equal(Number(declared[1]), MAX_KILL_PIDS, '前端勾选上限与后端整单上限必须相等');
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

/**
 * 防回归：Windows 工作树 `core.autocrlf=true` 会把 `scan.ps1` checkout 成 CRLF，而下面几条断言全是按 LF 写的
 * （`continue\n`、`^...$` 等），真机复验时就因此误红过一条（脚本本身没有缺陷）。这里钉住 helper 本身：CRLF
 * 输入必须得到 LF，已经是 LF 的必须原样通过。以后再加「读源码再断言」的用例，一律走 `readScriptSource()`。
 */
test('readScriptSource：CRLF 工作树也归一成 LF（Windows core.autocrlf 防回归）', () => {
  // 构造字符串直接验归一规则：CRLF → LF
  assert.equal(normalizeScriptNewlines('a\r\nb\r\n'), 'a\nb\n');
  assert.equal(normalizeScriptNewlines('a\r\nb'), 'a\nb');
  // 已经是 LF 的原样通过；单个 CR 不是 CRLF，不该被动（别把“顺手全清 CR”写成行为）
  assert.equal(normalizeScriptNewlines('a\nb'), 'a\nb');
  assert.equal(normalizeScriptNewlines('a\rb'), 'a\rb');
  // 端到端：把真源码人工 \r\n 化（模拟 Windows 工作树）再走 helper 的归一，必须与 readScriptSource() 逐字相等
  const source = readScriptSource();
  assert.equal(source.includes('\r'), false, 'readScriptSource() 的结果里不许残留 CR');
  assert.equal(
    normalizeScriptNewlines(source.replace(/\n/g, '\r\n')),
    source,
    'CRLF 工作树（core.autocrlf=true）上，归一后的源码必须与 LF 工作树完全一致',
  );
});

/**
 * P2：`truncated` 的三个漏报点 —— BFS 提前收工（时间预算 / MaxFiles 上限 / 队列还有目录）、RM 注册某一批
 * 抛错、以及命中一批但后面还有没扫的文件。
 *
 * Linux 上没有 PowerShell（`AGENTS.local.md`），跑不了脚本本体，所以这里钉判据本身：从 `scan.ps1` 里
 * **读出**「这一批是不是最后一批」的运算符（不是在本用例里重写一遍）再求值；BFS 结束后必须有
 * `$queue.Count -gt 0 -or $files.Count -ge $MaxFiles` 的检查；注册失败的 catch 必须**无条件**标 truncated
 * （失败的那一批自己就没扫完，跟它是不是最后一批无关）。真机跑脚本仍归 pi-bot-windows 的验收项。
 */
test('scan.ps1：单批内扫完不许报 truncated，后面还有文件才报（P2-5）', () => {
  const source = readScriptSource();
  const guard = /\(\$offset \+ \$count\)\s*(-[a-z]{2})\s*\$files\.Count/.exec(source);
  assert.ok(guard, 'scan.ps1 里必须有「这一批是不是最后一批」的判据');
  const operator = guard![1];
  const compare = (left: number, right: number): boolean => {
    if (operator === '-lt') return left < right;
    if (operator === '-le') return left <= right;
    if (operator === '-gt') return left > right;
    if (operator === '-ge') return left >= right;
    throw new Error(`scan.ps1 的判据换成了本用例没覆盖的运算符：${operator}`);
  };
  // 文件总数 ≤ 单批（400）：第一批就扫完了 → 不许报 truncated
  assert.equal(compare(0 + 50, 50), false);
  assert.equal(compare(0 + 400, 400), false);
  // 1000 个文件、第一批就命中：后面还有 600 个没扫 → true
  assert.equal(compare(0 + 400, 1000), true);
  assert.equal(compare(400 + 400, 1000), true);
  // 最后一批命中：全都扫过了 → false
  assert.equal(compare(800 + 200, 1000), false);

  // 命中那一段里不许再出现无条件的 `$result.truncated = $true`；注册失败的 catch 是唯一例外（下面单独钉）。
  const batchLoop = source.slice(source.indexOf('$batchSize = 400'), source.indexOf('# 5.'));
  const failedBatch = /\} catch \{([\s\S]*?)\n\s*continue\n/.exec(batchLoop);
  assert.ok(failedBatch, '批次循环里必须有「注册失败 → continue」的 catch');
  const hitBranch = batchLoop.replace(failedBatch![0], '');
  assert.equal(
    /^\s*\$result\.truncated\s*=\s*\$true\s*$/m.test(hitBranch),
    false,
    '命中一批之后不许无条件标 truncated（最后一批命中 = 全扫完了）',
  );

  // P2：注册失败的那一批整个没扫过，必须无条件标 truncated；不能再按「后面还有没有文件」判断，
  // 那正是「最后一批失败 → truncated 仍是 false」的漏报。
  const failedBody = failedBatch![1];
  assert.match(failedBody, /^\s*\$result\.truncated\s*=\s*\$true\s*$/m, '注册失败必须标 truncated（P2）');
  assert.doesNotMatch(failedBody, /\$files\.Count/, '注册失败不许再按「后面还有没有文件」判断（P2）');
});

test('scan.ps1：BFS 因预算 / MaxFiles / 队列未清空而收工时要标 truncated（P2）', () => {
  const source = readScriptSource();
  const walk = source.slice(source.indexOf('$walkBudgetMs'), source.indexOf('# The directory itself'));
  assert.match(
    walk,
    /if\s*\(\s*\$queue\.Count\s*-gt\s*0\s*-or\s*\$files\.Count\s*-ge\s*\$MaxFiles\s*\)\s*\{\s*\$result\.truncated\s*=\s*\$true\s*\}/,
    'BFS 收工时队列非空或已到 MaxFiles 上限，都必须标 truncated（P2）',
  );
  // 旧的 overflowed 开关不再使用：它只在「再塞第 MaxFiles+1 个文件」时才置位，刚好停在上限时会漏报。
  assert.equal(source.includes('overflowed'), false, '旧的 overflowed 开关必须删掉（它漏报刚好到上限的情况）');
});

test('scan.ps1：命令行匹配必须按路径边界调用 Test-CommandLineMentionsDir（P1）', () => {
  const source = readScriptSource();
  const definition = /function Test-CommandLineMentionsDir\([\s\S]*?\n\}/.exec(source);
  assert.ok(definition, 'scan.ps1 里必须有命令行边界匹配函数');
  const body = definition![0];
  // 边界字符集：分隔符、双引号、单引号；空白由 IsWhiteSpace 认；正斜杠先归一成反斜杠。
  assert.ok(
    body.includes(String.raw`$boundaries = @('\', '/', '"', "'")`),
    '边界字符集必须覆盖正反斜杠与两种引号',
  );
  for (const fragment of ['TrimEnd', 'OrdinalIgnoreCase', '[char]::IsWhiteSpace', '$index + 1']) {
    assert.ok(body.includes(fragment), `边界函数缺少关键片段：${fragment}`);
  }
  // 两处匹配（收集候选 + 组装 reasons）都必须走这个函数，且不再有裸子串 IndexOf($Dir)。
  const calls = source.match(/Test-CommandLineMentionsDir\s+\$/g)?.length ?? 0;
  assert.ok(calls >= 2, `命令行匹配必须两处都走边界函数（实际调用 ${calls} 处）`);
  assert.equal(/CommandLine\.IndexOf\(\s*\$Dir/.test(source), false, '不许再对命令行做裸子串匹配');
  assert.equal(/commandLine\.IndexOf\(\s*\$Dir/.test(source), false, '不许再对命令行做裸子串匹配');
});

test('scan.ps1：CWD 枚举走 PEB（WOW64 分支 + 32 位宿主跳过）且 Add-Type 有类型守卫', () => {
  const source = readScriptSource();
  // 同一个 session 重复 Add-Type 同名类会抛：两个类都必须先看类型在不在。
  for (const name of ['PiBotRestartManager', 'PiBotPebCwd']) {
    assert.ok(source.includes(`if (-not ('${name}' -as [type]))`), `${name} 的 Add-Type 必须有类型存在守卫`);
  }
  // PEB 读取的关键片段：两个 NtQueryInformationProcess 分支 + 两套偏移。
  for (const fragment of [
    'NtQueryInformationProcess',
    'ProcessWow64Information = 26',
    'ProcessBasicInformation = 0',
    'PEB_PROCESS_PARAMETERS_64 = 0x20',
    'PEB_PROCESS_PARAMETERS_32 = 0x10',
    'PARAMS_CURRENT_DIRECTORY_64 = 0x38',
    'PARAMS_CURRENT_DIRECTORY_32 = 0x24',
    'GetLongPathName',
    'ReadProcessMemory',
    'OpenProcess',
    'private const uint PROCESS_QUERY_INFORMATION = 0x0400;',
    'private const uint PROCESS_VM_READ = 0x0010;',
    'OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid)',
    'return bytesRead.ToInt64() == (long)size;',
    "if ($needleLong) { $needle = $needleLong.TrimEnd('\\') }",
  ]) {
    assert.ok(source.includes(fragment), `scan.ps1 缺少 PEB 读取关键片段：${fragment}`);
  }
  // 32 位宿主读不了 64 位 PEB：整段跳过，不做 CWD 扫描。
  assert.ok(source.includes('[IntPtr]::Size -eq 8'), '32 位宿主必须跳过 CWD 扫描');
  // 读不到的 cwd（ERR: / 空串）是「未知」，不是「未占用」：必须跳过。
  assert.ok(source.includes("StartsWith('ERR:'"), 'ERR: 前缀的 cwd 必须跳过');
  // 命中 cwd 的进程：reasons 加 'cwd'，JSON 带上规范后的长路径 cwd（服务端复核用）。
  assert.ok(source.includes("$reasons.Add('cwd')"), '命中 cwd 要在 reasons 里加 cwd');
  assert.ok(source.includes("$entry['cwd']"), '命中 cwd 要在 JSON 里带上规范后的 cwd');
  // 报告同时带上展开后的目标目录，Node 才能用同一归一化结果复核短别名目标的 cwd。
  assert.ok(source.includes('$dirLong = [PiBotPebCwd]::ToLongPath($Dir)'), '脚本要展开目标目录');
  assert.ok(source.includes('$result.dir = $dirLong'), '报告的 dir 必须是展开后的目标目录');
  // 兜底 `command-line` 仍只在没有其他理由时生效，不能把 cwd 盖掉。
  assert.match(
    source,
    /if \(\$reasons\.Count -eq 0\) \{ \$reasons\.Add\('command-line'\) \}/,
    'reasons 为空的兜底仍然只在空的时候生效',
  );
  // 进程来源不能只靠 CIM 表：Win32_Process 失败时它是空的。
  assert.ok(
    source.includes('[System.Diagnostics.Process]::GetProcesses()'),
    'CWD 枚举要用 Process.GetProcesses() 兜底拿 pid',
  );
  // 进程快照失败时退回 CIM 表，不能把整份扫描拖成 ok:false（那样会丢掉 handle / 命令行命中）。
  assert.match(
    source,
    /try \{\s*foreach \(\$live in \[System\.Diagnostics\.Process\]::GetProcesses\(\)\)/,
    'Process.GetProcesses() 必须包在 try/catch 里',
  );
});

/**
 * 真机矩阵（PS 5.1，ACP=gb2312）：同一份内容 LF/无 BOM → 3 个 parseErrors（`MissingCatchOrFinally` 等，
 * gb2312 解码吃掉多字节字符里 27 个换行）；LF/有 BOM → 0。即「没有 BOM 就不可依赖」。这里同时钉两件事：
 * 头 3 字节必须是 BOM；除 BOM 外必须纯 ASCII（谁把 BOM 剥掉了，纯 ASCII 还能救一次；谁又往脚本里写中文，
 * 第二条会先红）。
 */
test('scan.ps1：UTF-8 with BOM + 除 BOM 外纯 ASCII（真机无 BOM 会 parse error）', () => {
  const raw = fs.readFileSync(scanScriptPath());
  assert.deepEqual(
    Array.from(raw.subarray(0, 3)),
    [0xef, 0xbb, 0xbf],
    'scan.ps1 头 3 字节必须是 UTF-8 BOM（EF BB BF）',
  );
  const text = raw.toString('utf8').replace(/^\uFEFF/, '');
  // oxlint-disable-next-line eslint/no-control-regex -- 要检测的正是非 ASCII 字节
  assert.match(text, /^[\x00-\x7F]*$/, 'scan.ps1 除 BOM 外必须纯 ASCII');
});

test('scan.ps1：不许用 `@()` 包 List[object] / ValueCollection / HashSet（真机上必抛 ArgumentException）', () => {
  const source = readScriptSource();
  // 真机已证明「`@()` 包 List[object]」必抛；同一形状的 ValueCollection / HashSet 也别再踩
  for (const shape of ['@($processes)', '@($processTable.Values)', '@($matchPids)']) {
    assert.equal(
      source.includes(shape),
      false,
      `\`${shape}\` 在真机 PowerShell 5.1 与 pwsh 7.6 上都抛 ArgumentException（报错行号指向这一行）`,
    );
  }
  assert.ok(source.includes('$processes.ToArray()'), '必须用 `$processes.ToArray()`');
  // 给 C# 传 string[] 是另一回事：`@('单个字符串')` 是 string[]，保留
  assert.ok(source.includes('FindLockers(@($Dir))'), 'FindLockers 的 string[] 入参继续用 @()');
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

test('scanBotDirLockers：枚举脚本直接抛错 → supported:false + 人话，异常原文不外泄（P2-4）', async () => {
  const scan = await scanBotDirLockers(DIR, {
    platform: 'win32',
    runPowerShellScan: async () => {
      throw new Error('boom-scan');
    },
    getPlatformSessionLockers: async () => [{ pid: 8888, cwd: `${DIR}\\home`, agentId: 'mcode', sessionId: 's-1' }],
    selfPid: SELF_PID,
    now: () => 7,
  });
  assert.equal(scan.supported, false);
  assert.match(scan.error ?? '', /枚举占用进程失败/);
  assert.equal((scan.error ?? '').includes('boom-scan'), false, '异常原文只进服务端日志');
  assert.deepEqual(
    scan.lockers.map((locker) => [locker.pid, locker.kind, locker.reason]),
    [[8888, 'platform', 'cwd']],
    '系统层枚举挂了，平台自己的 ACP 会话仍要列出来',
  );
  assert.equal(scan.truncated, false);
  assert.equal(scan.scannedAt, 7);
});

test('scanBotDirLockers：8.3 短路径目标与展开后的报告目录用同一口径复核 cwd（#905）', async () => {
  const LONG_DIR = 'C:\\Program Files\\PiData\\bots\\demo';
  const SHORT_DIR = 'C:\\PROGRA~1\\PiData\\bots\\demo';
  // 同一份 PowerShell 报告：脚本把目标目录与命中进程的 cwd 都展开成长路径。
  const report = parseScanReport({
    ok: true,
    dir: LONG_DIR,
    processes: [
      { pid: 9101, name: 'node.exe', reasons: ['cwd'], cwd: `${LONG_DIR}\\home`, files: [`${LONG_DIR}\\home\\a.txt`] },
      { pid: 9102, name: 'node.exe', reasons: ['cwd'], cwd: `${LONG_DIR}2\\home` },
      { pid: 9103, name: 'node.exe', reasons: ['cwd'], cwd: `${LONG_DIR}\\..\\demo2\\home` },
      { pid: 9104, name: 'node.exe', reasons: ['cwd'], cwd: `\\\\?\\${LONG_DIR}\\home` },
    ],
  });
  for (const dir of [LONG_DIR, SHORT_DIR]) {
    const scan = await scanBotDirLockers(dir, {
      platform: 'win32',
      runPowerShellScan: async () => ({ ok: true, report }),
      getPlatformSessionLockers: async () => [],
      selfPid: SELF_PID,
      now: () => 1,
    });
    assert.equal(scan.supported, true);
    assert.deepEqual(
      scan.lockers.map((locker) => [locker.pid, locker.kind, locker.reason]),
      [
        [9101, 'external', 'cwd'],
        [9104, 'external', 'cwd'],
      ],
      `目标 ${dir} 必须保留 cwd 命中，兄弟目录与 \`..\` 逃出不命中`,
    );
    assert.deepEqual(scan.lockers[0].files, ['home/a.txt']);
    const json = JSON.stringify(scan);
    assert.equal(json.includes('"cwd":'), false, 'cwd 字段不下发');
    assert.equal(json.includes('Program Files'), false, '绝对路径不下发');
    assert.equal(json.includes('PROGRA~1'), false, '短路径也不下发');
  }
});
