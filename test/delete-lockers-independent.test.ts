/**
 * G-12「Windows 删除 Bot 被占用」—— **独立验收**（不复用开发自测的判据，自己重写一遍）。
 *
 * 规格：`scratch/win-bot-delete-lockers-spec.md`（§2 API / §3 探测 / §4 前端 / §7 验收）。
 *
 * 这份文件分四段，刻意与 `test/delete-lockers.test.ts` / `test/delete-bot-lockers-route.test.ts` /
 * `test/web-render-bot-delete.test.ts` 的写法错开，避免「同一个错法在两处一起绿」：
 *
 *  1. **路由对抗**：409 的排序/`canKill`/`truncated`、`pids` 的畸形矩阵、把 self 与祖先塞进 kill 请求、
 *     非 win32、非占用错误码维持今天的 500 原文案、以及「先关 ACP 会话再搬目录」这条顺序（开发自测里没有）。
 *  2. **纯函数**：`isPathInside` 的前缀攻击（`bots/x` vs `bots/x2`）、大小写/分隔符、`buildLockers` 的
 *     合并与排序、`parseKillPids` 的边界。
 *  3. **安全反控**：`killProcessTree` 用计数 fake，断言「不在新扫描里的 pid」与「`canKill:false` 的 pid」
 *     一条都不许落到 taskkill 上（伪造清单 = 零调用）。
 *  4. **前端真挂载**：`react-test-renderer` 真挂 `DeleteBotDialog`（Radix Dialog 换直通替身），点 checkbox、
 *     点按钮、看 pending 与 aria-busy —— 不是只看 SSR 字符串。另有 `killLockersThenDelete` 的请求记账。
 *
 * 反控（手工跑过，回执里贴了输出）：把 `defaultSelectedPids` 改成「全部可结束的都勾上」→ 「锁视图默认全不勾」
 * 与「按钮初始是禁用的」两条立刻变红；把 `validateKillTargets` 的 `canKill` 判断删掉 → 第 3 段的零调用断言
 * 立刻变红；弹窗重试删除时把 `purgeConversations` 写死成 `false` → 「同一次删除」那条变红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 数据目录必须是本文件自己的临时目录：Bot shell 里的 PI_BOT_DATA 指向生产目录，沿用会被 config 守卫挡红。
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dellockers-ind-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

// Radix Dialog 在 react-test-renderer 下真跑 effect、要布局 API（本仓库没有 jsdom）：换成直通替身再导入组件。
const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
assert.equal(typeof (module as any).registerHooks, 'function', '需要 Node 的 module.registerHooks');
(module as any).registerHooks({
  resolve(specifier: string, context: unknown, nextResolve: (s: string, c: unknown) => unknown) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { app, platform } = await import('../src/server.js');
const { botDir } = await import('../src/config.js');
const { botDirLockers } = await import('../src/runtime/delete-lockers/service.js');
const { parseScanReport, buildLockers, scanScriptPath } = await import('../src/runtime/delete-lockers/scan.js');
const { isPathInside, relativeToDir } = await import('../src/runtime/delete-lockers/paths.js');
const { parseKillPids, validateKillTargets, MAX_KILL_PIDS } = await import(
  '../src/runtime/delete-lockers/kill.js'
);
const { globalAcpManager } = await import('../src/runtime/acp/manager.js');

const { h, importWeb } = await import('./helpers/web.js');
const { installMinimalDom, renderElement, renderer } = await import('./helpers/web-render.js');

const dialogs = await importWeb<{ DeleteBotDialog: any; DeleteBotView: any }>('features/dialogs/BotDataDialogs');
const botData = await importWeb<Record<string, any>>('lib/botData');
const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
// Node 的 navigator.language 是 en-US：不钉语言，中文断言全是空的。
i18n.setLocalePreference('zh-Hans');

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 公共脚手架

type LockerDeps = typeof botDirLockers.deps;

interface SavedCaseState {
  deps: LockerDeps;
  deleteBot: typeof platform.store.deleteBot;
  overrides: Partial<LockerDeps>;
}

/**
 * 每个用例**只快照一次**原始 deps / deleteBot，在 `t.after` 里一次性还原。
 *
 * 同一个用例里替换两次时（比如先验 EACCES 再验 EIO），朴素写法会把「上一次的覆盖」当成原值留下来，
 * 于是后面的用例继承一个永远抛错的 `deleteBot` —— 我第一次跑就踩了这个：单独跑绿、整跑红。
 */
const SAVED = new WeakMap<TestContext, SavedCaseState>();

function savedStateOf(t: TestContext): SavedCaseState {
  let saved = SAVED.get(t);
  if (!saved) {
    saved = { deps: { ...botDirLockers.deps }, deleteBot: platform.store.deleteBot, overrides: {} };
    SAVED.set(t, saved);
    t.after(() => {
      botDirLockers.deps = saved!.deps;
      platform.store.deleteBot = saved!.deleteBot;
    });
  }
  return saved;
}

/** 只在本次用例里换 deps：同一个用例里多次调用是**合并**，不是层层覆盖。 */
function useDeps(t: TestContext, overrides: Partial<LockerDeps>): void {
  const saved = savedStateOf(t);
  saved.overrides = { ...saved.overrides, ...overrides };
  botDirLockers.deps = { ...saved.deps, ...saved.overrides };
}

/** 把「rename 抛 EPERM」这件事注入到 store 上（Windows 目录锁在 Linux 造不出来）。 */
function useDeleteBot(t: TestContext, impl: (botId: string) => void): void {
  savedStateOf(t);
  platform.store.deleteBot = impl as typeof platform.store.deleteBot;
}

function renameError(botId: string, code: string): NodeJS.ErrnoException {
  const error = new Error(
    `${code}: operation not permitted, rename '${botDir(botId)}' -> '${path.join(ROOT, 'trash', `${botId}--stamp`)}'`,
  ) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function createBot(name: string) {
  return platform.store.createBot({ name, soul: `# ${name}\n` });
}

function scanReport(dir: string, overrides: Record<string, unknown> = {}) {
  return parseScanReport({
    ok: true,
    dir,
    truncated: false,
    ancestors: [process.pid],
    processes: [],
    ...overrides,
  })!;
}

function fakeScan(report: any) {
  return async () => ({ ok: true, report });
}

interface KillCalls {
  pids: number[];
  /** 为了让用例能断言「一次都没调」，这个数组必须是唯一的记账处。 */
  count: number;
}

function countingKill(): KillCalls & { killProcessTree: (pid: number) => Promise<boolean> } {
  const state: KillCalls = { pids: [], count: 0 };
  return {
    ...state,
    get pids() {
      return state.pids;
    },
    get count() {
      return state.count;
    },
    killProcessTree: async (pid: number) => {
      state.count += 1;
      state.pids.push(pid);
      return true;
    },
  } as any;
}

const postKill = (botId: string, body: unknown) =>
  app.request(`http://localhost/api/bots/${botId}/dir-lockers/kill`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// ------------------------------------------------------------------ 1. 路由对抗

test('路由 409：platform → external → possible → self 的排序、canKill、truncated、Bot 仍在原处', async (t) => {
  const bot = createBot('Ind Locked Shape');
  const dir = botDir(bot.id);
  const scan = scanReport(dir, {
    truncated: true,
    ancestors: [process.pid, 600],
    processes: [
      // 故意打乱顺序喂进来：排序必须是 Node 侧算的，不是脚本顺序。
      { pid: 5555, name: 'Code.exe', reasons: ['command-line'], files: [] },
      { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\a.txt`] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] },
      { pid: 3, name: 'System', reasons: ['handle'], files: [] },
    ],
  });
  useDeleteBot(t, () => {
    throw renameError(bot.id, 'EPERM');
  });
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(scan),
    getPlatformSessionLockers: async () => [
      { pid: 9001, cwd: `${dir}\\home`, agentId: 'mcode', sessionId: 's-1' },
    ],
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 409, '占用类错误码在 win32 上必须是 409，不是 500');
  const body = (await res.json()) as any;
  assert.equal(body.code, 'bot_dir_locked');
  assert.equal(body.truncated, true, 'truncated 要原样带到 409 上（前端据此知道列表可能不全）');
  assert.match(body.error, /5 个进程占用/, 'error 文案里的数字要与 lockers 条数一致');
  assert.deepEqual(
    body.lockers.map((locker: any) => [locker.pid, locker.kind, locker.canKill]),
    [
      [9001, 'platform', true],
      [3, 'external', false],
      [424242, 'external', true],
      [5555, 'possible', true],
      [600, 'self', false],
    ],
    '排序与 canKill：平台会话在最上、external 按 pid 升序、possible 其后、self 垫底且不可结束',
  );
  assert.deepEqual(
    body.lockers.find((locker: any) => locker.pid === 424242).files,
    ['home/a.txt'],
    'files 必须是相对 Bot 目录的路径（不泄露用户名）',
  );
  assert.match(body.detail, /EPERM/, 'detail 保留服务端原始 rename 报错，排查用');
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '被占用时 Bot 必须还在原处（否则用户会以为删掉了）');
});

test('路由 409：带 ?purgeConversations=1 时同样是 409，形状不变', async (t) => {
  const bot = createBot('Ind Locked Purge');
  useDeleteBot(t, () => {
    throw renameError(bot.id, 'EBUSY');
  });
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(botDir(bot.id), { processes: [{ pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] }] }),
    ),
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}?purgeConversations=1`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  const body = (await res.json()) as any;
  assert.equal(body.code, 'bot_dir_locked');
  assert.deepEqual(
    body.lockers.map((locker: any) => locker.pid),
    [424242],
  );
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id);
});

test('路由 409：扫不到任何进程 → 空列表 + 「没能确定是哪个进程」；扫描失败时带 scanError', async (t) => {
  const bot = createBot('Ind Empty Lockers');
  useDeleteBot(t, () => {
    throw renameError(bot.id, 'EPERM');
  });
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(scanReport(botDir(bot.id), { processes: [] })),
    getPlatformSessionLockers: async () => [],
  });

  const empty = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(empty.status, 409);
  const emptyBody = (await empty.json()) as any;
  assert.deepEqual(emptyBody.lockers, [], '扫不到人时 lockers 是空数组（不是省略字段）');
  assert.match(emptyBody.error, /没能确定是哪个进程/, '空列表的文案要说下一步该关什么');
  assert.equal(emptyBody.truncated, false);
  assert.equal('scanError' in emptyBody, false, '扫描成功（只是没命中）时不该有 scanError');

  // PowerShell 那一半挂了、也没有平台会话：仍然是 409 + 空列表，但要把「枚举失败」交回去。
  useDeps(t, { runPowerShellScan: async () => ({ ok: false, error: '枚举占用进程失败（服务端日志里有原文）' }) });
  const failedScan = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(failedScan.status, 409, '扫描失败不能变成 500：用户仍然看到「被占用」视图');
  const failedBody = (await failedScan.json()) as any;
  assert.deepEqual(failedBody.lockers, []);
  assert.equal(failedBody.scanError, '枚举占用进程失败（服务端日志里有原文）');
  assert.match(failedBody.error, /没能确定是哪个进程/);
});

test('路由 pids 畸形矩阵：字符串数字 / 0 / 负数 / 1.5 / 空 / 缺字段 / 布尔 / null / 21 个 → 一律 400 invalid_pids', async (t) => {
  const bot = createBot('Ind Kill Pids Matrix');
  const dir = botDir(bot.id);
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(dir, {
        processes: [{ pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] }],
      }),
    ),
    killProcessTree: async () => true,
    isAlive: () => false,
  });

  const badBodies: Array<[string, unknown]> = [
    ['缺字段', {}],
    ['null', { pids: null }],
    ['字符串', { pids: '424242' }],
    ['字符串数字的数组', { pids: ['424242'] }],
    ['0', { pids: [0] }],
    ['负数', { pids: [-5] }],
    ['1.5', { pids: [1.5] }],
    ['空数组', { pids: [] }],
    ['布尔', { pids: [true] }],
    ['null 元素', { pids: [null] }],
    ['NaN（JSON 里是 null）', { pids: [null] }],
    ['21 个', { pids: Array.from({ length: MAX_KILL_PIDS + 1 }, (_, index) => 100 + index) }],
    ['对象', { pids: { 0: 1 } }],
  ];
  for (const [label, body] of badBodies) {
    const res = await postKill(bot.id, body);
    assert.equal(res.status, 400, `${label} 应当是 400：${JSON.stringify(body)}`);
    const parsed = (await res.json()) as any;
    assert.equal(parsed.code, 'invalid_pids', `${label} 的 code 必须是 invalid_pids（不是 bad_request）`);
    assert.ok(String(parsed.error ?? '').length > 0, `${label} 要有人话 error`);
  }

  // 丢一个非 JSON 的 body 进来：这是「拼错的请求」，同样不能落到 taskkill 上。
  const malformed = await app.request(`http://localhost/api/bots/${bot.id}/dir-lockers/kill`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{pids:',
  });
  assert.equal(malformed.status, 400, '坏 JSON 也是 400');

  // 重复 pid 是合法输入：去重保序，一次 taskkill 都不许多打。
  const kill = countingKill();
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(dir, { processes: [{ pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] }] }),
    ),
    killProcessTree: kill.killProcessTree,
    isAlive: () => false,
  });
  const duplicated = await postKill(bot.id, { pids: [424242, 424242] });
  assert.equal(duplicated.status, 200);
  const duplicatedBody = (await duplicated.json()) as any;
  assert.deepEqual(duplicatedBody.killed, [424242]);
  assert.deepEqual(kill.pids, [424242], '重复 pid 只许结束一次');

  // 20 个「不在扫描里」的 pid：HTTP 是 200，逐项 failed（不是 400，也不是 500）。
  const twenty = await postKill(bot.id, { pids: Array.from({ length: MAX_KILL_PIDS }, (_, index) => 7000 + index) });
  assert.equal(twenty.status, 200);
  const twentyBody = (await twenty.json()) as any;
  assert.equal(twentyBody.ok, false);
  assert.equal(twentyBody.failed.length, MAX_KILL_PIDS);
  assert.equal(kill.count, 1, '这 20 个 pid 一个都不许落到 taskkill 上');
});

test('路由 kill：self 与祖先 pid 逐项 failed，taskkill 一次都不调', async (t) => {
  const bot = createBot('Ind Kill Self');
  const dir = botDir(bot.id);
  const kill = countingKill();
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(dir, {
        ancestors: [process.pid, 600],
        processes: [
          { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] },
          { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] },
          { pid: 3, name: 'System', reasons: ['handle'], files: [] },
        ],
      }),
    ),
    // 让 self 真的出现在列表里（`kind:'self'` 那条分支，而不是「不在列表里」那条）。
    getPlatformSessionLockers: async () => [{ pid: process.pid, cwd: dir, agentId: 'mcode', sessionId: 's' }],
    killProcessTree: kill.killProcessTree,
    isAlive: () => false,
  });

  const res = await postKill(bot.id, { pids: [process.pid, 600, 3, 424242] });
  assert.equal(res.status, 200, '杀不了不是 HTTP 错误：逐项 failed 就是 200');
  const body = (await res.json()) as any;
  assert.deepEqual(kill.pids, [424242], '只有 424242 能落到 taskkill：self / 祖先 / 系统进程一个都不许');
  assert.deepEqual(body.killed, [424242]);
  assert.equal(body.ok, false);
  assert.deepEqual(
    body.failed.map((failure: any) => failure.pid),
    [process.pid, 600, 3],
    '逐项失败按请求顺序回，界面才能逐行回填',
  );
  for (const failure of body.failed) assert.ok(String(failure.message).length > 0);
  assert.match(body.failed[0].message, /pi-bot 自己|祖先|中断/, 'self 的失败原因要说清「会中断 pi-bot 本身」');
});

test('路由 kill：伪造一个不在新扫描里的 pid + 一个 canKill:false 的 pid → 零 taskkill', async (t) => {
  const bot = createBot('Ind Kill Forged');
  const kill = countingKill();
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(botDir(bot.id), {
        processes: [{ pid: 3, name: 'System', reasons: ['handle'], files: [] }],
      }),
    ),
    getPlatformSessionLockers: async () => [],
    killProcessTree: kill.killProcessTree,
    isAlive: () => false,
  });

  const res = await postKill(bot.id, { pids: [3, 999999] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(kill.count, 0, '客户端那份清单只是候选：没见过 / 不允许的 pid 绝不能变成一次 taskkill');
  assert.deepEqual(body.killed, []);
  assert.deepEqual(
    body.failed.map((failure: any) => failure.pid),
    [3, 999999],
  );
});

test('路由：非 win32 → 400 unsupported（且 GET 是 200 + supported:false）', async (t) => {
  const bot = createBot('Ind Linux Unsupported');
  useDeps(t, { platform: 'linux', sleep: async () => {} });

  const kill = await postKill(bot.id, { pids: [424242] });
  assert.equal(kill.status, 400);
  assert.deepEqual(await kill.json(), { code: 'unsupported', error: '只有 Windows 支持结束占用进程' });

  // 顺序：先校 pids，再看平台 —— 非法 pids 在 Linux 上仍然是 invalid_pids（记录现状）。
  const both = await postKill(bot.id, { pids: [] });
  assert.equal(both.status, 400);
  assert.equal(((await both.json()) as any).code, 'invalid_pids');

  const scan = await app.request(`http://localhost/api/bots/${bot.id}/dir-lockers`);
  assert.equal(scan.status, 200, '「这个环境看不到」不是 HTTP 错误');
  const scanBody = (await scan.json()) as any;
  assert.equal(scanBody.supported, false);
  assert.deepEqual(scanBody.lockers, []);
  assert.equal(scanBody.error, '只有 Windows 支持枚举占用进程');
});

test('路由：win32 上 EACCES 也算占用（409），EIO 维持今天的 500 且不重试不扫描', async (t) => {
  const bot = createBot('Ind Error Codes');
  let scans = 0;
  const scanOnce = async () => {
    scans += 1;
    return { ok: true, report: scanReport(botDir(bot.id), { processes: [{ pid: 424242, name: 'x.exe', reasons: ['handle'], files: [] }] }) };
  };
  let slept = 0;
  useDeps(t, {
    platform: 'win32',
    runPowerShellScan: scanOnce as any,
    sleep: async () => {
      slept += 1;
    },
  });

  useDeleteBot(t, () => {
    throw renameError(bot.id, 'EACCES');
  });
  const eacces = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(eacces.status, 409, '规格 §2.1：EPERM / EACCES / EBUSY 都算占用');
  assert.equal(((await eacces.json()) as any).code, 'bot_dir_locked');
  assert.equal(slept, 1, '占用类错误码要先等 500ms 重试一次');
  assert.equal(scans, 1);

  scans = 0;
  slept = 0;
  useDeleteBot(t, () => {
    throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
  });
  const eio = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(eio.status, 500);
  assert.deepEqual(await eio.json(), { error: '删除失败，Bot 仍保留在原处：EIO: i/o error, rename' });
  assert.equal(slept, 0, '非占用错误码不重试（行为要与今天逐字一致）');
  assert.equal(scans, 0, '非占用错误码不扫描');
});

test('路由：第一次 EPERM、重试变成 ENOSPC → 500 用第二次的原文，不扫描', async (t) => {
  const bot = createBot('Ind Retry Changes Code');
  let attempts = 0;
  useDeleteBot(t, () => {
    attempts += 1;
    throw attempts === 1
      ? renameError(bot.id, 'EPERM')
      : Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
  });
  let scans = 0;
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: (async () => {
      scans += 1;
      return { ok: false, error: '不该被调用' };
    }) as any,
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(attempts, 2);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: '删除失败，Bot 仍保留在原处：ENOSPC: no space left on device, rename' });
  assert.equal(scans, 0, '第二次不是占用类错误：不该给用户一张进程列表');
});

test('路由成功路径：先 closeBotSessionsUnderDir(botDir) 再搬目录（规格 §2.1 的顺序）', async (t) => {
  const bot = createBot('Ind Close Before Rename');
  const order: string[] = [];
  const originalClose = globalAcpManager.closeSessionsUnderDir;
  globalAcpManager.closeSessionsUnderDir = async (dir: string) => {
    order.push(`close:${dir}`);
    return 0;
  };
  t.after(() => {
    globalAcpManager.closeSessionsUnderDir = originalClose;
  });
  const originalDelete = platform.store.deleteBot.bind(platform.store);
  useDeleteBot(t, (botId) => {
    order.push('rename');
    originalDelete(botId);
  });
  useDeps(t, { platform: 'win32', sleep: async () => {} });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true }, '删除成功的响应与今天逐字一致');
  assert.deepEqual(
    order,
    [`close:${botDir(bot.id)}`, 'rename'],
    'cwd 顶着目录的 ACP 会话必须先关掉，否则 rename 还是 EPERM',
  );
  assert.equal(platform.store.getBot(bot.id), undefined);
});

// ------------------------------------------------------------------ 2. 纯函数

const WIN_DIR = 'C:\\Users\\tider\\AppData\\Roaming\\pi-bot\\bots\\demo';

test('isPathInside(win32)：相等、大小写、两种分隔符、末尾分隔符、盘符根，以及 bots/x vs bots/x2 的前缀攻击', () => {
  // 同一个目录的各种写法都算「在里面」（含相等）
  assert.equal(isPathInside(WIN_DIR, WIN_DIR, 'win32'), true, '相等也算被这个目录占着');
  assert.equal(isPathInside(WIN_DIR, WIN_DIR.toLowerCase(), 'win32'), true, 'Windows 大小写不敏感');
  assert.equal(isPathInside(WIN_DIR, WIN_DIR.toUpperCase(), 'win32'), true);
  assert.equal(isPathInside(WIN_DIR, WIN_DIR.replace(/\\/g, '/'), 'win32'), true, '/ 与 \\ 等价');
  assert.equal(isPathInside(WIN_DIR, `${WIN_DIR}\\home\\a.txt`, 'win32'), true);
  assert.equal(isPathInside(WIN_DIR, `${WIN_DIR}/memory/MEMORY.md`, 'win32'), true, '混用分隔符也要判对');
  assert.equal(isPathInside(`${WIN_DIR}\\`, `${WIN_DIR}\\home`, 'win32'), true, '父目录带末尾分隔符');
  // 前缀陷阱：只差一个字符的兄弟目录不是「里面」
  assert.equal(isPathInside(WIN_DIR, `${WIN_DIR}2`, 'win32'), false, 'bots/x 不含 bots/x2');
  assert.equal(isPathInside(WIN_DIR, `${WIN_DIR}2\\home`, 'win32'), false);
  // 上级、无关目录、空串
  assert.equal(isPathInside(WIN_DIR, 'C:\\Users\\tider\\AppData\\Roaming\\pi-bot\\bots', 'win32'), false);
  assert.equal(isPathInside(WIN_DIR, 'D:\\bots\\demo', 'win32'), false, '盘符不同不是同一个目录');
  assert.equal(isPathInside(WIN_DIR, '', 'win32'), false);
  assert.equal(isPathInside('', WIN_DIR, 'win32'), false);
  // 盘符根：`C:\` 去掉末尾分隔符会变成 `c:`，裸 startsWith 就永远不成立 —— 这里钉住它
  assert.equal(isPathInside('C:\\', 'c:\\Users', 'win32'), true);
  assert.equal(isPathInside('C:\\', 'D:\\Users', 'win32'), false);
});

test('isPathInside(posix)：与 win32 不同 —— 大小写敏感、不把反斜杠当分隔符', () => {
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), true);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x2', 'linux'), false);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/X/home', 'linux'), false, 'posix 大小写敏感');
  assert.equal(isPathInside('/w/bots/x', '/w/bots', 'linux'), false);
  assert.equal(isPathInside('/w/bots/x', '/w/bots/x/../x2', 'linux'), false, 'posix 会先归一化 ..');
  assert.equal(relativeToDir('/w/bots/x', '/w/bots/x/home/a.txt', 'linux'), 'home/a.txt');
  assert.equal(relativeToDir('/w/bots/x', '/w/bots/x', 'linux'), '');
});

test('buildLockers：同一 pid 的合并（platform+handle）、reason 取强、files 并集、祖先即使被报成 handle 也只能是 self', () => {
  const dir = WIN_DIR;
  const lockers = buildLockers({
    dir,
    selfPid: 700,
    ancestors: [700, 600],
    platformSessions: [
      { pid: 424242, cwd: `${dir}\\home`, agentId: 'mcode', sessionId: 's-1' }, // 平台会话
      { pid: 700, cwd: dir, agentId: 'mcode', sessionId: 's-2' }, // 自己（不该出现，但必须挡住）
    ],
    processes: [
      { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\a.txt`, `${dir}\\home\\b.txt`] },
      { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\c.txt`, `${dir}\\home\\a.txt`] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] }, // 祖先被 RM 报成外部程序
      { pid: 5555, name: 'Code.exe', reasons: ['command-line'], files: [] },
      { pid: 3, name: 'System', reasons: ['handle'], files: [] },
    ],
    platform: 'win32',
  });

  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [
      [424242, 'platform', 'handle', true],
      [3, 'external', 'handle', false],
      [5555, 'possible', 'command-line', true],
      [600, 'self', 'handle', false],
      [700, 'self', 'cwd', false],
    ],
    '排序按 kind、同类按 pid；同一个 pid 只出现一次；祖先 kind 不许被 handle 覆盖成 external',
  );
  const merged = lockers.find((locker) => locker.pid === 424242)!;
  assert.deepEqual(merged.files, ['home/a.txt', 'home/b.txt', 'home/c.txt'], 'files 取并集、去重、相对化');
  assert.equal(merged.name, 'mcode.exe', 'RM 报的真实进程名盖掉平台的占位名');
  assert.equal(merged.reason, 'handle', 'reason 取更强的一个（handle > cwd）');
  assert.ok(lockers.every((locker) => locker.files.length <= 5), 'files 最多 5 个');
  assert.ok(lockers.every((locker) => locker.pid <= 4 || locker.kind !== 'self' || locker.canKill === false));
});

test('buildLockers：命令行 / 可执行路径不下发（P7）；没名字时给「pid N」而不是空串', () => {
  const lockers = buildLockers({
    dir: WIN_DIR,
    selfPid: 700,
    processes: [
      { pid: 9100, name: 'Code.exe', reasons: ['handle'], commandLine: `Code.exe --token abc ${WIN_DIR}`, files: [] },
      { pid: 9101, reasons: ['command-line'], files: [] },
    ],
    platform: 'win32',
  });
  assert.equal('commandLine' in lockers.find((locker) => locker.pid === 9100)!, false, '命令行不下发');
  assert.equal('exePath' in lockers.find((locker) => locker.pid === 9100)!, false, '可执行文件路径不下发');
  assert.equal(JSON.stringify(lockers).includes('abc'), false, '响应 JSON 里不许出现命令行内容');
  assert.equal(lockers.find((locker) => locker.pid === 9101)!.name, 'pid 9101');
});

test('parseKillPids：1–20 个正整数、去重保序；小数/0/负/字符串/NaN/Infinity/空数组全拒', () => {
  assert.deepEqual(parseKillPids([3, 1, 3, 2]), { ok: true, pids: [3, 1, 2] });
  assert.deepEqual(parseKillPids([MAX_KILL_PIDS]), { ok: true, pids: [MAX_KILL_PIDS] });
  const twenty = Array.from({ length: MAX_KILL_PIDS }, (_, index) => index + 1);
  assert.deepEqual(parseKillPids(twenty), { ok: true, pids: twenty });
  assert.equal(parseKillPids([...twenty, 999]).ok, false, '21 个要拒');
  for (const bad of [undefined, null, '1234', '', {}, [], [0], [-1], [1.5], ['1234'], [true], [Number.NaN], [Number.POSITIVE_INFINITY]]) {
    const parsed = parseKillPids(bad);
    assert.equal(parsed.ok, false, `应当拒绝 ${JSON.stringify(bad)}`);
    if (!parsed.ok) assert.ok(parsed.message.length > 0);
  }
  // 现状记录：上限作用在「去重后的唯一 pid 数」上（25 个元素但只有 20 个唯一 pid → 通过）。
  const duplicated = Array.from({ length: 25 }, (_, index) => 100 + (index % MAX_KILL_PIDS));
  assert.deepEqual(parseKillPids(duplicated), { ok: true, pids: Array.from({ length: MAX_KILL_PIDS }, (_, index) => 100 + index) });
});

test('validateKillTargets：返回的 accepted 只含 canKill 的那几个，rejected 逐项给原因', () => {
  const lockers = buildLockers({
    dir: WIN_DIR,
    selfPid: 700,
    ancestors: [700, 600],
    processes: [
      { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] },
      { pid: 2, name: 'csrss.exe', reasons: ['handle'], files: [] },
    ],
    platform: 'win32',
  });
  const { accepted, rejected } = validateKillTargets([424242, 600, 2, 777, 700], lockers, 700);
  assert.deepEqual(accepted.map((locker) => locker.pid), [424242]);
  assert.deepEqual(rejected.map((failure) => failure.pid), [600, 2, 777, 700]);
  for (const failure of rejected) assert.ok(failure.message.trim().length > 0, '每一行都要有人话');
});

test('runPowerShellScan：失败只回人话（不泄露目录绝对路径），且临时 JSON 一定被删掉', async (t) => {
  const { runPowerShellScan } = await import('../src/runtime/delete-lockers/scan.js');
  const prefix = 'pi-bot-dirlockers-';
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix)));
  const outcome = await runPowerShellScan({ dir: '/w/bots/secret-bot-ind', selfPid: process.pid, timeoutMs: 3_000 });
  const leftover = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix) && !before.has(name));
  assert.deepEqual(leftover, [], '扫描用的临时 JSON 必须删掉（否则每删一次 Bot 就在 /tmp 留一份进程表）');
  if (outcome.ok) {
    t.diagnostic('这台机器上有 PowerShell：扫描真的跑起来了（本用例只验不泄露与清理）');
    return;
  }
  assert.ok(typeof outcome.error === 'string' && outcome.error.length > 0, '失败必须有一句人话');
  // 规格 §3.3：PowerShell 的异常原文里带绝对路径与用户名，一律不许回给前端。
  assert.ok(!outcome.error!.includes('secret-bot-ind'), '错误文案里不许出现 Bot 目录');
  assert.ok(!outcome.error!.includes('/w/'), '错误文案里不许出现绝对路径');
});

// ------------------------------------------------------------------ 3. 安全反控（零 taskkill）

test('安全反控：service.kill 对「不在新扫描里」与「canKill:false」的 pid 零 taskkill', async () => {
  const { BotDirLockersService } = await import('../src/runtime/delete-lockers/service.js');
  const calls: number[] = [];
  const service = new BotDirLockersService({
    platform: 'win32',
    botDir: () => WIN_DIR,
    runPowerShellScan: async () => ({
      ok: true,
      report: scanReport(WIN_DIR, {
        ancestors: [700, 600],
        processes: [
          { pid: 424242, name: 'mcode.exe', reasons: ['handle'], files: [] },
          { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] },
        ],
      }),
    }),
    getPlatformSessionLockers: async () => [],
    killProcessTree: async (pid: number) => {
      calls.push(pid);
      return true;
    },
    isAlive: () => false,
    now: () => 0,
    sleep: async () => {},
    selfPid: 700,
  });

  const result = await service.kill('demo', [600, 9999]);
  assert.deepEqual(calls, [], '客户端给的两个 pid 一个都不许落到 taskkill：一个是祖先，一个扫描里没有');
  assert.deepEqual(result.killed, []);
  assert.deepEqual(result.failed.map((failure) => failure.pid), [600, 9999]);
  assert.equal(result.ok, false);

  // 正控：同一个 service 对合法 pid 会真的调一次（证明上面的零调用不是因为整条链路坏了）。
  const allowed = await service.kill('demo', [424242]);
  assert.deepEqual(calls, [424242], '正控：允许的 pid 只结束一次');
  assert.deepEqual(allowed.killed, [424242]);
});

test('安全反控：扫描整个失败（枚举不出来）时不放行任何 pid', async () => {
  const { BotDirLockersService } = await import('../src/runtime/delete-lockers/service.js');
  const calls: number[] = [];
  const service = new BotDirLockersService({
    platform: 'win32',
    botDir: () => WIN_DIR,
    runPowerShellScan: async () => ({ ok: false, error: '枚举占用进程失败（服务端日志里有原文）' }),
    getPlatformSessionLockers: async () => [],
    killProcessTree: async (pid: number) => {
      calls.push(pid);
      return true;
    },
    isAlive: () => false,
    now: () => 0,
    sleep: async () => {},
    selfPid: 700,
  });
  const result = await service.kill('demo', [424242]);
  assert.deepEqual(calls, [], '没有新证据就没有授权');
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /枚举失败|没能列出/);
});

// ------------------------------------------------------------------ 4. 前端真挂载（点击 / pending / aria-busy）

const BOT = { id: 'bot-ind-demo', name: '豆见' };

/** 一份「典型」的占用列表：一个外部程序、一个平台自己的 ACP、一个不可结束的自身/祖先。 */
const LOCKERS: any[] = [
  { pid: 9001, name: 'pi-bot', kind: 'platform', reason: 'cwd', files: [], canKill: true, note: 'pi-bot 的 ACP 进程' },
  { pid: 424242, name: 'Code.exe', kind: 'external', reason: 'handle', files: ['home/a.txt'], canKill: true },
  { pid: 700, name: 'explorer.exe', kind: 'self', reason: 'cwd', files: [], canKill: false },
];

function lockedError(lockers: any[], extra: Record<string, unknown> = {}): any {
  return new botData.BotDirLockedError(`删除失败：Bot 目录被 ${lockers.length} 个进程占用。结束它们后可以继续删除。`, {
    lockers,
    detail: 'EPERM: operation not permitted, rename',
    ...extra,
  });
}

function textOf(instance: any): string {
  const parts: string[] = [];
  const walk = (node: any): void => {
    if (typeof node === 'string' || typeof node === 'number') {
      parts.push(String(node));
      return;
    }
    if (!node || !Array.isArray(node.children)) return;
    for (const child of node.children) walk(child);
  };
  walk(instance);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function nodes(root: any, predicate: (node: any) => boolean): any[] {
  return root.findAll((node: any) => typeof node.type === 'string' && predicate(node));
}

function byTestId(root: any, id: string): any {
  return nodes(root, (node) => node.props?.['data-testid'] === id)[0];
}

function hasTestId(root: any, id: string): boolean {
  return nodes(root, (node) => node.props?.['data-testid'] === id).length > 0;
}

function lockerCheckbox(root: any, pid: number): any {
  const found = nodes(root, (node) => node.type === 'input' && String(node.props?.['aria-label'] ?? '').includes(`pid ${pid}`));
  assert.ok(found[0], `找不到 pid ${pid} 的勾选框`);
  return found[0];
}

/** 「连对话一起删」那颗勾选框：它是唯一没有 aria-label 的 checkbox。 */
function purgeCheckbox(root: any): any {
  return nodes(root, (node) => node.type === 'input' && node.props?.type === 'checkbox' && !node.props?.['aria-label'])[0];
}

interface FetchCall {
  url: string;
  method: string;
  body: any;
}

/** 记账 fetch 桩：`lib/api` 在调用时读全局 fetch，所以真请求（kill / DELETE）都能拦到。 */
function stubFetch(respond: (call: FetchCall) => any): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = [];
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (url: any, init: any = {}) => {
    const call: FetchCall = {
      url: String(url),
      method: String(init.method ?? 'GET').toUpperCase(),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const reply = (await respond(call)) ?? {};
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(reply.headers ?? {}),
      json: async () => reply.body ?? {},
      text: async () => JSON.stringify(reply.body ?? {}),
    };
  };
  return {
    calls,
    restore: () => {
      (globalThis as any).fetch = original;
    },
  };
}

function mountDialog(onDelete: any): { tree: any; root: any; opened: boolean[] } {
  const opened: boolean[] = [];
  const tree = renderElement(
    h(dialogs.DeleteBotDialog, {
      open: true,
      onOpenChange: (next: boolean) => {
        opened.push(next);
      },
      bot: BOT,
      onDelete,
    }),
  );
  return { tree, root: tree.root, opened };
}

async function click(instance: any): Promise<void> {
  await renderer.act(async () => {
    instance.props.onClick();
  });
}

async function flush(times = 5): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await renderer.act(async () => {
      await Promise.resolve();
    });
  }
}

/** 先让第一次 DELETE 失败成 409，把弹窗推进「被占用」视图。 */
async function enterLocked(root: any): Promise<void> {
  await click(byTestId(root, 'bot-delete-confirm'));
}

test('键盘外的前端验收：锁视图默认全不勾、自身行禁用、按钮禁用且文案是「先勾选」', async () => {
  const restoreDom = installMinimalDom();
  let deletes = 0;
  const { tree, root } = mountDialog(async () => {
    deletes += 1;
    throw lockedError(LOCKERS);
  });
  try {
    assert.ok(byTestId(root, 'bot-delete-confirm'), '确认按钮先渲染出来（不是空树）');
    await enterLocked(root);
    assert.equal(deletes, 1);

    assert.ok(byTestId(root, 'bot-delete-lockers'), '锁视图必须真的画出来');
    assert.equal(nodes(root, (node) => node.props?.['data-testid'] === 'bot-delete-lockers').length, 1, '锁视图只有一个（不许重复入口）');
    assert.match(textOf(byTestId(root, 'bot-delete-lockers')), /3 个进程正在使用/, '说明里要有数量');
    for (const locker of LOCKERS) {
      assert.ok(hasTestId(root, `bot-delete-locker-${locker.pid}`), `缺少 pid ${locker.pid} 这一行`);
    }

    const kill = byTestId(root, 'bot-delete-kill');
    assert.ok(kill, '锁视图的按钮是「结束选中的…」，不是确认删除');
    assert.equal(nodes(root, (node) => node.props?.['data-testid'] === 'bot-delete-kill').length, 1, '结束按钮只能有一个');
    // P8：一个都没勾时「重试删除」作为次要入口并列显示 —— 用户可能已经在外面把进程关掉了。
    const retry = byTestId(root, 'bot-delete-retry');
    assert.ok(retry, '0 选中时要给「重试删除」，不能只能取消重开');
    assert.equal(retry.props.disabled, false, '次要入口要能点');
    assert.equal(nodes(root, (node) => node.props?.['data-testid'] === 'bot-delete-retry').length, 1, '重试按钮只能有一个');
    assert.equal(byTestId(root, 'bot-delete-confirm'), undefined, '确认按钮必须让位');
    assert.equal(kill.props.disabled, true, '默认 0 个选中：按钮必须禁用（默认勾上就会在这里变红）');
    assert.equal(textOf(kill), '先勾选要结束的进程');
    assert.equal(kill.props['aria-busy'], undefined, '没在结束时不能挂 aria-busy');

    for (const locker of LOCKERS) {
      const box = lockerCheckbox(root, locker.pid);
      assert.equal(box.props.checked, false, `pid ${locker.pid} 默认不许勾上`);
      assert.equal(
        box.props.disabled,
        !locker.canKill || locker.kind === 'self',
        `pid ${locker.pid} 的勾选框可点性要跟着 canKill/self 走`,
      );
    }
    assert.ok(hasTestId(root, 'bot-delete-locker-blocked-700'), '自身/祖先那行要标「无法结束」');
    assert.match(textOf(byTestId(root, 'bot-delete-locker-blocked-700')), /无法结束/);
    assert.ok(hasTestId(root, 'bot-delete-locker-external-warning'), '有外部程序时要提示可能丢未保存的数据');
    assert.match(textOf(byTestId(root, 'bot-delete-locker-external-warning')), /未保存/);
    assert.ok(!hasTestId(root, 'bot-delete-kill-error'), '还没结束过，不该有错误行');

    // 勾选之前点按钮（被禁用的按钮在浏览器里点不到，这里直接调回调）不许发任何请求。
    assert.equal(deletes, 1);
    await click(kill);
    assert.equal(deletes, 1, '0 个选中时点按钮不许触发删除');
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：self 行点了不变；勾外部程序后按钮变「结束选中的 1 个…」并可点；purge 勾选在锁视图里保留且禁用', async () => {
  const restoreDom = installMinimalDom();
  let deletes = 0;
  const options: any[] = [];
  const { tree, root } = mountDialog(async (_id: string, opts: any) => {
    deletes += 1;
    options.push(opts);
    throw lockedError(LOCKERS);
  });
  try {
    // 先勾「连对话一起删」：锁视图必须保留它（重试的删除要是同一次删除）。
    await renderer.act(async () => {
      purgeCheckbox(root).props.onChange({ target: { checked: true } });
    });
    assert.equal(purgeCheckbox(root).props.checked, true);

    await enterLocked(root);
    const purge = purgeCheckbox(root);
    assert.equal(purge.props.checked, true, '锁视图不许把「连对话一起删」重置掉');
    assert.equal(purge.props.disabled, true, '锁视图里它不该被改（勾选要跟重试那次删除一致）');
    assert.equal(options[0].purgeConversations, true);

    const kill = () => byTestId(root, 'bot-delete-kill');
    assert.equal(textOf(kill()), '先勾选要结束的进程');

    // self 行：disabled（浏览器里点不到），直接调 onChange 也不许改变选中数。
    const selfBox = lockerCheckbox(root, 700);
    assert.equal(selfBox.props.disabled, true);
    await renderer.act(async () => {
      selfBox.props.onChange();
    });
    assert.equal(textOf(kill()), '先勾选要结束的进程', 'self 行点了以后按钮文案不许变');
    assert.equal(kill().props.disabled, true);

    // 外部程序：勾上 → 按钮文案变、可点。
    await renderer.act(async () => {
      lockerCheckbox(root, 424242).props.onChange();
    });
    assert.equal(lockerCheckbox(root, 424242).props.checked, true);
    assert.equal(textOf(kill()), '结束选中的 1 个进程并继续删除');
    assert.equal(kill().props.disabled, false);
    assert.equal(byTestId(root, 'bot-delete-retry'), undefined, '勾上进程后「重试删除」让位给「结束选中的…」');

    // 平台自己的 ACP 也在列表里，同样可以勾（canKill:true）→ 2 个。
    await renderer.act(async () => {
      lockerCheckbox(root, 9001).props.onChange();
    });
    assert.equal(textOf(kill()), '结束选中的 2 个进程并继续删除');

    // 取消勾选 → 回到 1。
    await renderer.act(async () => {
      lockerCheckbox(root, 9001).props.onChange();
    });
    assert.equal(textOf(kill()), '结束选中的 1 个进程并继续删除');
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：点「结束…」→ killing（disabled + aria-busy）→ 自动重试同一次删除（同样的 purge）→ 关闭弹窗', async () => {
  const restoreDom = installMinimalDom();
  let releaseKill!: () => void;
  const killGate = new Promise<void>((resolve) => {
    releaseKill = resolve;
  });
  const calls: FetchCall[] = [];
  const fetchStub = stubFetch(async (call) => {
    calls.push(call);
    if (call.url.endsWith('/dir-lockers/kill')) {
      await killGate;
      return { status: 200, body: { ok: true, killed: [424242], failed: [] } };
    }
    return { status: 200, body: { ok: true, purge: {} } };
  });
  let deletes = 0;
  const options: any[] = [];
  const { tree, root, opened } = mountDialog(async (_id: string, opts: any) => {
    deletes += 1;
    options.push(opts);
    if (deletes === 1) throw lockedError(LOCKERS);
  });
  try {
    await renderer.act(async () => {
      purgeCheckbox(root).props.onChange({ target: { checked: true } });
    });
    await enterLocked(root);
    await renderer.act(async () => {
      lockerCheckbox(root, 424242).props.onChange();
    });

    await click(byTestId(root, 'bot-delete-kill'));
    // fetch 还没回：按钮必须 disabled + aria-busy，所有行也不许再被改。
    const busy = byTestId(root, 'bot-delete-kill');
    assert.ok(busy, 'killing 阶段按钮还要在（loading 里），不能消失');
    assert.equal(busy.props.disabled, true, 'killing 时必须 disabled（防连点）');
    assert.equal(busy.props['aria-busy'], true, 'killing 时必须有 aria-busy');
    assert.equal(lockerCheckbox(root, 9001).props.disabled, true, 'killing 时其它行也不许改');
    assert.equal(lockerCheckbox(root, 424242).props.disabled, true);
    const cancel = byTestId(root, 'bot-delete-cancel');
    assert.ok(cancel, 'killing 阶段取消按钮还要在（loading 里不能消失）');
    assert.equal(cancel.props.disabled, true, 'killing 时取消必须禁用（不许关掉等待中的弹窗）');

    releaseKill();
    await flush();
    assert.deepEqual(
      calls.map((call) => [call.method, call.url, call.body]),
      [['POST', '/api/bots/bot-ind-demo/dir-lockers/kill', { pids: [424242] }]],
      '点一次「结束」只发一次 kill，body 只有勾上的 pid',
    );
    assert.equal(deletes, 2, '结束成功之后必须自动重试删除（不用用户再点一次）');
    assert.deepEqual(options, [
      { purgeConversations: true },
      { purgeConversations: true },
    ], '重试的必须是同一次删除：purge 选择原样带过去');
    assert.deepEqual(opened, [false], '删除成功后关闭弹窗');
  } finally {
    fetchStub.restore();
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：重试删除仍然 409 → 换服务端新扫的列表 + 「列表已更新」+ 勾选清零；部分失败逐行显示', async () => {
  const restoreDom = installMinimalDom();
  const secondList = [
    { pid: 31337, name: 'node.exe', kind: 'external', reason: 'handle', files: ['home/b.txt'], canKill: true },
  ];
  const fetchStub = stubFetch((call) => {
    if (call.url.endsWith('/dir-lockers/kill')) {
      return { status: 200, body: { ok: false, killed: [], failed: [{ pid: 424242, message: '权限不足' }] } };
    }
    return { status: 200, body: {} };
  });
  let deletes = 0;
  const { tree, root, opened } = mountDialog(async () => {
    deletes += 1;
    throw deletes === 1 ? lockedError(LOCKERS) : lockedError(secondList);
  });
  try {
    await enterLocked(root);
    await renderer.act(async () => {
      lockerCheckbox(root, 424242).props.onChange();
    });
    await click(byTestId(root, 'bot-delete-kill'));
    await flush();

    assert.equal(deletes, 2, 'kill 之后要重试一次删除');
    assert.deepEqual(opened, [], '仍然被占用：不许关弹窗（关掉就是假装删掉了）');
    assert.ok(hasTestId(root, 'bot-delete-lockers-refreshed'), '要明说「列表已更新」');
    assert.match(textOf(byTestId(root, 'bot-delete-lockers-refreshed')), /列表已更新/);
    assert.ok(hasTestId(root, 'bot-delete-locker-31337'), '新列表要画出来');
    assert.ok(!hasTestId(root, 'bot-delete-locker-424242'), '旧列表要换掉（424242 已经不在新扫描里）');
    assert.equal(lockerCheckbox(root, 31337).props.checked, false, '换新列表后勾选必须清零');

    const failureLine = byTestId(root, 'bot-delete-kill-failure-424242');
    assert.ok(failureLine, 'kill 的逐项失败不许吞掉');
    assert.match(textOf(failureLine), /Code\.exe（pid 424242）没能结束：权限不足/);
    assert.equal(byTestId(root, 'bot-delete-kill').props.disabled, true, '新列表默认 0 个 → 按钮回到禁用');
  } finally {
    fetchStub.restore();
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：扫不到任何进程 → 空列表文案 + 「重试删除」按钮，点了会再打一次 DELETE', async () => {
  const restoreDom = installMinimalDom();
  let deletes = 0;
  const { tree, root } = mountDialog(async () => {
    deletes += 1;
    throw lockedError([]);
  });
  try {
    await enterLocked(root);
    const empty = byTestId(root, 'bot-delete-scan-empty');
    assert.ok(empty, '扫不到人时要有专门那一行');
    assert.match(textOf(empty), /没能确定是哪个进程/);
    assert.equal(byTestId(root, 'bot-delete-kill'), undefined, '没有可勾的行：不该出现「结束选中的…」');
    const retry = byTestId(root, 'bot-delete-retry');
    assert.ok(retry, '空列表必须给「重试删除」这条路（否则也是死路）');
    assert.equal(nodes(root, (node) => node.props?.['data-testid'] === 'bot-delete-retry').length, 1, '重试按钮只能有一个');
    assert.equal(retry.props.disabled, false);
    await click(retry);
    await flush();
    assert.equal(deletes, 2, '重试按钮要真的再删一次');
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：scanError 会显示（「扫不到」不是「没占用」）', async () => {
  const restoreDom = installMinimalDom();
  const { tree, root } = mountDialog(async () => {
    throw lockedError([], { scanError: '枚举占用进程失败（服务端日志里有原文）' });
  });
  try {
    await enterLocked(root);
    const scanError = byTestId(root, 'bot-delete-scan-error');
    assert.ok(scanError, '扫描失败的原因要能看到');
    assert.match(textOf(scanError), /枚举占用进程失败/);
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('killLockersThenDelete：一次 kill + 一次同 URL 同 purge 的 DELETE；kill 的 failed 不吞', async () => {
  const fetchStub = stubFetch((call) => {
    if (call.url.endsWith('/dir-lockers/kill')) {
      return { status: 200, body: { ok: false, killed: [9001], failed: [{ pid: 424242, message: '权限不足' }] } };
    }
    return { status: 200, body: { ok: true, purge: {} } };
  });
  try {
    const result = await botData.killLockersThenDelete({
      botId: BOT.id,
      pids: [9001, 424242],
      lockers: LOCKERS,
      // 真实那条删除函数：URL 的拼法必须与「第一次删除」是同一个来源。
      retryDelete: () => botData.deleteBot(BOT.id, true),
    });
    assert.deepEqual(
      fetchStub.calls.map((call) => [call.method, call.url]),
      [
        ['POST', '/api/bots/bot-ind-demo/dir-lockers/kill'],
        ['DELETE', '/api/bots/bot-ind-demo?purgeConversations=1'],
      ],
      '先 kill 再删；删除的 URL 与 purge 参数要和用户第一次点的一致',
    );
    assert.deepEqual(fetchStub.calls[0].body, { pids: [9001, 424242] });
    assert.equal(result.deleted, true);
    assert.deepEqual(result.killed, [9001]);
    assert.deepEqual(result.failures, [{ pid: 424242, name: 'Code.exe', message: '权限不足' }], 'failed 要带名字交回去');
  } finally {
    fetchStub.restore();
  }

  // 重试删除仍然是 409 → 把新列表交回去，不假装删掉了。
  const stillLocked = stubFetch((call) => {
    if (call.url.endsWith('/dir-lockers/kill')) return { status: 200, body: { ok: true, killed: [424242], failed: [] } };
    return {
      status: 409,
      body: { error: '删除失败：Bot 目录被 1 个进程占用。结束它们后可以继续删除。', code: 'bot_dir_locked', lockers: [LOCKERS[0]], truncated: false },
    };
  });
  try {
    const result = await botData.killLockersThenDelete({
      botId: BOT.id,
      pids: [424242],
      lockers: LOCKERS,
      retryDelete: () => botData.deleteBot(BOT.id, false),
    });
    assert.equal(result.deleted, false);
    assert.equal(botData.isBotDirLockedError(result.locked), true);
    assert.deepEqual(result.locked.lockers.map((locker: any) => locker.pid), [9001]);
    assert.deepEqual(stillLocked.calls.map((call) => call.url), [
      '/api/bots/bot-ind-demo/dir-lockers/kill',
      '/api/bots/bot-ind-demo',
    ]);
  } finally {
    stillLocked.restore();
  }
});

test('deleteBot：409 bot_dir_locked 翻成 BotDirLockedError，lockers/scanError/detail/truncated 完整', async () => {
  const lockers = [LOCKERS[0], LOCKERS[1]];
  const fetchStub = stubFetch(() => ({
    status: 409,
    body: {
      error: '删除失败：Bot 目录被 2 个进程占用。结束它们后可以继续删除。',
      code: 'bot_dir_locked',
      detail: 'EPERM: operation not permitted, rename',
      lockers,
      truncated: true,
      scanError: '枚举占用进程失败（服务端日志里有原文）',
    },
  }));
  try {
    let caught: any;
    try {
      await botData.deleteBot(BOT.id, false);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, '409 必须抛出来，不能静默成功');
    assert.equal(botData.isBotDirLockedError(caught), true);
    assert.equal(caught.lockers.length, 2);
    assert.equal(caught.scanError, '枚举占用进程失败（服务端日志里有原文）');
    assert.equal(caught.detail, 'EPERM: operation not permitted, rename');
    assert.equal(caught.truncated, true, '409 的 truncated 必须跟着进来（列表可能不全，界面要说）');
  } finally {
    fetchStub.restore();
  }
});

test('前端验收：占用者全都不可结束（只有自身/祖先）→ 底部换成「重试删除」而不是永远灰着的结束按钮', async () => {
  const restoreDom = installMinimalDom();
  const selfOnly = [{ pid: 700, name: 'explorer.exe', kind: 'self', reason: 'cwd', files: [], canKill: false }];
  let deletes = 0;
  const options: any[] = [];
  const { tree, root } = mountDialog(async (_id: string, opts: any) => {
    deletes += 1;
    options.push(opts);
    throw lockedError(selfOnly);
  });
  try {
    await renderer.act(async () => {
      purgeCheckbox(root).props.onChange({ target: { checked: true } });
    });
    await enterLocked(root);

    assert.ok(hasTestId(root, 'bot-delete-lockers'), '仍然是锁视图（不是「删掉了」）');
    assert.ok(!hasTestId(root, 'bot-delete-scan-empty'), '列表非空就不说「扫不到人」');
    assert.ok(hasTestId(root, 'bot-delete-locker-700'), '那一行照旧画出来');
    assert.ok(hasTestId(root, 'bot-delete-locker-blocked-700'), '行内那句「无法结束」保留');
    assert.equal(byTestId(root, 'bot-delete-kill'), undefined, '一条能结束的都没有时不该摆结束按钮（它只会永远灰着）');

    const retry = byTestId(root, 'bot-delete-retry');
    assert.ok(retry, '全都不能结束时必须留「重试删除」这一条路，否则就是死路');
    assert.equal(retry.props.disabled, false);
    assert.match(textOf(retry), /重试删除/);
    // 重试那一次删除要带用户原来那份勾选（同一次删除）。
    assert.equal(purgeCheckbox(root).props.checked, true);
    await click(retry);
    await flush();
    assert.equal(deletes, 2, '重试按钮要真的再删一次');
    assert.deepEqual(options, [{ purgeConversations: true }, { purgeConversations: true }]);
  } finally {
    tree.unmount();
    restoreDom();
  }
});

test('前端验收：409 的 truncated 真的进到锁视图，换一份「没截断」的列表时提示要消失', async () => {
  const restoreDom = installMinimalDom();
  const fetchStub = stubFetch((call) =>
    call.url.endsWith('/dir-lockers/kill')
      ? { status: 200, body: { ok: true, killed: [424242], failed: [] } }
      : { status: 200, body: {} },
  );
  const secondList = [{ pid: 31337, name: 'node.exe', kind: 'external', reason: 'handle', files: ['home/b.txt'], canKill: true }];
  let deletes = 0;
  const { tree, root } = mountDialog(async () => {
    deletes += 1;
    throw deletes === 1 ? lockedError(LOCKERS, { truncated: true }) : lockedError(secondList, { truncated: false });
  });
  try {
    await enterLocked(root);
    const hint = byTestId(root, 'bot-delete-lockers-truncated');
    assert.ok(hint, 'truncated=true 时界面上要有一句「列表可能不完整」');
    assert.match(textOf(hint), /不完整/);

    await renderer.act(async () => {
      lockerCheckbox(root, 424242).props.onChange();
    });
    await click(byTestId(root, 'bot-delete-kill'));
    await flush();
    assert.equal(deletes, 2);
    assert.ok(hasTestId(root, 'bot-delete-lockers-refreshed'), '新列表要标「已更新」');
    assert.equal(byTestId(root, 'bot-delete-lockers-truncated'), undefined, '新列表没截断：提示要消失（每次覆盖）');
  } finally {
    fetchStub.restore();
    tree.unmount();
    restoreDom();
  }
});

// ------------------------------------------------------------------ 5. CWD 证据（批处理：Windows 占用扫描新增的 PEB 工作目录）

/**
 * 独立验收「Windows 删除 Bot 占用扫描新增 CWD 证据」这一段，判据自己重写，不复用开发自测里的断言：
 *
 *  - **Node 侧防御性复核**：`reasons:['cwd']` 不可盲信 —— `cwd` 缺失 / 空 / 空白 / 非字符串 / 兄弟目录 / `..` 逃出 /
 *    别盘 / 相对路径，一律不能变成占用者。每条负例夹具里都同时放一个**真在目录里**的 cwd 作正对照，
 *    否则实现若「把 cwd 理由整段丢掉」，负例也会全绿。
 *  - **命中写作**：`cwd` 等于目录本身 / 子目录 / 尾斜杠 / 大小写 / 正反斜杠混用 / `.` 段 → `kind:'external'`、
 *    `reason:'cwd'`、`canKill:true`、`files:[]`、没有 note。
 *  - **合并优先级**：handle > cwd > command-line（与先后顺序无关）、platform > external、self / 祖先带 cwd
 *    也只能是 `self` + `canKill:false`。
 *  - **安全**：`cwd` 只给服务端 `isPathInside` 复核用 —— `BotDirLocker` / JSON / 409 body 里都没有 `cwd` 字段、
 *    命令行或绝对路径；`parseScanReport` 对非字符串 `cwd` 当缺失；`reasons` 白名单只放行三个值。
 *  - **`scan.ps1` 静态断言**（Linux 上没有 PowerShell，与 `test/delete-lockers.test.ts` 的判据刻意错开）：
 *    字节级 BOM + 纯 ASCII、`@()` 禁用形状（含新增的 HashSet/Dictionary）、`PiBotPebCwd` 的类型存在守卫 +
 *    失败静默降级、WOW64 分支排在 `ProcessBasicInformation` 之前、`ERR:` 语义、第 7b 步按分隔符对齐 +
 *    跳过 ERR/空/自身 + 不受时间预算门限制、组装阶段 reasons 顺序与兜底。
 */

const CWD_DIR = 'C:\\Users\\tider\\pi-bot\\bots\\demo';
const CWD_SELF_PID = 700;

/** 独立用例自己定位 scan.ps1（不靠 cwd），再与 `scanScriptPath()` 对一次。 */
function scanPs1Path(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'runtime', 'delete-lockers', 'scan.ps1');
}

/** 读脚本正文：剥 BOM、CRLF 归一成 LF（Windows 工作树 core.autocrlf=true 会把 checkout 写成 CRLF）。 */
function readPs1Source(): string {
  return fs.readFileSync(scanScriptPath(), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

test('CWD 证据：reasons:["cwd"] 不可盲信 —— 兄弟目录 / `..` 逃出 / 别盘 / 相对 / 空 / 空白 / null / 缺失一个都不进列表（同夹具里放真命中做正对照）', () => {
  const notInside: Array<[string, unknown]> = [
    ['兄弟目录 demo2', `${CWD_DIR}2`],
    ['兄弟目录 demo2 的子目录', `${CWD_DIR}2\\home`],
    ['兄弟目录 demo-old', `${CWD_DIR}-old\\home`],
    ['`..` 逃到兄弟目录', `${CWD_DIR}\\..\\demo2`],
    ['`..` 逃到兄弟目录的子目录', `${CWD_DIR}\\..\\demo2\\home`],
    ['`..` 一路爬到上级', `${CWD_DIR}\\home\\..\\..\\..`],
    ['别的盘', 'D:\\bots\\demo'],
    ['系统目录', 'C:\\Windows\\System32'],
    ['相对路径', 'demo\\home'],
    ['空串', ''],
    ['纯空白', '   '],
    ['null', null],
    ['缺失', undefined],
  ];
  const processes = notInside.map(([, cwd], index) => ({
    pid: 8100 + index,
    name: 'node.exe',
    reasons: ['cwd'],
    cwd: cwd as string,
  }));
  // 正对照：同一份夹具里放一个真的落在目录里的 cwd —— 实现若「把 cwd 理由整段丢掉」，这条才会变红。
  processes.push({ pid: 8199, name: 'node.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` });

  const lockers = buildLockers({ dir: CWD_DIR, selfPid: CWD_SELF_PID, platform: 'win32', processes });
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    [8199],
    `只有真的在目录里（或子目录）的 cwd 才算占用者，其余 ${notInside.length} 种写法一个都不能出现`,
  );
  assert.deepEqual([lockers[0].kind, lockers[0].reason, lockers[0].canKill], ['external', 'cwd', true]);
});

test('parseScanReport：cwd 只认非空白字符串（数字 / null / 数组 / 对象 / 布尔 / 空白全当缺失），reasons 白名单只放行 handle / cwd / command-line', () => {
  const report = parseScanReport({
    ok: true,
    dir: CWD_DIR,
    processes: [
      { pid: 8201, reasons: ['cwd'], cwd: 123 },
      { pid: 8202, reasons: ['cwd'], cwd: null },
      { pid: 8203, reasons: ['cwd'], cwd: [CWD_DIR] },
      { pid: 8204, reasons: ['cwd'], cwd: { path: CWD_DIR } },
      { pid: 8205, reasons: ['cwd'], cwd: true },
      { pid: 8206, reasons: ['cwd'], cwd: '   ' },
      { pid: 8207, reasons: ['cwd', 'CWD', 'cwd ', 'commandline', 'handle', 'command-line', 'shell'], cwd: `${CWD_DIR}\\home` },
      { pid: 8208, reasons: 'cwd', cwd: `${CWD_DIR}\\home` },
      { pid: 8209, reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
    ],
  });
  assert.ok(report, '形状合法就必须解析得出来');
  const items = report!.processes!;
  assert.deepEqual(
    items.map((item) => item.pid),
    [8201, 8202, 8203, 8204, 8205, 8206, 8207, 8208, 8209],
    'pid 都合法，一条都不许被丢掉（丢的是非法的 cwd 字段，不是进程）',
  );
  for (const pid of [8201, 8202, 8203, 8204, 8205, 8206]) {
    const item = items.find((entry) => entry.pid === pid)!;
    assert.equal(item.cwd, undefined, `非字符串 / 空白的 cwd 必须当缺失处理（pid ${pid}）`);
  }
  assert.equal(items.find((entry) => entry.pid === 8207)!.cwd, `${CWD_DIR}\\home`, '合法 cwd 原样保留（服务端复核用）');
  assert.deepEqual(
    items.find((entry) => entry.pid === 8207)!.reasons,
    ['cwd', 'handle', 'command-line'],
    'reasons 白名单只放行这三个值（大小写不同的 CWD / 带空格的 cwd / commandline 都丢掉）',
  );
  assert.deepEqual(items.find((entry) => entry.pid === 8208)!.reasons, [], 'reasons 不是数组时当空数组');

  // 生产链路就是 parseScanReport → buildLockers：非字符串 cwd 一个都不能变成占用者，也不许抛错。
  const lockers = buildLockers({ dir: CWD_DIR, selfPid: CWD_SELF_PID, platform: 'win32', processes: items });
  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason]),
    [
      [8207, 'external', 'handle'],
      [8209, 'external', 'cwd'],
    ],
    '8207 同时有 handle 与 cwd 时 reason 取 handle；8208 没有 reasons → 不进列表',
  );
});

test('CWD 证据：cwd 等于目录本身 / 子目录 / 尾斜杠 / 大小写 / 正反斜杠混用 / `.` 段 —— 都算命中（external + cwd + canKill）', () => {
  const inside: Array<[string, string]> = [
    ['目录本身', CWD_DIR],
    ['目录本身 + 尾斜杠', `${CWD_DIR}\\`],
    ['一级子目录', `${CWD_DIR}\\home`],
    ['深层子目录', `${CWD_DIR}\\home\\memory\\deep\\x`],
    ['全小写', CWD_DIR.toLowerCase()],
    ['全大写', CWD_DIR.toUpperCase()],
    ['正斜杠子目录', `${CWD_DIR.replace(/\\/g, '/')}/home`],
    ['正反混用', `${CWD_DIR.replace(/\\/g, '/')}\\home/memory`],
    ['重复反斜杠', `${CWD_DIR}\\\\home`],
    ['`.` 段', `${CWD_DIR}\\.\\home`],
    ['绕一圈回到原处', `${CWD_DIR}\\home\\..\\home`],
  ];
  const processes = inside.map(([, cwd], index) => ({ pid: 8300 + index, name: 'node.exe', reasons: ['cwd'], cwd }));
  const lockers = buildLockers({ dir: CWD_DIR, selfPid: CWD_SELF_PID, platform: 'win32', processes });
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    inside.map((_, index) => 8300 + index),
    `每一种写法都必须命中：${inside.map(([label]) => label).join('、')}`,
  );
  for (const locker of lockers) {
    assert.deepEqual([locker.kind, locker.reason, locker.canKill], ['external', 'cwd', true]);
    assert.deepEqual(locker.files, [], 'cwd 证据没有命中文件');
    assert.equal('note' in locker, false, 'cwd 命中不挂 note（界面按 reason 自己渲染「工作目录」文案）');
  }
  // 目录参数自己带尾斜杠 / 正斜杠时，同一份 cwd 仍要命中
  for (const dirSpelling of [`${CWD_DIR}\\`, CWD_DIR.replace(/\\/g, '/')]) {
    const hit = buildLockers({
      dir: dirSpelling,
      selfPid: CWD_SELF_PID,
      platform: 'win32',
      processes: [{ pid: 8399, name: 'node.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` }],
    });
    assert.deepEqual(hit.map((locker) => locker.pid), [8399], `目录参数写成 ${dirSpelling} 也要命中`);
  }
});

test('CWD 证据合并：handle 盖 cwd、cwd 盖 command-line（与先后顺序无关）、平台会话仍 platform、self / 祖先仍 self 且不可结束', () => {
  const lockers = buildLockers({
    dir: CWD_DIR,
    selfPid: CWD_SELF_PID,
    ancestors: [CWD_SELF_PID, 640],
    platform: 'win32',
    platformSessions: [
      { pid: 8401, cwd: `${CWD_DIR}\\home`, agentId: 'mcode', sessionId: 's-1' },
      { pid: 8402, cwd: `${CWD_DIR}\\home`, agentId: 'mcode', sessionId: 's-2' },
    ],
    processes: [
      // 同一个 pid 分两条来：先 cwd 后 handle
      { pid: 8403, name: 'Code.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
      { pid: 8403, name: 'Code.exe', reasons: ['handle'], files: ['home/a.txt'] },
      // 反过来：先 handle 后 cwd
      { pid: 8404, name: 'Code.exe', reasons: ['handle'], files: [] },
      { pid: 8404, name: 'Code.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
      // command-line 与 cwd 分两条来：cwd 更强
      { pid: 8405, name: 'node.exe', reasons: ['command-line'], commandLine: `node ${CWD_DIR}\\a.js` },
      { pid: 8405, name: 'node.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
      // 平台会话 + cwd 命中：kind 仍 platform，reason cwd，真实进程名盖掉占位名
      { pid: 8401, name: 'node.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
      // 平台会话 + handle + cwd：reason 取 handle
      { pid: 8402, name: 'mcode.exe', reasons: ['handle', 'cwd'], cwd: `${CWD_DIR}\\home` },
      // self / 祖先带 cwd 也只能是 self + 不可结束
      { pid: CWD_SELF_PID, name: 'node.exe', reasons: ['cwd'], cwd: CWD_DIR },
      { pid: 640, name: 'explorer.exe', reasons: ['cwd', 'handle'], cwd: `${CWD_DIR}\\home` },
      // pid ≤ 4 即使 cwd 命中也不能结束
      { pid: 4, name: 'System', reasons: ['cwd'], cwd: `${CWD_DIR}\\home` },
      // 命令行只有相对路径（nohup node web/serve.mjs）：cwd 仍是强证据
      { pid: 8406, name: 'node.exe', reasons: ['cwd'], cwd: `${CWD_DIR}\\home`, commandLine: 'node web/serve.mjs' },
    ],
  });
  const byPid = new Map(lockers.map((locker) => [locker.pid, locker]));
  assert.deepEqual(
    lockers.map((locker) => locker.pid),
    [8401, 8402, 4, 8403, 8404, 8405, 8406, 640, CWD_SELF_PID],
    '排序：platform → external（含 pid 4）→ self，同类按 pid 升序',
  );
  assert.deepEqual(
    [byPid.get(8403)!.kind, byPid.get(8403)!.reason, byPid.get(8403)!.files],
    ['external', 'handle', ['home/a.txt']],
    '先 cwd 后 handle：合并后 reason 取 handle，files 并集保留',
  );
  assert.deepEqual([byPid.get(8404)!.kind, byPid.get(8404)!.reason], ['external', 'handle'], '先 handle 后 cwd：仍是 handle');
  assert.deepEqual([byPid.get(8405)!.kind, byPid.get(8405)!.reason], ['external', 'cwd'], 'cwd 盖过 command-line');
  assert.deepEqual(
    [byPid.get(8401)!.kind, byPid.get(8401)!.reason, byPid.get(8401)!.name, byPid.get(8401)!.canKill],
    ['platform', 'cwd', 'node.exe', true],
    '平台会话 + cwd：仍是 platform，真实进程名盖掉占位名',
  );
  assert.equal(byPid.get(8401)!.note, 'pi-bot 的 ACP 进程', '平台会话的 note 保留');
  assert.deepEqual(
    [byPid.get(8402)!.kind, byPid.get(8402)!.reason, byPid.get(8402)!.name],
    ['platform', 'handle', 'mcode.exe'],
  );
  assert.deepEqual(
    [byPid.get(CWD_SELF_PID)!.kind, byPid.get(CWD_SELF_PID)!.reason, byPid.get(CWD_SELF_PID)!.canKill],
    ['self', 'cwd', false],
    'self 自己带 cwd 也只能是 self + 不可结束',
  );
  assert.deepEqual(
    [byPid.get(640)!.kind, byPid.get(640)!.reason, byPid.get(640)!.canKill],
    ['self', 'handle', false],
    '祖先带 cwd + handle：kind self、reason handle、不可结束',
  );
  assert.deepEqual(
    [byPid.get(4)!.kind, byPid.get(4)!.reason, byPid.get(4)!.canKill],
    ['external', 'cwd', false],
    'pid ≤ 4 命中 cwd 也不可能结束',
  );
  assert.deepEqual([byPid.get(8406)!.kind, byPid.get(8406)!.reason, byPid.get(8406)!.canKill], ['external', 'cwd', true]);
  assert.equal(byPid.get(8406)!.note, undefined, 'cwd 命中不挂「命令行里出现了这个目录」的 note');
});

test('CWD 证据不下发：BotDirLocker 只有 6 个字段，JSON 里没有 cwd 字段 / commandLine / 绝对路径', () => {
  const marker = 'cwd-marker-5a7e';
  const lockers = buildLockers({
    dir: CWD_DIR,
    selfPid: CWD_SELF_PID,
    platform: 'win32',
    processes: [
      {
        pid: 8501,
        name: 'node.exe',
        reasons: ['cwd'],
        cwd: `${CWD_DIR}\\${marker}`,
        commandLine: `node ${CWD_DIR}\\${marker}\\serve.mjs --token s3cr3t-token`,
      },
    ],
  });
  assert.equal(lockers.length, 1);
  assert.deepEqual(
    Object.keys(lockers[0]).sort(),
    ['canKill', 'files', 'kind', 'name', 'pid', 'reason'],
    'cwd / commandLine / 绝对路径都不在 BotDirLocker 里（只给服务端复核用）',
  );
  const json = JSON.stringify(lockers);
  assert.equal(json.includes('"cwd":'), false, 'JSON 里不许出现 cwd 字段');
  assert.equal(json.includes(marker), false, 'cwd 的绝对路径不许进 API 数据');
  assert.equal(json.includes('commandLine'), false, '命令行不许进 API 数据');
  assert.equal(json.includes('s3cr3t-token'), false, '命令行里的 token 不许进 API 数据');
  assert.equal(json.includes('Users'), false, '带用户名的绝对路径不许进 API 数据');
  assert.equal(json.includes('"reason":"cwd"'), true, 'reason 的取值 cwd 是要下发的（界面按它渲染「工作目录」文案）');
});

test('路由 409：cwd 强证据进 lockers（reason cwd / 可结束），但 cwd 字段 / 命令行 / 绝对路径不进响应体', async (t) => {
  const bot = createBot('Ind Cwd Locker');
  const dir = botDir(bot.id);
  const marker = 'cwd-route-marker-91bc';
  useDeleteBot(t, () => {
    throw renameError(bot.id, 'EPERM');
  });
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: fakeScan(
      scanReport(dir, {
        processes: [
          // 命令行只有相对路径、没有文件句柄：只有 cwd 强证据
          { pid: 8601, name: 'node.exe', reasons: ['cwd'], cwd: `${dir}\\${marker}`, commandLine: 'node web/serve.mjs' },
          // 兄弟目录的 cwd + 相对命令行：脚本误报也不能进列表
          { pid: 8602, name: 'node.exe', reasons: ['cwd'], cwd: `${dir}2\\home`, commandLine: 'node web/serve.mjs' },
          // 同一 pid 还有 handle：reason 取 handle
          { pid: 8603, name: 'Code.exe', reasons: ['handle', 'cwd'], cwd: `${dir}\\home`, files: ['home/a.txt'] },
        ],
      }),
    ),
    getPlatformSessionLockers: async () => [],
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  const text = await res.text();
  const body = JSON.parse(text) as any;
  assert.equal(body.code, 'bot_dir_locked');
  assert.deepEqual(
    body.lockers.map((locker: any) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [
      [8601, 'external', 'cwd', true],
      [8603, 'external', 'handle', true],
    ],
    'cwd 命中进列表且可结束；兄弟目录的 cwd 不进；同 pid 有 handle 时 reason 取 handle',
  );
  assert.equal(text.includes('"cwd":'), false, '409 body 里不许有 cwd 字段');
  assert.equal(text.includes(marker), false, 'cwd 的绝对路径不许进 409 body');
  assert.equal(text.includes('serve.mjs'), false, '命令行不许进 409 body');
  assert.equal(Object.keys(body.lockers[0]).sort().join(','), 'canKill,files,kind,name,pid,reason');
  assert.match(body.error, /2 个进程占用/, '文案按合并后的 lockers 条数报数');
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '被占用时 Bot 必须还在原处');
});

test('scan.ps1（CWD）：字节级仍是 UTF-8 BOM + 除 BOM 外纯 ASCII（新增的 C# 与注释里没混进非 ASCII）', () => {
  assert.equal(fs.realpathSync(scanPs1Path()), fs.realpathSync(scanScriptPath()), '独立用例读的必须是 scanScriptPath() 指向的同一份脚本');
  const raw = fs.readFileSync(scanPs1Path());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], '头 3 字节必须是 UTF-8 BOM（PS 5.1 没 BOM 会按 GB2312 解码，多字节字符吃换行 → parse error）');
  const offenders: string[] = [];
  for (let index = 3; index < raw.length; index += 1) {
    if (raw[index] > 0x7f) offenders.push(`byte ${index}: 0x${raw[index].toString(16)}`);
  }
  assert.deepEqual(offenders.slice(0, 5), [], '除 BOM 外必须纯 ASCII（新增的 PEB 代码与注释也不许混进中文）');
});

test('scan.ps1（CWD）：`@()` 包集合的禁用形状（含新增的 HashSet / Dictionary）一个都不许回来', () => {
  const source = readPs1Source();
  for (const shape of [
    '@($processes)',
    '@($processTable.Values)',
    '@($processTable.Keys)',
    '@($matchPids)',
    '@($candidatePids)',
    '@($cwdHits)',
    '@($processNames)',
  ]) {
    assert.equal(source.includes(shape), false, `\`${shape}\` 在 PS 5.1 / pwsh 7.6 真机上抛 ArgumentException`);
  }
  assert.equal(
    /@\(\s*\$(?:processes|matchPids|candidatePids|cwdHits|processNames)\s*\)/.test(source),
    false,
    '带空格 / 换行的同一形状 `@($集合)` 也不许出现',
  );
  assert.ok(source.includes('$processes.ToArray()'), '结果数组继续走 List[object].ToArray()');
  assert.ok(source.includes("$pebCwdSource = @'"), 'PEB 的 C# 源必须是单引号 here-string（不插值，$ 不会被 PowerShell 吃掉）');
});

test('scan.ps1（CWD）：PiBotPebCwd 的 Add-Type 有类型存在守卫、失败静默降级，第 7b 步只在「类型在 + 64 位宿主」时跑', () => {
  const source = readPs1Source();
  assert.ok(source.includes("if (-not ('PiBotPebCwd' -as [type]))"), '同名类在同一 session 重复 Add-Type 会抛：必须先看类型在不在');
  const guarded = /if \(-not \('PiBotPebCwd' -as \[type\]\)\)\s*\{\s*try\s*\{\s*Add-Type -TypeDefinition \$pebCwdSource -Language CSharp -ErrorAction Stop\s*\}\s*catch\s*\{([\s\S]*?)\n\s*\}\s*\n\s*\}/.exec(source);
  assert.ok(guarded, 'PiBotPebCwd 的 Add-Type 必须在 try/catch 里（编译失败要降级，不能打断整个扫描）');
  assert.equal(/\bthrow\b/.test(guarded![1]), false, 'Add-Type 失败的 catch 不许再 throw（否则整次扫描变成 ok:false）');
  assert.equal(guarded![1].includes('$result.ok'), false, 'Add-Type 失败不许把整次扫描标成失败');
  assert.match(
    source,
    /if \(\('PiBotPebCwd' -as \[type\]\) -and \[IntPtr\]::Size -eq 8\) \{/,
    '第 7b 步必须同时要求「类型在」与「64 位宿主」',
  );
  assert.ok(source.indexOf('Add-Type -TypeDefinition $pebCwdSource') < source.indexOf('# 7b.'), 'Add-Type 必须排在 7b 之前（反过来就永远读不到 cwd）');
  assert.ok(
    source.indexOf('# 7b.') > source.indexOf('# 7. Processes whose command line'),
    '7b 排在命令行那一步之后：命令行证据不依赖 PEB，PEB 类型没了它照样要出',
  );
});

test('scan.ps1（CWD）：PEB 读取顺序 —— WOW64 分支先于 ProcessBasicInformation，32 / 64 两套偏移与指针宽度各归其位，失败一律 ERR: 字符串', () => {
  const source = readPs1Source();
  const start = source.indexOf("$pebCwdSource = @'");
  const end = source.indexOf("\n'@", start);
  assert.ok(start > 0 && end > start, '必须能定位 $pebCwdSource 的 here-string');
  const csharp = source.slice(start, end);

  // 先试 WOW64（32 位进程），拿不到再走 64 位 PEB：顺序反了 64 位宿主读 32 位进程会得到一个看似合理的错路径。
  const wow64 = csharp.indexOf('ProcessWow64Information, out wow64Peb');
  const basic = csharp.indexOf('ProcessBasicInformation,');
  assert.ok(wow64 > 0, '必须有 NtQueryWow64Peb(..., ProcessWow64Information, ...) 分支');
  assert.ok(basic > wow64, 'WOW64 分支必须排在 ProcessBasicInformation 之前');
  assert.ok(
    csharp.includes('ReadCwd(handle, wow64Peb, PEB_PROCESS_PARAMETERS_32, PARAMS_CURRENT_DIRECTORY_32, 4)'),
    'WOW64 分支用 32 位偏移 + 4 字节指针',
  );
  assert.ok(
    csharp.includes('return ReadCwd(handle, basic.PebBaseAddress, PEB_PROCESS_PARAMETERS_64, PARAMS_CURRENT_DIRECTORY_64, 8)'),
    '64 位分支用 64 位偏移 + 8 字节指针',
  );
  assert.ok(
    csharp.indexOf('PEB_PROCESS_PARAMETERS_32, PARAMS_CURRENT_DIRECTORY_32, 4') <
      csharp.indexOf('PEB_PROCESS_PARAMETERS_64, PARAMS_CURRENT_DIRECTORY_64, 8'),
    'WOW64 的 ReadCwd 调用必须在前',
  );
  assert.ok(csharp.includes('pointerSize == 8 ? 8 : 4'), 'UNICODE_STRING.Buffer 的偏移必须按指针宽度分叉（Length 2 字节 + padding）');
  assert.ok(csharp.includes('IntPtr.Size != 8') && csharp.includes('ERR:no-64bit-host'), '32 位宿主读不了 64 位 PEB：直接回 ERR:no-64bit-host');
  assert.ok(csharp.includes('GetLongPathName'), '必须用 GetLongPathName 展开 8.3 短路径');
  assert.ok(csharp.includes('if (length == 0) return path;'), 'GetLongPathName 失败（返回 0）时原样返回输入，不把 cwd 弄丢');

  // 失败路径只许是 "ERR:..."（空串 / null 会被调用方当成「没读到」，语义必须是「未知」而不是「未占用」）。
  const getCwdBody = csharp.slice(
    csharp.indexOf('public static string GetCwd(int pid)'),
    csharp.indexOf('private static string ReadCwd('),
  );
  const getCwdReturns = [...getCwdBody.matchAll(/return\s+([^;]+);/g)].map((match) => match[1].trim());
  assert.ok(getCwdReturns.length >= 5, `GetCwd 里应当能抓到至少 5 条 return（实际 ${getCwdReturns.length}）`);
  for (const value of getCwdReturns) {
    assert.match(value, /^(?:"ERR:[^"]*"|ReadCwd\()/, `GetCwd 的 return 只能是 "ERR:..." 或 ReadCwd(...)：${value}`);
  }
  const readCwdBody = csharp.slice(
    csharp.indexOf('private static string ReadCwd('),
    csharp.indexOf('private static IntPtr Add('),
  );
  const readCwdReturns = [...readCwdBody.matchAll(/return\s+([^;]+);/g)].map((match) => match[1].trim());
  assert.ok(readCwdReturns.length >= 6, `ReadCwd 的每条失败路径都要有 return（实际 ${readCwdReturns.length} 条）`);
  for (const value of readCwdReturns) {
    assert.match(value, /^(?:"ERR:[^"]*"|ToLongPath\(cwd\))/, `ReadCwd 的 return 只能是 "ERR:..." 或 ToLongPath(cwd)：${value}`);
  }
});

test('scan.ps1（CWD）：第 7b 步按分隔符对齐、大小写不敏感、跳过 ERR:/空/自身，且不受时间预算门限制', () => {
  const source = readPs1Source();
  const start = source.indexOf('# 7b.');
  const end = source.indexOf('# 8. Assemble:');
  assert.ok(start > 0 && end > start, '必须能定位第 7b 步');
  const step = source.slice(start, end);

  assert.ok(step.includes("$needlePrefix = $needle + '\\'"), '必须构造带尾分隔符的前缀（bots/demo 不许命中 bots/demo2）');
  assert.match(step, /\.StartsWith\(\s*\$needlePrefix\s*,/, '子目录匹配必须用带分隔符的前缀');
  assert.equal(/\.StartsWith\(\s*\$needle\s*[,)]/.test(step), false, '不许裸 StartsWith($needle)：那会把兄弟目录算进来');
  assert.ok(step.includes('Equals($needle'), 'cwd 等于目录本身也要算命中');
  assert.ok((step.match(/OrdinalIgnoreCase/g) ?? []).length >= 2, '相等与前缀两条判定都要大小写不敏感（OrdinalIgnoreCase）');

  assert.ok(step.includes("StartsWith('ERR:'"), '读不到 cwd（ERR:...）必须跳过：未知 ≠ 未占用');
  assert.ok(step.includes('IsNullOrEmpty($cwd)'), '空 cwd 必须跳过');
  assert.ok(step.includes('[PiBotPebCwd]::ToLongPath($needle)'), '目录参数也要展开 8.3 长路径后再比');
  assert.ok(step.includes('$candidatePid -eq $PID'), '扫描器自己不许进候选');
  assert.ok(step.indexOf('$candidatePid -eq $PID') < step.indexOf('GetCwd($candidatePid)'), '先排除自身再读它的 PEB');
  assert.ok(step.includes('$cwdHits[$candidatePid] = $cwdTrim'), '命中的 cwd 写进 cwdHits（trim 后的长路径）');
  assert.ok(step.includes('[void]$matchPids.Add($candidatePid)'), 'cwd 命中的 pid 必须进 matchPids，否则不会出现在报告里');
  assert.equal(step.includes('ElapsedMilliseconds'), false, 'CWD 扫描约 20ms，注释承诺预算耗尽后仍要跑：不许被预算门挡住');

  // 候选 pid 有两个来源：进程快照 + CIM 表（任意一个空 / 失败时另一个还在）。
  assert.ok(step.includes('[System.Diagnostics.Process]::GetProcesses()'), '候选要覆盖 Process.GetProcesses()');
  assert.ok(step.includes('foreach ($tableKey in $processTable.Keys)'), '候选也要覆盖 CIM 表');
  assert.ok(step.includes('$processNames[$livePid] = $liveName'), '进程名表供组装阶段 name 兜底');
});

test('scan.ps1（CWD）：组装阶段 reasons 顺序 handle → cwd → command-line，兜底只在空时生效，cwd 字段只给 cwd 命中', () => {
  const source = readPs1Source();
  const start = source.indexOf('# 8. Assemble:');
  const end = source.indexOf('$result.ok = $true', start);
  assert.ok(start > 0 && end > start, '必须能定位组装阶段');
  const step = source.slice(start, end);

  const handleAdd = step.indexOf("$reasons.Add('handle')");
  const cwdAdd = step.indexOf("$reasons.Add('cwd')");
  const commandAdd = step.indexOf("$reasons.Add('command-line')");
  assert.ok(handleAdd >= 0 && cwdAdd > handleAdd, 'reasons 先 handle 后 cwd');
  assert.ok(commandAdd > cwdAdd, 'reasons 里 cwd 排在 command-line 之前');
  assert.match(step, /if \(\$cwdHits\.ContainsKey\(\$pidValue\)\) \{ \$reasons\.Add\('cwd'\) \}/, '只有 cwd 命中才加 cwd 理由');
  assert.match(
    step,
    /if \(\$reasons\.Count -eq 0\) \{ \$reasons\.Add\('command-line'\) \}/,
    '兜底 command-line 只在一条理由都没有时生效（不能盖掉 cwd）',
  );
  assert.match(
    step,
    /if \(\$cwdHits\.ContainsKey\(\$pidValue\)\) \{ \$entry\['cwd'\] = \$cwdHits\[\$pidValue\] \}/,
    'cwd 字段只在 cwd 命中时写进报告（Node 用它复核，不下发）',
  );
  assert.match(
    step,
    /if \(-not \$name -and \$processNames\.ContainsKey\(\$pidValue\)\) \{ \$name = \$processNames\[\$pidValue\] \}/,
    'CIM 表没名字时用进程名表兜底（否则 cwd 命中的进程只剩「pid N」）',
  );
});
