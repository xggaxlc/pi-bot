/**
 * ACP 核心安全与生命周期（P0/P1）门禁。
 *
 * 这里只测**真的会伤到人**的那些点：子进程环境不泄漏平台变量、进程组清理、热会话上限、模型/思考等级回落、
 * 会话超时的可读错误、非法 cwd 报错。全部走假 ACP agent（`test/fixtures/fake-acp-agent.mjs`）的真实协议往返，
 * 不打桩 manager 的内部方法。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-hardening-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  AcpClientError,
  AcpClientManager,
  buildAcpChildEnv,
  isPlatformOnlyEnvKey,
  killAcpProcessGroup,
  resolvePromptTimeoutSec,
  resolveThinkingValue,
} = await import('../src/runtime/acp-manager.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('buildAcpChildEnv: 平台专属变量一律剥离，agent 的 env 也补不回来，模型厂商 key 保留', () => {
  const env = buildAcpChildEnv({
    PI_BOT_DATA: '/evil',
    PI_MODELS_PATH: '/evil/models.json',
    PI_ACP_CONFIG_PATH: '/evil/acp.json',
    PI_BOT_EXT_NONCE: 'n',
    PI_BOT_ALLOWED_HOSTS: 'evil.example',
    GEMINI_API_KEY: 'keep-me',
    ACP_TEST_SECRET: 'tok',
  });
  for (const key of Object.keys(env)) {
    assert.equal(isPlatformOnlyEnvKey(key), false, `平台变量泄漏给了外部 CLI: ${key}`);
  }
  assert.equal(env.PI_BOT_DATA, undefined);
  assert.equal(env.PI_MODELS_PATH, undefined);
  assert.equal(env.PI_ACP_CONFIG_PATH, undefined);
  assert.equal(env.PI_BOT_EXT_NONCE, undefined);
  assert.equal(env.PI_BOT_ALLOWED_HOSTS, undefined);
  assert.equal(env.GEMINI_API_KEY, 'keep-me');
  assert.equal(env.ACP_TEST_SECRET, 'tok');
});

test('resolvePromptTimeoutSec: 夹到 1..ACP_MAX_TIMEOUT_SEC，配置值只是默认值', () => {
  assert.equal(resolvePromptTimeoutSec(undefined, undefined), 600);
  assert.equal(resolvePromptTimeoutSec(undefined, 120), 120);
  assert.equal(resolvePromptTimeoutSec(999999, undefined), 3600);
  assert.equal(resolvePromptTimeoutSec(0, undefined), 1);
  assert.equal(resolvePromptTimeoutSec(-5, undefined), 1);
  assert.equal(resolvePromptTimeoutSec(Number.NaN, 90), 90);
  assert.equal(resolvePromptTimeoutSec(42.9, undefined), 42);
});

test('resolveThinkingValue: 优先直传 CLI 显式声明的档位（含 max/ultra），未声明时才归一化平台词并回退', () => {
  const neon = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Extra' },
  ];
  // Antigravity 等未声明 max/off/minimal 时，按平台词归一化与回退
  assert.equal(resolveThinkingValue('max', neon), 'xhigh');
  assert.equal(resolveThinkingValue('off', neon), 'low');
  assert.equal(resolveThinkingValue('minimal', neon), 'low');

  // Codex 自定义模型显式声明了 max / ultra 时，必须原样保留而不是降级成 high
  const codexDeepSeek = [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
    { id: 'ultra', name: 'Ultra' },
  ];
  assert.equal(resolveThinkingValue('max', codexDeepSeek), 'max');
  assert.equal(resolveThinkingValue('ultra', codexDeepSeek), 'ultra');
  assert.equal(resolveThinkingValue('xhigh', codexDeepSeek), 'max');
  assert.equal(resolveThinkingValue('max', [{ id: 'max', name: 'Max' }, { id: 'high', name: 'High' }]), 'max');

  // 没报选项时走归一化后的词
  assert.equal(resolveThinkingValue('minimal', []), 'low');
  assert.equal(resolveThinkingValue('off', []), 'low');
  assert.equal(resolveThinkingValue('max', []), 'xhigh');
  for (const requested of ['max', 'off', 'minimal', 'xhigh', 'high', 'medium', 'low']) {
    for (const supported of [neon, [{ id: 'high', name: 'High' }], []]) {
      const value = resolveThinkingValue(requested, supported);
      assert.ok(
        value === undefined || !['max', 'off', 'minimal'].includes(value),
        `${requested} -> ${String(value)} 在未声明该档位时不能直接下发`,
      );
    }
  }
});

test('子进程环境：平台数据目录不随 spawn 泄漏；read_only 不再放行 fetch；未知模型回落', async () => {
  const cfgPath = path.join(testDir, 'acp-env.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'hardened',
    {
      name: 'Hardened',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'read_only',
      // 显式配置也补不回平台变量：剥离发生在合并之后。
      env: { PI_BOT_DATA: '/evil', PI_MODELS_PATH: '/evil.json', ACP_TEST_SECRET: 'tok-ok' },
    },
    cfgPath,
  );
  try {
    const envRun = await manager.runPrompt({
      agentId: 'hardened',
      prompt: 'CHECK_PLATFORM_ENV CHECK_ENV',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(envRun.text.includes('pibotdata=none'), `PI_BOT_DATA 泄漏: ${envRun.text}`);
    assert.ok(envRun.text.includes('models=none'), `PI_MODELS_PATH 泄漏: ${envRun.text}`);
    assert.ok(envRun.text.includes('env=tok-ok'), 'agent 自己的 env 必须保留');

    const readRun = await manager.runPrompt({
      agentId: 'hardened',
      prompt: 'ASK_PERMISSION_READ',
      cwd: workspaceDir,
      sessionId: envRun.sessionId,
      customPath: cfgPath,
    });
    assert.ok(readRun.text.includes('perm=allow-1'), 'read_only 应放行只读工具');

    const fetchRun = await manager.runPrompt({
      agentId: 'hardened',
      prompt: 'ASK_PERMISSION_FETCH',
      cwd: workspaceDir,
      sessionId: envRun.sessionId,
      customPath: cfgPath,
    });
    assert.ok(fetchRun.text.includes('perm=reject-1'), 'read_only 不该放行 fetch（出网请求）');

    // A model the CLI no longer offers must not abort the turn: fall back to the session's initial model.
    const staleModel = await manager.runPrompt({
      agentId: 'hardened',
      prompt: 'model check',
      cwd: workspaceDir,
      sessionId: envRun.sessionId,
      model: 'gemini-9-removed',
      customPath: cfgPath,
    });
    assert.ok(staleModel.text.includes('model=gemini-4-neon'), staleModel.text);
    assert.equal(staleModel.text.includes('gemini-9-removed'), false);
  } finally {
    await manager.closeAll();
  }
});

test('非法 cwd 与 session/new 超时都是可读错误，不回落到 process.cwd()', async () => {
  const cfgPath = path.join(testDir, 'acp-cwd.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 60 });
  manager.upsertAgent(
    'cwd-agent',
    { name: 'Cwd', command: process.execPath, args: [fixturePath], cwd: workspaceDir },
    cfgPath,
  );
  try {
    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'cwd-agent',
          prompt: 'nope',
          cwd: path.join(testDir, 'does-not-exist'),
          customPath: cfgPath,
        }),
      (error: unknown) =>
        error instanceof AcpClientError &&
        /工作目录不存在/.test(error.message),
    );

    await assert.rejects(
      () =>
        manager.runPrompt({
          agentId: 'cwd-agent',
          prompt: 'nope',
          cwd: path.join(testDir, 'cwd.json'),
          customPath: cfgPath,
        }),
      (error: unknown) => error instanceof AcpClientError && /必须是绝对路径|不是目录|不存在/.test(error.message),
    );

    // session/new 超时：让假 agent 慢 800ms 才回 session/new，再把预算压到 150ms——超时必然先到。
    // 原来给 1ms，赌的是「1 毫秒内跑不完一次 IPC 往返」：本机成立，CI（Linux）上 session/new 抢在定时器
    // 之前完成，assert.rejects 就报 Missing expected rejection。慢响应 + 短预算与机器快慢无关。
    const slow = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 150 });
    slow.upsertAgent(
      'slow-create',
      {
        name: 'SlowCreate',
        command: process.execPath,
        args: [fixturePath],
        cwd: workspaceDir,
        env: { FAKE_ACP_SLOW_SESSION_NEW_MS: '800' },
      },
      cfgPath,
    );
    try {
      await assert.rejects(
        () =>
          slow.runPrompt({
            agentId: 'slow-create',
            prompt: 'slow create',
            cwd: workspaceDir,
            customPath: cfgPath,
          }),
        (error: unknown) =>
          error instanceof AcpClientError &&
          error.code === 'timeout' &&
          /创建会话超时/.test(error.message),
      );
    } finally {
      await slow.closeAll();
    }
  } finally {
    await manager.closeAll();
  }
});

test('热会话有上限：最久未用的一路被 evict，另一路继续复用', async () => {
  const cfgPath = path.join(testDir, 'acp-lru.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000, maxWarmSessions: 1 });
  manager.upsertAgent(
    'lru',
    { name: 'LRU', command: process.execPath, args: [fixturePath], cwd: workspaceDir },
    cfgPath,
  );
  try {
    const a1 = await manager.runPrompt({
      agentId: 'lru',
      prompt: 'A first',
      cwd: workspaceDir,
      sessionScope: 'A',
      customPath: cfgPath,
    });
    const b1 = await manager.runPrompt({
      agentId: 'lru',
      prompt: 'B first',
      cwd: workspaceDir,
      sessionScope: 'B',
      customPath: cfgPath,
    });
    assert.ok(a1.text.includes('turn=1'));
    assert.ok(b1.text.includes('turn=1'));

    // B 是最近用过的，A 已被上限挤掉：再来 A 必须是新进程 + session/load（假 agent 的计数从 0 开始）。
    const b2 = await manager.runPrompt({
      agentId: 'lru',
      prompt: 'B second',
      cwd: workspaceDir,
      sessionId: b1.sessionId,
      sessionScope: 'B',
      customPath: cfgPath,
    });
    assert.ok(b2.text.includes('turn=2'), '最近用过的会话应继续复用');

    const a2 = await manager.runPrompt({
      agentId: 'lru',
      prompt: 'A second',
      cwd: workspaceDir,
      sessionId: a1.sessionId,
      sessionScope: 'A',
      customPath: cfgPath,
    });
    assert.ok(a2.text.includes('turn=1'), '被挤掉的会话应是新进程 + session/load');
  } finally {
    await manager.closeAll();
  }
});

test('killAcpProcessGroup 连 wrapper fork 出来的孙进程一起杀', async () => {
  const wrapper = path.join(testDir, 'wrapper.mjs');
  fs.writeFileSync(
    wrapper,
    [
      "import { spawn } from 'node:child_process';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      'process.stdout.write(`${child.pid}\\n`);',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [wrapper], {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: process.platform !== 'win32',
  });
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('wrapper 没报出孙进程 pid')), 5000);
    child.stdout.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      resolve(Number(String(chunk).trim()));
    });
  });
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

  killAcpProcessGroup(child, 'SIGTERM');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));

  let gone = false;
  for (let i = 0; i < 60 && !gone; i += 1) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      gone = true;
    }
  }
  assert.equal(gone, true, `孙进程 ${grandchildPid} 仍然活着：进程组没杀干净`);
});

test('session/load 不回 configOptions 时仍能下发模型（用一次性 session 学回配置项）', async () => {
  const cfgPath = path.join(testDir, 'acp-load-config.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'no-load-config',
    {
      name: 'No Load Config',
      command: process.execPath,
      args: [fixturePath, '--no-load-config'],
      cwd: workspaceDir,
    },
    cfgPath,
  );
  try {
    const first = await manager.runPrompt({
      agentId: 'no-load-config',
      prompt: 'first',
      cwd: workspaceDir,
      customPath: cfgPath,
    });
    assert.ok(first.text.includes('model=gemini-4-neon'));

    // 杀掉热会话，逼下一次走 session/load（假 agent 此时不回 configOptions）
    await manager.closeSessionsForAgent('no-load-config');

    const reloaded = await manager.runPrompt({
      agentId: 'no-load-config',
      prompt: 'reloaded',
      cwd: workspaceDir,
      sessionId: first.sessionId,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      customPath: cfgPath,
    });
    assert.ok(
      reloaded.text.includes('model=gemini-4-hydrogen'),
      `模型覆写在 session/load 后应生效: ${reloaded.text}`,
    );
    assert.ok(reloaded.text.includes('thinking=high'), `思考等级也应生效: ${reloaded.text}`);
  } finally {
    await manager.closeAll();
  }
});
