/**
 * Windows 删除 Bot 被占用：HTTP 契约（规格 `scratch/win-bot-delete-lockers-spec.md` §2 / §5）。
 *
 * 这里跑的是**真的路由**（`src/server.ts` 的 app），只把两处换成假的：
 *
 * - `botDirLockers.deps`（`platform:'win32'` + 假扫描 + 假 taskkill）—— 于是 Linux 上也能把 409 那条
 *   分支钉住，不需要 Windows 真机；
 * - `platform.store.deleteBot`（抛 `EPERM`）—— 真的 Windows 目录锁在 Linux 上造不出来。
 *
 * 反控是另一半：非 Windows、以及非占用类错误码，响应必须与今天**逐字一致**（500 + 那句
 * `删除失败，Bot 仍保留在原处：…`）。删成功时的响应也逐字不变（`{"ok":true}`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dirlockers-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(ROOT, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const { botDir } = await import('../src/config.js');
const { botDirLockers } = await import('../src/runtime/delete-lockers/service.js');
const { parseScanReport } = await import('../src/runtime/delete-lockers/scan.js');

after(async () => {
  await platform.stop();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

type LockerDeps = typeof botDirLockers.deps;

/** 只在本次用例里换 deps：`t.after` 恢复原值，用例之间不许互相串味。 */
function useDeps(t: TestContext, overrides: Partial<LockerDeps>): void {
  const original = { ...botDirLockers.deps };
  botDirLockers.deps = { ...original, ...overrides };
  t.after(() => {
    botDirLockers.deps = original;
  });
}

/** 把「rename 抛 EPERM」这件事注入到 store 上（Windows 目录锁在 Linux 造不出来）。 */
function useDeleteBot(t: TestContext, impl: (botId: string) => void): void {
  const original = platform.store.deleteBot;
  platform.store.deleteBot = impl as typeof original;
  t.after(() => {
    platform.store.deleteBot = original;
  });
}

function permissionError(botId: string): NodeJS.ErrnoException {
  const error = new Error(
    `EPERM: operation not permitted, rename '${botDir(botId)}' -> '${path.join(ROOT, 'trash', `${botId}--2026-12-13T14-55-31-989Z`)}'`,
  ) as NodeJS.ErrnoException;
  error.code = 'EPERM';
  return error;
}

/** 一份 `scan.ps1` 形状的报告：一个文件句柄占用 + 一个命令行命中。 */
function fakeScan(dir: string) {
  return async () => ({
    ok: true,
    report: parseScanReport({
      ok: true,
      dir,
      truncated: false,
      ancestors: [process.pid],
      processes: [
        {
          pid: 4242,
          name: 'mcode.exe',
          reasons: ['handle'],
          files: ['home/a.txt'],
          commandLine: `mcode --cwd ${dir}`,
          exePath: 'C:\\Tools\\mcode.exe',
        },
        { pid: 5555, name: 'Code.exe', reasons: ['command-line'], files: [] },
      ],
    }),
  });
}

function createBot(name: string) {
  return platform.store.createBot({ name, soul: `# ${name}\n` });
}

test('DELETE：win32 上 rename EPERM → 409 bot_dir_locked + 占用进程列表（Bot 仍在原处）', async (t) => {
  const bot = createBot('Locked Dir');
  const error = permissionError(bot.id);
  useDeleteBot(t, () => {
    throw error;
  });
  useDeps(t, { platform: 'win32', sleep: async () => {}, runPowerShellScan: fakeScan(botDir(bot.id)) });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  const body = (await res.json()) as {
    error: string;
    code: string;
    detail: string;
    lockers: Array<{ pid: number; kind: string; reason: string; canKill: boolean; files: string[] }>;
    truncated: boolean;
  };
  assert.equal(body.code, 'bot_dir_locked');
  assert.equal(body.error, '删除失败：Bot 目录被 2 个进程占用。结束它们后可以继续删除。');
  assert.equal(body.detail, error.message);
  assert.equal(body.truncated, false);
  assert.deepEqual(
    body.lockers.map((locker) => [locker.pid, locker.kind, locker.reason, locker.canKill]),
    [
      [4242, 'external', 'handle', true],
      [5555, 'possible', 'command-line', true],
    ],
  );
  assert.deepEqual(body.lockers[0].files, ['home/a.txt']);
  // P7：命令行可能带 token / 用户名，exePath 带安装路径，409 body 里一律不许出现（UI 从不渲染它们）。
  assert.equal('commandLine' in body.lockers[0], false, '409 body 不许带命令行');
  assert.equal('exePath' in body.lockers[0], false, '409 body 不许带可执行文件路径');
  assert.equal(JSON.stringify(body).includes('--cwd'), false, '409 body 的 JSON 里不许出现命令行原文');
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '被占用时 Bot 必须还在原处');
});

test('DELETE：非 Windows 同一个错误 → 500 文案逐字不变，且不重试', async (t) => {
  const bot = createBot('Locked Dir Linux');
  const error = permissionError(bot.id);
  let attempts = 0;
  let slept = 0;
  useDeleteBot(t, (botId) => {
    attempts += 1;
    throw permissionError(botId);
  });
  useDeps(t, {
    platform: 'linux',
    sleep: async () => {
      slept += 1;
    },
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: `删除失败，Bot 仍保留在原处：${error.message}` });
  assert.equal(attempts, 1, '非 Windows 不重试：行为要与今天逐字一致');
  assert.equal(slept, 0);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id);
});

test('DELETE：win32 上的非占用错误码（ENOSPC）仍走今天的 500', async (t) => {
  const bot = createBot('Dir No Space');
  useDeleteBot(t, () => {
    throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
  });
  useDeps(t, { platform: 'win32', sleep: async () => {} });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: '删除失败，Bot 仍保留在原处：ENOSPC: no space left on device, rename' });
});

test('DELETE：win32 上等 500ms 后重试成功 → 与今天一样 200 {"ok":true}', async (t) => {
  const bot = createBot('Dir Transient Lock');
  const original = platform.store.deleteBot.bind(platform.store);
  let attempts = 0;
  const delays: number[] = [];
  useDeleteBot(t, (botId) => {
    attempts += 1;
    if (attempts === 1) throw permissionError(botId);
    original(botId);
  });
  useDeps(t, {
    platform: 'win32',
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [500]);
  assert.equal(platform.store.getBot(bot.id), undefined);
  assert.equal(fs.existsSync(botDir(bot.id)), false);
});

test('GET /api/bots/:id/dir-lockers：404 / 200（win32 列表）/ 200（非 Windows 只 supported:false）', async (t) => {
  const bot = createBot('Dir Lockers Read');
  useDeps(t, { platform: 'win32', runPowerShellScan: fakeScan(botDir(bot.id)) });

  const missing = await app.request('http://localhost/api/bots/nope/dir-lockers');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Bot 不存在' });

  const ok = await app.request(`http://localhost/api/bots/${bot.id}/dir-lockers`);
  assert.equal(ok.status, 200);
  const scan = (await ok.json()) as {
    supported: boolean;
    lockers: Array<{ pid: number }>;
    truncated: boolean;
    error: string | null;
    scannedAt: number;
  };
  assert.equal(scan.supported, true);
  assert.equal(scan.error, null);
  assert.equal(scan.truncated, false);
  assert.deepEqual(scan.lockers.map((locker) => locker.pid), [4242, 5555]);
  // P7：GET 与 409 同形，命令行 / 安装路径都不下发。
  assert.equal('commandLine' in scan.lockers[0], false, 'GET 响应不许带命令行');
  assert.equal('exePath' in scan.lockers[0], false, 'GET 响应不许带可执行文件路径');
  assert.equal(typeof scan.scannedAt, 'number');

  // 非 Windows：200 + supported:false，不是 HTTP 错误
  useDeps(t, { platform: 'linux' });
  const unsupported = await app.request(`http://localhost/api/bots/${bot.id}/dir-lockers`);
  assert.equal(unsupported.status, 200);
  const unsupportedBody = (await unsupported.json()) as { supported: boolean; lockers: unknown[]; error: string };
  assert.equal(unsupportedBody.supported, false);
  assert.deepEqual(unsupportedBody.lockers, []);
  assert.equal(unsupportedBody.error, '只有 Windows 支持枚举占用进程');
});

test('GET/DELETE：枚举脚本直接抛错 → 不 500、不回异常原文，平台会话仍列出来（P2-4）', async (t) => {
  const bot = createBot('Dir Scan Throws');
  const dir = botDir(bot.id);
  useDeps(t, {
    platform: 'win32',
    sleep: async () => {},
    runPowerShellScan: async () => {
      throw new Error('boom-scan');
    },
    getPlatformSessionLockers: async () => [{ pid: 8888, cwd: `${dir}/home`, agentId: 'mcode', sessionId: 's-1' }],
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}/dir-lockers`);
  assert.equal(res.status, 200, '枚举失败是「这个环境看不到」，不是 HTTP 错误');
  const scan = (await res.json()) as {
    supported: boolean;
    lockers: Array<{ pid: number; kind: string; reason: string }>;
    truncated: boolean;
    error: string;
  };
  assert.equal(scan.supported, false);
  assert.equal(scan.truncated, false);
  assert.deepEqual(
    scan.lockers.map((locker) => [locker.pid, locker.kind, locker.reason]),
    [[8888, 'platform', 'cwd']],
    '系统层枚举挂了，平台自己记着的 ACP 会话仍要列出来',
  );
  assert.match(scan.error, /枚举占用进程失败/);
  assert.equal(JSON.stringify(scan).includes('boom-scan'), false, '异常原文只进服务端日志');

  // 同一条注入走 DELETE：rename EPERM → 409，`scanError` 也必须是同一句人话。
  useDeleteBot(t, (botId) => {
    throw permissionError(botId);
  });
  const del = await app.request(`http://localhost/api/bots/${bot.id}`, { method: 'DELETE' });
  assert.equal(del.status, 409);
  const body = (await del.json()) as {
    code: string;
    error: string;
    lockers: Array<{ pid: number }>;
    scanError?: string;
  };
  assert.equal(body.code, 'bot_dir_locked');
  assert.match(body.error, /1 个进程占用/);
  assert.deepEqual(body.lockers.map((locker) => locker.pid), [8888]);
  assert.match(body.scanError ?? '', /枚举占用进程失败/);
  assert.equal(JSON.stringify(body).includes('boom-scan'), false, '409 里也不许出现异常原文');
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '被占用时 Bot 必须还在原处');
});

test('POST /api/bots/:id/dir-lockers/kill：404 / 400 invalid_pids / 400 unsupported / 200', async (t) => {
  const bot = createBot('Dir Lockers Kill');
  const url = `http://localhost/api/bots/${bot.id}/dir-lockers/kill`;
  const post = (body: unknown) =>
    app.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  assert.equal((await app.request('http://localhost/api/bots/nope/dir-lockers/kill', { method: 'POST' })).status, 404);

  useDeps(t, { platform: 'win32', runPowerShellScan: fakeScan(botDir(bot.id)) });

  for (const body of [{}, { pids: [] }, { pids: '4242' }, { pids: [0] }, { pids: [1.5] }, { pids: Array.from({ length: 21 }, (_, index) => 100 + index) }]) {
    const res = await post(body);
    assert.equal(res.status, 400, `应当拒绝 ${JSON.stringify(body)}`);
    assert.equal(((await res.json()) as { code: string }).code, 'invalid_pids');
  }

  useDeps(t, { platform: 'linux' });
  const unsupported = await post({ pids: [4242] });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(await unsupported.json(), { code: 'unsupported', error: '只有 Windows 支持结束占用进程' });

  // 回到 win32：只结束新扫描里出现且 canKill 的 pid，其余逐项进 failed
  const killed: number[] = [];
  useDeps(t, {
    platform: 'win32',
    runPowerShellScan: fakeScan(botDir(bot.id)),
    killProcessTree: async (pid) => {
      killed.push(pid);
      return true;
    },
    isAlive: () => false,
    sleep: async () => {},
  });
  const res = await post({ pids: [4242, process.pid, 999999] });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    killed: number[];
    failed: Array<{ pid: number; message: string }>;
  };
  assert.deepEqual(killed, [4242], 'self 与「不在新扫描里」的 pid 都不许落到 taskkill');
  assert.equal(body.ok, false);
  assert.deepEqual(body.killed, [4242]);
  assert.deepEqual(body.failed.map((failure) => failure.pid), [process.pid, 999999]);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, 'kill 不执行删除：Bot 还在，等前端重试 DELETE');
});

test('平台工具 bots.delete：win32 目录被占用 → ok:false + 可读 message（不要求 409 形状）', async (t) => {
  const bot = createBot('Dir Lockers Tool');
  useDeleteBot(t, (botId) => {
    throw permissionError(botId);
  });
  useDeps(t, { platform: 'win32', sleep: async () => {}, runPowerShellScan: fakeScan(botDir(bot.id)) });

  const result = await platform['services'].deleteBot?.(bot.id);
  assert.equal(result?.ok, false);
  assert.match(result?.message ?? '', /删除失败：Bot 目录被 2 个进程占用/);
  assert.match(result?.message ?? '', /mcode\.exe（pid 4242）/);
  assert.equal(platform.store.getBot(bot.id)?.id, bot.id, '工具路径失败时 Bot 也要留在原处');
});
