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

function makeHarness(threadDoc: Record<string, unknown>) {
  return (() => ({
    snapshot: async () => ({ ...threadDoc }),
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => threadDoc });
    },
  })) as never;
}

function makeStore(bot: Record<string, unknown>) {
  return {
    getBot: (id: string) => (id === bot.id ? bot : undefined),
    resolveCwd: () => workspaceDir,
    listBots: () => [bot],
    readSoul: () => '',
    readMemory: () => '',
  } as never;
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pred(), `timed out waiting for: ${label}`);
}

test('E2E probeAcpAgent detects supportsSteering, persists cache, and preserves flag across transient failure', async () => {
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

      // Simulate transient spawn/probe failure without modifying agent config via upsertAgent
      // (upsertAgent intentionally clears cache when command changes).
      const transientCfg = JSON.parse(fs.readFileSync(customAcpPath, 'utf8'));
      transientCfg.acpAgents['steer-on'].command = '/nonexistent/acp-binary-that-fails';
      fs.writeFileSync(customAcpPath, JSON.stringify(transientCfg, null, 2), 'utf8');
      const failedStatus = await freshManager.probeAgent('steer-on', customAcpPath);
      assert.equal(failedStatus.connected, false);
      assert.equal(failedStatus.supportsSteering, true);
      assert.equal(freshManager.supportsSteering('steer-on'), true);
    } finally {
      await freshManager.closeAll();
    }
  } finally {
    await manager.closeAll();
  }
});

test('E2E mid-turn _session/steering waits for READY signal and injects into active turn without cancelling', async () => {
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
  let readySeen = false;
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    customAcpPath,
    onLiveUpdate: (_cid, _botId, live) => {
      if (live.partial?.includes('READY;')) readySeen = true;
    },
  });
  const { conversation, entries } = fakeConversation();
  try {
    const turnPromise = runner.runWorkerTurn({
      conversation,
      conversationId: 'c-e2e-steer',
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY DELAY_MS:500 first-msg',
      displayText: 'first-msg',
      sessionKind: 'subagent',
      timeoutMs: 10_000,
    });

    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'SIGNAL_READY live update');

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

test('E2E _session/steering non-injected outcomes (promptRequired/failed/startedNewTurn) fall back to queue without dropping', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-outcomes',
    {
      name: 'Steer Outcomes',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-outcomes', name: 'OutcomeBot', acpAgentId: 'steer-outcomes' };
  const threadDoc: Record<string, unknown> = {};
  let readySeen = false;
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    customAcpPath,
    onLiveUpdate: (_cid, _botId, live) => {
      if (live.partial?.includes('READY;')) readySeen = true;
    },
  });
  const { conversation, entries } = fakeConversation();
  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: 'c-steer-outcomes',
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY DELAY_MS:400 t1',
      displayText: 't1',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'turn1 ready');

    for (const outcome of ['promptRequired', 'failed', 'startedNewTurn'] as const) {
      const res = await runner.deliverSystemInput({
        conversation,
        conversationId: 'c-steer-outcomes',
        bot: bot as never,
        modelPrompt: `STEER_OUTCOME:${outcome}`,
        displayText: `msg-${outcome}`,
        mode: 'steer',
        origin: 'user',
        sessionKind: 'dm',
        deferredEntry: { kind: 'app.chat', data: { text: `msg-${outcome}` } },
      });
      assert.equal(res.delivery, 'queued', `outcome=${outcome} must fall back to queued`);
    }

    const r1 = await turn1;
    assert.equal(r1.status, 'completed');
    assert.doesNotMatch(r1.text, /steered=\[/, 'non-injected outcomes must not be marked steered');
    await waitUntil(() => !runner.hasActiveRun('c-steer-outcomes'), 'fallback queue drained');

    const replies = entries
      .filter((e) => e.kind === 'app.acp-reply')
      .map((e) => String(e.data.text ?? ''));
    for (const outcome of ['promptRequired', 'failed', 'startedNewTurn']) {
      assert.ok(
        replies.some((t) => t.includes(`STEER_OUTCOME:${outcome}`)),
        `fallback turn for ${outcome} should have executed`,
      );
    }

    // Idle session directly calling steerSession must also return false on promptRequired.
    const idleRes = await manager.steerSession({
      agentId: 'steer-outcomes',
      sessionId: String(threadDoc.acpSessionId),
      sessionScope: 'c-steer-outcomes',
      prompt: 'idle-steer',
    });
    assert.equal(idleRes, false);
  } finally {
    runner.dispose();
    await manager.closeAll();
  }
});

test('E2E steerQueueItem re-enqueues item when _session/steering returns promptRequired as turn finishes', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-race',
    {
      name: 'Steer Race',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-race', name: 'RaceBot', acpAgentId: 'steer-race' };
  const threadDoc: Record<string, unknown> = {};
  let readySeen = false;
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    customAcpPath,
    onLiveUpdate: (_cid, _botId, live) => {
      if (live.partial?.includes('READY;')) readySeen = true;
    },
  });
  const { conversation, entries } = fakeConversation();
  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: 'c-steer-race',
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY DELAY_MS:250 first-race',
      displayText: 'first-race',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'race turn1 ready');

    // Enqueue a follow-up item carrying a directive that finishes after turn1 ends and returns promptRequired.
    const queued = await runner.deliverSystemInput({
      conversation,
      conversationId: 'c-steer-race',
      bot: bot as never,
      modelPrompt: 'STEER_DELAY_MS:350 STEER_OUTCOME:promptRequired race-payload',
      displayText: 'race-payload',
      mode: 'followUp',
      origin: 'user',
      sessionKind: 'dm',
      deferredEntry: { kind: 'app.chat', data: { text: 'race-payload' } },
    });
    const steerOk = await runner.steerQueueItem('c-steer-race', queued.submissionId);
    assert.equal(steerOk, false);
    await turn1;
    await waitUntil(() => !runner.hasActiveRun('c-steer-race'), 'race queue drained');

    const replies = entries
      .filter((e) => e.kind === 'app.acp-reply')
      .map((e) => String(e.data.text ?? ''));
    assert.ok(
      replies.some((t) => t.includes('race-payload')),
      'spliced queue item must not be dropped when promptRequired races with turn end',
    );
  } finally {
    runner.dispose();
    await manager.closeAll();
  }
});

test('P1: aborting active turn while steer request is in-flight cancels steer and writes no steered entry', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-abort',
    {
      name: 'Steer Abort',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-abort', name: 'AbortBot', acpAgentId: 'steer-abort' };
  const threadDoc: Record<string, unknown> = {};
  let readySeen = false;
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    customAcpPath,
    onLiveUpdate: (_cid, _botId, live) => {
      if (live.partial?.includes('READY;')) readySeen = true;
    },
  });
  const { conversation } = fakeConversation();
  try {
    const turnPromise = runner.runWorkerTurn({
      conversation,
      conversationId: 'c-steer-abort',
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY SLEEP_FOR_CANCEL',
      displayText: 'sleep',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'abort turn ready');

    const steerPromise = runner.deliverSystemInput({
      conversation,
      conversationId: 'c-steer-abort',
      bot: bot as never,
      modelPrompt: 'STEER_DELAY_MS:350 abort-race-steer',
      displayText: 'abort-race-steer',
      mode: 'steer',
      origin: 'user',
      sessionKind: 'dm',
      deferredEntry: { kind: 'app.chat', data: { text: 'abort-race-steer' } },
    });
    await new Promise((r) => setTimeout(r, 30));
    const abortedAt = Date.now();
    await runner.abort('c-steer-abort');
    const steerRes = await steerPromise;
    assert.equal(steerRes.delivery, 'queued', 'aborted in-flight steer must not report steered');
    const turnOutcome = await turnPromise;
    assert.equal(turnOutcome.status, 'cancelled');
    assert.doesNotMatch(turnOutcome.text, /steered=\[/, 'aborted turn must not record steered text');
    assert.ok(Date.now() - abortedAt < 2500, 'abort should cancel steer promptly');
    // Let the queued fallback turn drain cleanly before closing the manager.
    await waitUntil(() => !runner.hasActiveRun('c-steer-abort'), 'abort fallback drained');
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
