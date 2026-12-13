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
const { parseScanReport, buildLockers } = await import('../src/runtime/delete-lockers/scan.js');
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
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\a.txt`] },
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
      [4242, 'external', true],
      [5555, 'possible', true],
      [600, 'self', false],
    ],
    '排序与 canKill：平台会话在最上、external 按 pid 升序、possible 其后、self 垫底且不可结束',
  );
  assert.deepEqual(
    body.lockers.find((locker: any) => locker.pid === 4242).files,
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
      scanReport(botDir(bot.id), { processes: [{ pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] }] }),
    ),
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}?purgeConversations=1`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  const body = (await res.json()) as any;
  assert.equal(body.code, 'bot_dir_locked');
  assert.deepEqual(
    body.lockers.map((locker: any) => locker.pid),
    [4242],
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
        processes: [{ pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] }],
      }),
    ),
    killProcessTree: async () => true,
    isAlive: () => false,
  });

  const badBodies: Array<[string, unknown]> = [
    ['缺字段', {}],
    ['null', { pids: null }],
    ['字符串', { pids: '4242' }],
    ['字符串数字的数组', { pids: ['4242'] }],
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
      scanReport(dir, { processes: [{ pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] }] }),
    ),
    killProcessTree: kill.killProcessTree,
    isAlive: () => false,
  });
  const duplicated = await postKill(bot.id, { pids: [4242, 4242] });
  assert.equal(duplicated.status, 200);
  const duplicatedBody = (await duplicated.json()) as any;
  assert.deepEqual(duplicatedBody.killed, [4242]);
  assert.deepEqual(kill.pids, [4242], '重复 pid 只许结束一次');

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
          { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] },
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

  const res = await postKill(bot.id, { pids: [process.pid, 600, 3, 4242] });
  assert.equal(res.status, 200, '杀不了不是 HTTP 错误：逐项 failed 就是 200');
  const body = (await res.json()) as any;
  assert.deepEqual(kill.pids, [4242], '只有 4242 能落到 taskkill：self / 祖先 / 系统进程一个都不许');
  assert.deepEqual(body.killed, [4242]);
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

  const kill = await postKill(bot.id, { pids: [4242] });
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
    return { ok: true, report: scanReport(botDir(bot.id), { processes: [{ pid: 4242, name: 'x.exe', reasons: ['handle'], files: [] }] }) };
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
      { pid: 4242, cwd: `${dir}\\home`, agentId: 'mcode', sessionId: 's-1' }, // 平台会话
      { pid: 700, cwd: dir, agentId: 'mcode', sessionId: 's-2' }, // 自己（不该出现，但必须挡住）
    ],
    processes: [
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\a.txt`, `${dir}\\home\\b.txt`] },
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [`${dir}\\home\\c.txt`, `${dir}\\home\\a.txt`] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] }, // 祖先被 RM 报成外部程序
      { pid: 5555, name: 'Code.exe', reasons: ['command-line'], files: [] },
      { pid: 3, name: 'System', reasons: ['handle'], files: [] },
    ],
    platform: 'win32',
  });

  assert.deepEqual(
    lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [
      [4242, 'platform', 'handle', true],
      [3, 'external', 'handle', false],
      [5555, 'possible', 'command-line', true],
      [600, 'self', 'handle', false],
      [700, 'self', 'cwd', false],
    ],
    '排序按 kind、同类按 pid；同一个 pid 只出现一次；祖先 kind 不许被 handle 覆盖成 external',
  );
  const merged = lockers.find((locker) => locker.pid === 4242)!;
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
      { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] },
      { pid: 600, name: 'explorer.exe', reasons: ['handle'], files: [] },
      { pid: 2, name: 'csrss.exe', reasons: ['handle'], files: [] },
    ],
    platform: 'win32',
  });
  const { accepted, rejected } = validateKillTargets([4242, 600, 2, 777, 700], lockers, 700);
  assert.deepEqual(accepted.map((locker) => locker.pid), [4242]);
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
          { pid: 4242, name: 'mcode.exe', reasons: ['handle'], files: [] },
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
  const allowed = await service.kill('demo', [4242]);
  assert.deepEqual(calls, [4242], '正控：允许的 pid 只结束一次');
  assert.deepEqual(allowed.killed, [4242]);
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
  const result = await service.kill('demo', [4242]);
  assert.deepEqual(calls, [], '没有新证据就没有授权');
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].message, /枚举失败|没能列出/);
});

// ------------------------------------------------------------------ 4. 前端真挂载（点击 / pending / aria-busy）

const BOT = { id: 'bot-ind-demo', name: '豆见' };

/** 一份「典型」的占用列表：一个外部程序、一个平台自己的 ACP、一个不可结束的自身/祖先。 */
const LOCKERS: any[] = [
  { pid: 9001, name: 'pi-bot', kind: 'platform', reason: 'cwd', files: [], canKill: true, note: 'pi-bot 的 ACP 进程' },
  { pid: 4242, name: 'Code.exe', kind: 'external', reason: 'handle', files: ['home/a.txt'], canKill: true },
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
      lockerCheckbox(root, 4242).props.onChange();
    });
    assert.equal(lockerCheckbox(root, 4242).props.checked, true);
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
      return { status: 200, body: { ok: true, killed: [4242], failed: [] } };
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
      lockerCheckbox(root, 4242).props.onChange();
    });

    await click(byTestId(root, 'bot-delete-kill'));
    // fetch 还没回：按钮必须 disabled + aria-busy，所有行也不许再被改。
    const busy = byTestId(root, 'bot-delete-kill');
    assert.ok(busy, 'killing 阶段按钮还要在（loading 里），不能消失');
    assert.equal(busy.props.disabled, true, 'killing 时必须 disabled（防连点）');
    assert.equal(busy.props['aria-busy'], true, 'killing 时必须有 aria-busy');
    assert.equal(lockerCheckbox(root, 9001).props.disabled, true, 'killing 时其它行也不许改');
    assert.equal(lockerCheckbox(root, 4242).props.disabled, true);
    const cancel = byTestId(root, 'bot-delete-cancel');
    assert.ok(cancel, 'killing 阶段取消按钮还要在（loading 里不能消失）');
    assert.equal(cancel.props.disabled, true, 'killing 时取消必须禁用（不许关掉等待中的弹窗）');

    releaseKill();
    await flush();
    assert.deepEqual(
      calls.map((call) => [call.method, call.url, call.body]),
      [['POST', '/api/bots/bot-ind-demo/dir-lockers/kill', { pids: [4242] }]],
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
      return { status: 200, body: { ok: false, killed: [], failed: [{ pid: 4242, message: '权限不足' }] } };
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
      lockerCheckbox(root, 4242).props.onChange();
    });
    await click(byTestId(root, 'bot-delete-kill'));
    await flush();

    assert.equal(deletes, 2, 'kill 之后要重试一次删除');
    assert.deepEqual(opened, [], '仍然被占用：不许关弹窗（关掉就是假装删掉了）');
    assert.ok(hasTestId(root, 'bot-delete-lockers-refreshed'), '要明说「列表已更新」');
    assert.match(textOf(byTestId(root, 'bot-delete-lockers-refreshed')), /列表已更新/);
    assert.ok(hasTestId(root, 'bot-delete-locker-31337'), '新列表要画出来');
    assert.ok(!hasTestId(root, 'bot-delete-locker-4242'), '旧列表要换掉（4242 已经不在新扫描里）');
    assert.equal(lockerCheckbox(root, 31337).props.checked, false, '换新列表后勾选必须清零');

    const failureLine = byTestId(root, 'bot-delete-kill-failure-4242');
    assert.ok(failureLine, 'kill 的逐项失败不许吞掉');
    assert.match(textOf(failureLine), /Code\.exe（pid 4242）没能结束：权限不足/);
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
      return { status: 200, body: { ok: false, killed: [9001], failed: [{ pid: 4242, message: '权限不足' }] } };
    }
    return { status: 200, body: { ok: true, purge: {} } };
  });
  try {
    const result = await botData.killLockersThenDelete({
      botId: BOT.id,
      pids: [9001, 4242],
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
    assert.deepEqual(fetchStub.calls[0].body, { pids: [9001, 4242] });
    assert.equal(result.deleted, true);
    assert.deepEqual(result.killed, [9001]);
    assert.deepEqual(result.failures, [{ pid: 4242, name: 'Code.exe', message: '权限不足' }], 'failed 要带名字交回去');
  } finally {
    fetchStub.restore();
  }

  // 重试删除仍然是 409 → 把新列表交回去，不假装删掉了。
  const stillLocked = stubFetch((call) => {
    if (call.url.endsWith('/dir-lockers/kill')) return { status: 200, body: { ok: true, killed: [4242], failed: [] } };
    return {
      status: 409,
      body: { error: '删除失败：Bot 目录被 1 个进程占用。结束它们后可以继续删除。', code: 'bot_dir_locked', lockers: [LOCKERS[0]], truncated: false },
    };
  });
  try {
    const result = await botData.killLockersThenDelete({
      botId: BOT.id,
      pids: [4242],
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
      ? { status: 200, body: { ok: true, killed: [4242], failed: [] } }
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
      lockerCheckbox(root, 4242).props.onChange();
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
