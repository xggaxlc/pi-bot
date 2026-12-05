import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { PluginServices } from '../src/runtime/services.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-run-wallclock-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { PATHS } = await import('../src/config.js');
const { ACP_DEFAULT_TIMEOUT_SEC, ACP_MAX_TIMEOUT_SEC } = await import(
  '../src/domain/acp-config.js'
);
const { AcpClientManager, globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { createAcpPlugin } = await import('../src/plugins/acp.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

const bot = { id: 'bot-wallclock', name: 'Bot Wallclock', workspace: workspaceDir };
const conversationId = conversationIdOf('9001');

/**
 * `acp_run` 走的是工具调用路径：模型给的 `timeout` 必须同时成为**无活动窗口**和**单轮硬墙钟上限**，
 * 否则一条工具调用最坏会挂满 `ACP_MAX_TURN_WALL_CLOCK_SEC`（4 小时）。
 *
 * 这里不启动外部 CLI：把 `globalAcpManager.runPrompt` 换成记录入参的桩，断言插件真的把
 * `maxWallClockSec` 传了下去（而不是只传旧的 `timeoutSec`）。
 */
type CapturedRun = { timeoutSec?: number; maxWallClockSec?: number };
const captured: CapturedRun[] = [];

function writeAgentConfig(agentId: string, timeoutSec: number): void {
  const writer = new AcpClientManager({ probeTimeoutMs: 5000 });
  writer.upsertAgent(
    agentId,
    {
      name: 'Wallclock Agent',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
      timeoutSec,
    },
    PATHS.acp,
  );
}

writeAgentConfig('wallclock-agent', 900);
writeAgentConfig('default-timeout-agent', ACP_DEFAULT_TIMEOUT_SEC);

(globalAcpManager as unknown as { runPrompt: unknown }).runPrompt = async (input: CapturedRun) => {
  captured.push({ timeoutSec: input.timeoutSec, maxWallClockSec: input.maxWallClockSec });
  return { text: 'stub-ok', sessionId: 'sess-stub', stopReason: 'end_turn', toolCalls: [] };
};

const services = {
  whoIs: async () => ({ bot }),
  store: { resolveCwd: () => workspaceDir },
} as unknown as PluginServices;

const acpRunTool = createAcpPlugin(services).tools?.find((tool) => tool.name === 'acp_run');

async function runAcpRun(args: Record<string, unknown>): Promise<{
  isError?: boolean;
  text: string;
  run: CapturedRun | undefined;
}> {
  assert.ok(acpRunTool, 'acp_run 工具必须存在');
  const before = captured.length;
  const out = await acpRunTool.execute(
    args,
    { conversationId, output: () => {} },
    BACKGROUND_CONTEXT,
  );
  const block = out.output[0];
  return {
    isError: out.isError,
    text: block && block.type === 'text' ? block.text : '',
    run: captured[before],
  };
}

after(async () => {
  delete (globalAcpManager as unknown as { runPrompt?: unknown }).runPrompt;
  await globalAcpManager.closeAll();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('acp_run 把显式 timeout 同时作为无活动窗口与硬墙钟上限下发', async () => {
  const { isError, text, run } = await runAcpRun({
    agent: 'wallclock-agent',
    prompt: 'hello',
    timeout: 42,
  });
  assert.equal(isError, undefined, text);
  assert.ok(run, 'runPrompt 必须被调用');
  assert.equal(run.timeoutSec, 42);
  assert.equal(run.maxWallClockSec, 42, 'maxWallClockSec 必须跟随 timeout，而不是回落到 4 小时兜底');
});

test('acp_run 未传 timeout 时硬墙钟上限沿用该智能体的配置值', async () => {
  const { isError, text, run } = await runAcpRun({ agent: 'wallclock-agent', prompt: 'hello' });
  assert.equal(isError, undefined, text);
  assert.ok(run, 'runPrompt 必须被调用');
  assert.equal(run.timeoutSec, undefined);
  assert.equal(run.maxWallClockSec, 900, '默认应取配置的 timeoutSec（900），不是 4 小时兜底');
});

test('acp_run 的硬墙钟上限被 clamp 到 ACP_MAX_TIMEOUT_SEC', async () => {
  const { isError, text, run } = await runAcpRun({
    agent: 'wallclock-agent',
    prompt: 'hello',
    timeout: ACP_MAX_TIMEOUT_SEC * 10,
  });
  assert.equal(isError, undefined, text);
  assert.ok(run, 'runPrompt 必须被调用');
  assert.equal(run.maxWallClockSec, ACP_MAX_TIMEOUT_SEC);
});

test('acp_run 默认配置（600 秒）同样成为硬墙钟上限', async () => {
  const { isError, text, run } = await runAcpRun({
    agent: 'default-timeout-agent',
    prompt: 'hello',
  });
  assert.equal(isError, undefined, text);
  assert.ok(run, 'runPrompt 必须被调用');
  assert.equal(run.maxWallClockSec, ACP_DEFAULT_TIMEOUT_SEC);
});
