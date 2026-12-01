/**
 * ACP 核心安全边界（P0）门禁。
 *
 * 这里只测**真的会伤到人**的那些点：平台环境变量不随 spawn 泄漏给外部 CLI、进程组清理、非法 cwd 报错。
 * 全部走假 ACP agent（`test/fixtures/fake-acp-agent.mjs`）的真实协议往返，不打桩 manager 的内部方法。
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

const { AcpClientError, AcpClientManager, buildAcpChildEnv, isPlatformOnlyEnvKey, killAcpProcessGroup } =
  await import('../src/runtime/acp-manager.js');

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

test('非法 cwd 是可读错误，不回落到 process.cwd()', async () => {
  const cfgPath = path.join(testDir, 'acp-cwd.json');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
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
      (error: unknown) => error instanceof AcpClientError && /工作目录不存在/.test(error.message),
    );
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
