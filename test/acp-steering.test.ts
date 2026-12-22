import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-steering-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
const customAcpPath = path.join(dataDir, 'acp.json');

const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

function fakeConversation() {
  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return {
    entries,
    conversation: {
      submit: async (op: { entry?: { kind: string; data: Record<string, unknown> } }) => {
        if (op.entry) entries.push(op.entry);
        return {};
      },
    } as never,
  };
}

test('E2E probeAcpAgent detects supportsSteering and persists it in acp-probe-cache.json', async () => {
  const manager = new AcpClientManager();
  try {
    manager.upsertAgent(
      'steer-on',
      {
        name: 'Steer On',
        command: process.execPath,
        args: [fixturePath, '--steering'],
        cwd: workspaceDir,
        permissionMode: 'auto_allow',
      },
      customAcpPath,
    );
    manager.upsertAgent(
      'steer-off',
      {
        name: 'Steer Off',
        command: process.execPath,
        args: [fixturePath],
        cwd: workspaceDir,
        permissionMode: 'auto_allow',
      },
      customAcpPath,
    );

    const onStatus = await manager.probeAgent('steer-on', customAcpPath);
    const offStatus = await manager.probeAgent('steer-off', customAcpPath);
    assert.equal(onStatus.supportsSteering, true);
    assert.equal(Boolean(offStatus.supportsSteering), false);

    // Reload from a fresh manager to verify acp-probe-cache.json persistence.
    const freshManager = new AcpClientManager();
    try {
      const statuses = freshManager.listStatuses(customAcpPath);
      const cachedOn = statuses.find((s) => s.id === 'steer-on');
      const cachedOff = statuses.find((s) => s.id === 'steer-off');
      assert.equal(cachedOn?.supportsSteering, true);
      assert.equal(Boolean(cachedOff?.supportsSteering), false);
      assert.equal(freshManager.supportsSteering('steer-on'), true);
      assert.equal(freshManager.supportsSteering('steer-off'), false);
    } finally {
      await freshManager.closeAll();
    }
  } finally {
    await manager.closeAll();
  }
});

test('E2E mid-turn _session/steering injects into active DELAY turn without cancelling it', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-live',
    {
      name: 'Steer Live',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-steer', name: 'SteerBot', acpAgentId: 'steer-live' };
  const threadDoc: Record<string, unknown> = {};
  const store = {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspaceDir,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
  const harness = (() => ({
    snapshot: async () => ({ ...threadDoc }),
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => threadDoc });
    },
  })) as never;
  const runner = new AcpDirectChatRunner({
    harness,
    store,
    manager,
    customAcpPath,
    onLiveUpdate: () => {},
  });
  const { conversation, entries } = fakeConversation();
  try {
    const turnPromise = runner.runWorkerTurn({
      conversation,
      conversationId: 'c-e2e-steer',
      bot: bot as never,
      modelPrompt: 'DELAY_MS:500 first-msg',
      displayText: 'first-msg',
      sessionKind: 'subagent',
      timeoutMs: 10_000,
    });

    // Wait until sessionId is discovered and prompt turn is in-flight.
    const deadline = Date.now() + 8_000;
    while (!threadDoc.acpSessionId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(typeof threadDoc.acpSessionId === 'string' && threadDoc.acpSessionId.length > 0);
    await new Promise((r) => setTimeout(r, 80));

    const steered = await runner.deliverSystemInput({
      conversation,
      conversationId: 'c-e2e-steer',
      bot: bot as never,
      modelPrompt: 'mid-turn-nudge',
      displayText: 'mid-turn-nudge',
      mode: 'steer',
      origin: 'bot',
      sessionKind: 'subagent',
      deferredEntry: { kind: 'app.chat', data: { text: 'mid-turn-nudge' } },
    });
    assert.equal(steered.delivery, 'steered');

    const outcome = await turnPromise;
    assert.equal(outcome.status, 'completed');
    assert.match(outcome.text, /turn=1\b/, 'steer 应注入同一回合，不应变成第二轮');
    assert.match(outcome.text, /steered=\[mid-turn-nudge\]/);
    assert.ok(entries.some((e) => e.kind === 'app.chat' && e.data.text === 'mid-turn-nudge'));
  } finally {
    runner.dispose();
    await manager.closeAll();
  }
});

test('E2E claude-agent-acp PromptResponse.usage sets tokenUsageSource to prompt_response_turn', async () => {
  const manager = new AcpClientManager();
  try {
    manager.upsertAgent(
      'cc-remote-sim',
      {
        name: 'CC Remote Sim',
        command: process.execPath,
        args: [fixturePath],
        env: { FAKE_ACP_AGENT_NAME: '@agentclientprotocol/claude-agent-acp' },
        cwd: workspaceDir,
        permissionMode: 'auto_allow',
      },
      customAcpPath,
    );
    const res = await manager.runPrompt({
      agentId: 'cc-remote-sim',
      prompt: 'TOKEN_USAGE:{"inputTokens":400,"outputTokens":120,"cachedReadTokens":800,"totalTokens":1320}',
      cwd: workspaceDir,
      customAcpPath,
    });
    assert.equal(res.tokenUsageSource, 'prompt_response_turn');
    assert.equal(res.tokenUsage?.inputTokens, 400);
    assert.equal(res.tokenUsage?.outputTokens, 120);
    assert.equal(res.tokenUsage?.cachedReadTokens, 800);
  } finally {
    await manager.closeAll();
  }
});
