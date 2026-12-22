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

const { AcpClientError, AcpClientManager } = await import('../src/runtime/acp-manager.js');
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

test('E2E steerQueueItem in-flight during abort(clearQueue:true) settles cancelled without re-queueing or executing', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-clear-abort',
    {
      name: 'Steer Clear Abort',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-clear-abort', name: 'ClearAbortBot', acpAgentId: 'steer-clear-abort' };
  const threadDoc: Record<string, unknown> = {};
  const holdFile = path.join(testDir, 'hold-abort-clear');
  const cid = 'c-steer-clear-abort';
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
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY SLEEP_FOR_CANCEL',
      displayText: 'sleep-clear-abort',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'clear-abort turn1 ready');

    const queuedTurn = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: `STEER_HOLD_FILE:${holdFile} clear-abort-payload`,
      displayText: 'clear-abort-payload',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'queued item visible');
    const queuedId = runner.getLiveState(cid)!.queue![0]!.id;

    const steerPromise = runner.steerQueueItem(cid, queuedId);
    await waitUntil(() => fs.existsSync(`${holdFile}.arrived`), 'steering request held in agent');

    await runner.abort(cid, { clearQueue: true });
    assert.equal(await steerPromise, false);
    const turn1Outcome = await turn1;
    assert.equal(turn1Outcome.status, 'cancelled');
    assert.doesNotMatch(turn1Outcome.text, /steered=\[/, 'aborted turn must not record steered text');
    const queuedOutcome = await queuedTurn;
    assert.equal(queuedOutcome.status, 'cancelled');
    await waitUntil(() => !runner.hasActiveRun(cid), 'clear-abort run exited');

    fs.writeFileSync(`${holdFile}.release`, '1');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runner.hasActiveRun(cid), false);
    const replies = entries
      .filter((e) => e.kind === 'app.acp-reply')
      .map((e) => String(e.data.text ?? ''));
    assert.ok(!replies.some((t) => t.includes('clear-abort-payload')), 'cancelled steer item must not execute');
    assert.ok(
      !entries.some((e) => e.kind === 'app.chat' && String(e.data.text ?? '').includes('clear-abort-payload')),
      'cancelled steer item must not write app.chat',
    );
  } finally {
    fs.writeFileSync(`${holdFile}.release`, '1');
    runner.dispose();
    await manager.closeAll();
  }
});

test('E2E steerQueueItem in-flight during resetSession settles cancelled without executing after reset', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-clear-reset',
    {
      name: 'Steer Clear Reset',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-clear-reset', name: 'ClearResetBot', acpAgentId: 'steer-clear-reset' };
  const threadDoc: Record<string, unknown> = {};
  const holdFile = path.join(testDir, 'hold-reset');
  const cid = 'c-steer-clear-reset';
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
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY SLEEP_FOR_CANCEL',
      displayText: 'sleep-reset',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'reset turn1 ready');

    const queuedTurn = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: `STEER_HOLD_FILE:${holdFile} reset-payload`,
      displayText: 'reset-payload',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'reset queued item visible');
    const queuedId = runner.getLiveState(cid)!.queue![0]!.id;

    const steerPromise = runner.steerQueueItem(cid, queuedId);
    await waitUntil(() => fs.existsSync(`${holdFile}.arrived`), 'reset steering request held in agent');

    await runner.resetSession(cid, bot as never);
    assert.equal(await steerPromise, false);
    const turn1Outcome = await turn1;
    assert.equal(turn1Outcome.status, 'cancelled');
    assert.doesNotMatch(turn1Outcome.text, /steered=\[/, 'reset turn must not record steered text');
    const queuedOutcome = await queuedTurn;
    assert.equal(queuedOutcome.status, 'cancelled');
    assert.equal(runner.hasActiveRun(cid), false);
    assert.equal(threadDoc.acpSessionId, undefined);

    fs.writeFileSync(`${holdFile}.release`, '1');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runner.hasActiveRun(cid), false);
    const replies = entries
      .filter((e) => e.kind === 'app.acp-reply')
      .map((e) => String(e.data.text ?? ''));
    assert.ok(!replies.some((t) => t.includes('reset-payload')), 'cancelled steer item must not execute after reset');
    assert.ok(
      !entries.some((e) => e.kind === 'app.chat' && String(e.data.text ?? '').includes('reset-payload')),
      'cancelled steer item must not write app.chat after reset',
    );
  } finally {
    fs.writeFileSync(`${holdFile}.release`, '1');
    runner.dispose();
    await manager.closeAll();
  }
});

test('E2E regression: steerQueueItem failure without clearQueue restores item to queue and executes it', async () => {
  const manager = new AcpClientManager();
  manager.upsertAgent(
    'steer-restore-ok',
    {
      name: 'Steer Restore OK',
      command: process.execPath,
      args: [fixturePath, '--steering'],
      cwd: workspaceDir,
      permissionMode: 'auto_allow',
    },
    customAcpPath,
  );
  const bot = { id: 'bot-restore-ok', name: 'RestoreBot', acpAgentId: 'steer-restore-ok' };
  const threadDoc: Record<string, unknown> = {};
  const holdFile = path.join(testDir, 'hold-restore');
  const cid = 'c-steer-restore';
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
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'SIGNAL_READY DELAY_MS:800 first-keep',
      displayText: 'first-keep',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => readySeen && typeof threadDoc.acpSessionId === 'string', 'restore turn1 ready');

    const queuedTurn = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: `STEER_HOLD_FILE:${holdFile} STEER_OUTCOME:promptRequired restore-payload`,
      displayText: 'restore-payload',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'restore queued item visible');
    const queuedId = runner.getLiveState(cid)!.queue![0]!.id;

    const steerPromise = runner.steerQueueItem(cid, queuedId);
    await waitUntil(() => fs.existsSync(`${holdFile}.arrived`), 'restore steering request held in agent');
    assert.equal(runner.hasQueueItem(cid, queuedId), false, 'item spliced while steering is in-flight');

    fs.writeFileSync(`${holdFile}.release`, '1');
    assert.equal(await steerPromise, false);
    assert.equal(runner.hasQueueItem(cid, queuedId), true, 'item restored to active queue on steer failure');

    const turn1Outcome = await turn1;
    assert.equal(turn1Outcome.status, 'completed');
    assert.doesNotMatch(turn1Outcome.text, /steered=\[/);
    const queuedOutcome = await queuedTurn;
    assert.equal(queuedOutcome.status, 'completed');
    assert.match(queuedOutcome.text, /restore-payload/);
    await waitUntil(() => !runner.hasActiveRun(cid), 'restore queue drained');
  } finally {
    fs.writeFileSync(`${holdFile}.release`, '1');
    runner.dispose();
    await manager.closeAll();
  }
});

test('narrow window: steerQueueItem checks clearQueueRequested before re-splicing while run is still active', async () => {
  const cases = ['abort-clear', 'reset', 'stopRun-signal', 'abortAll'] as const;
  for (const mode of cases) {
    const prompts: string[] = [];
    const threadDoc: Record<string, unknown> = {};
    let turnStarted!: () => void;
    const turnStartedP = new Promise<void>((r) => { turnStarted = r; });
    let steerStarted!: () => void;
    const steerStartedP = new Promise<void>((r) => { steerStarted = r; });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let sawTurn1Abort = false;

    const manager = {
      runPrompt: async (options: {
        prompt: string;
        signal?: AbortSignal;
        onSessionId?: (id: string) => void;
      }) => {
        prompts.push(options.prompt);
        options.onSessionId?.(`sid-${mode}`);
        if (options.prompt === 'first') {
          turnStarted();
          return await new Promise((resolve, reject) => {
            options.signal?.addEventListener('abort', () => {
              sawTurn1Abort = true;
              void turn1Gate.then(() => reject(new AcpClientError('cancelled', 'cancelled')));
            }, { once: true });
            void turn1Gate.then(() => {
              if (!sawTurn1Abort) {
                resolve({ text: 'done:first', sessionId: `sid-${mode}`, stopReason: 'end_turn' });
              }
            });
          });
        }
        return { text: `done:${options.prompt}`, sessionId: `sid-${mode}`, stopReason: 'end_turn' };
      },
      steerSession: async (input: { signal?: AbortSignal }) => {
        steerStarted();
        return await new Promise<boolean>((resolve) => {
          if (input.signal?.aborted) {
            resolve(false);
            return;
          }
          input.signal?.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
      evictSession: async () => {},
    } as never;

    const bot = { id: `bot-${mode}`, name: mode, acpAgentId: `agent-${mode}` };
    const cid = `c-narrow-${mode}`;
    const runner = new AcpDirectChatRunner({
      harness: makeHarness(threadDoc),
      store: makeStore(bot),
      manager,
      onLiveUpdate: () => {},
    });
    const { conversation } = fakeConversation();
    const turn1Controller = new AbortController();
    try {
      const turn1 = runner.runWorkerTurn({
        conversation,
        conversationId: cid,
        bot: bot as never,
        modelPrompt: 'first',
        displayText: 'first',
        sessionKind: 'dm',
        timeoutMs: 10_000,
        ...(mode === 'stopRun-signal' ? { signal: turn1Controller.signal } : {}),
      });
      await turnStartedP;

      const msg2 = runner.runWorkerTurn({
        conversation,
        conversationId: cid,
        bot: bot as never,
        modelPrompt: 'second',
        displayText: 'second',
        sessionKind: 'dm',
        timeoutMs: 10_000,
      });
      await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), `${mode} queue visible`);
      const msg2Id = runner.getLiveState(cid)!.queue![0]!.id;

      const steerPromise = runner.steerQueueItem(cid, msg2Id);
      await steerStartedP;

      let triggerPromise: Promise<void> = Promise.resolve();
      if (mode === 'abort-clear') {
        triggerPromise = runner.abort(cid, { clearQueue: true });
      } else if (mode === 'reset') {
        triggerPromise = runner.resetSession(cid, bot as never);
      } else if (mode === 'stopRun-signal') {
        turn1Controller.abort();
      } else {
        triggerPromise = runner.abortAll();
      }

      assert.equal(await steerPromise, false, `${mode}: steer must return false`);
      assert.equal(sawTurn1Abort, true, `${mode}: turn1 must be aborted`);
      assert.equal(runner.hasActiveRun(cid), true, `${mode}: run must still be active during narrow window`);
      assert.equal(runner.hasQueueItem(cid, msg2Id), false, `${mode}: item must not be spliced back into run.queue`);
      const msg2Outcome = await msg2;
      assert.equal(msg2Outcome.status, 'cancelled', `${mode}: item must settle cancelled while run is still active`);

      releaseTurn1();
      await triggerPromise;
      const turn1Outcome = await turn1;
      assert.equal(turn1Outcome.status, 'cancelled', `${mode}: turn1 must be cancelled`);
      assert.deepEqual(prompts, ['first'], `${mode}: second must never execute`);
      assert.equal(runner.hasActiveRun(cid), false, `${mode}: run must exit cleanly`);
    } finally {
      releaseTurn1();
      runner.dispose();
    }
  }
});

test('narrow window: late steer return after resetSession completes neither resurrects run nor emits stale running:true', async () => {
  const prompts: string[] = [];
  const liveRunning: boolean[] = [];
  const threadDoc: Record<string, unknown> = {};
  let turnStarted!: () => void;
  const turnStartedP = new Promise<void>((r) => { turnStarted = r; });
  let steerStarted!: () => void;
  const steerStartedP = new Promise<void>((r) => { steerStarted = r; });
  let releaseSteer!: () => void;
  const steerGate = new Promise<boolean>((r) => { releaseSteer = () => r(false); });

  const manager = {
    runPrompt: async (options: {
      prompt: string;
      signal?: AbortSignal;
      onSessionId?: (id: string) => void;
    }) => {
      prompts.push(options.prompt);
      options.onSessionId?.('sid-late-steer');
      if (options.prompt === 'first') {
        turnStarted();
        return await new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            reject(new AcpClientError('cancelled', 'cancelled'));
          }, { once: true });
        });
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-late-steer', stopReason: 'end_turn' };
    },
    steerSession: async () => {
      steerStarted();
      return await steerGate;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-late-steer', name: 'LateSteer', acpAgentId: 'agent-late-steer' };
  const cid = 'c-narrow-late-steer';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: (_cid, _botId, live) => {
      liveRunning.push(live.running);
    },
  });
  const { conversation } = fakeConversation();
  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'first',
      displayText: 'first',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await turnStartedP;

    const msg2 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'second',
      displayText: 'second',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'late-steer queue visible');
    const msg2Id = runner.getLiveState(cid)!.queue![0]!.id;

    const steerPromise = runner.steerQueueItem(cid, msg2Id);
    await steerStartedP;

    await runner.resetSession(cid, bot as never);
    assert.equal((await turn1).status, 'cancelled');
    assert.equal(runner.hasActiveRun(cid), false);
    const idleIdx = liveRunning.lastIndexOf(false);
    assert.ok(idleIdx >= 0, 'must have emitted running:false when run exited');

    releaseSteer();
    assert.equal(await steerPromise, false);
    assert.equal((await msg2).status, 'cancelled');
    assert.equal(runner.hasActiveRun(cid), false, 'late steer return must not enqueue a new run');
    assert.ok(
      !liveRunning.slice(idleIdx + 1).includes(true),
      'late steer return must not emit stale running:true after run exited',
    );
    assert.deepEqual(prompts, ['first']);
  } finally {
    releaseSteer();
    runner.dispose();
  }
});

test('P2-2: steerSession 成功后若 writeDeferredEntry 期间 run 结束，不再 emitNow running:true', async () => {
  const liveRunning: boolean[] = [];
  const threadDoc: Record<string, unknown> = {};
  let turnStarted!: () => void;
  const turnStartedP = new Promise<void>((r) => { turnStarted = r; });
  let finishTurn!: () => void;
  const turnGate = new Promise<void>((r) => { finishTurn = r; });
  let submitEntered!: () => void;
  const submitEnteredP = new Promise<void>((r) => { submitEntered = r; });
  let releaseSubmit!: () => void;
  const submitGate = new Promise<void>((r) => { releaseSubmit = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      options.onSessionId?.('sid-steer-write-race');
      turnStarted();
      await turnGate;
      return { text: 'done:first', sessionId: 'sid-steer-write-race', stopReason: 'end_turn' };
    },
    steerSession: async () => true,
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-steer-race', name: 'SteerRace', acpAgentId: 'agent-steer-race' };
  const cid = 'c-steer-write-race';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: (_cid, _botId, live) => {
      liveRunning.push(live.running);
    },
  });

  const conversation = {
    submit: async (op: { entry?: { kind?: string; data?: { text?: string } } }) => {
      if (op.entry?.data?.text === 'second') {
        submitEntered();
        await submitGate;
      }
      return {};
    },
  } as never;

  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'first',
      displayText: 'first',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await turnStartedP;

    const msg2 = runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'second',
      displayText: 'second',
      displayEntry: { author: 'user', text: 'second' },
      attachments: [],
      mode: 'followUp',
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'race queue visible');
    const msg2Id = runner.getLiveState(cid)!.queue![0]!.id;

    const steerPromise = runner.steerQueueItem(cid, msg2Id);
    await submitEnteredP;

    // Run ends while writeDeferredEntry is still awaiting
    finishTurn();
    const turn1Outcome = await turn1;
    assert.equal(turn1Outcome.status, 'completed');
    assert.equal(runner.hasActiveRun(cid), false);
    const idleIdx = liveRunning.lastIndexOf(false);
    assert.ok(idleIdx >= 0, 'run exit must emit running:false');

    releaseSubmit();
    assert.equal(await steerPromise, true);
    await msg2;
    assert.ok(
      !liveRunning.slice(idleIdx + 1).includes(true),
      'run 结束后 writeDeferredEntry 完成不得再 emit running:true',
    );
  } finally {
    finishTurn();
    releaseSubmit();
    runner.dispose();
  }
});

test('P2-3: clearQueueRequested 在 drainLoop 下一轮开头清零，后续 steer 恢复正常', async () => {
  const threadDoc: Record<string, unknown> = {};
  const steeredPrompts: string[] = [];
  let turn1Started!: () => void;
  const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
  let turn2Started!: () => void;
  const turn2StartedP = new Promise<void>((r) => { turn2Started = r; });
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let releaseTurn2!: () => void;
  const turn2Gate = new Promise<void>((r) => { releaseTurn2 = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      options.onSessionId?.('sid-clear-reset');
      if (options.prompt === 'first') {
        turn1Started();
        await turn1Gate;
        return { text: 'done:first', sessionId: 'sid-clear-reset', stopReason: 'end_turn' };
      }
      if (options.prompt === 'second') {
        turn2Started();
        await turn2Gate;
        return { text: 'done:second', sessionId: 'sid-clear-reset', stopReason: 'end_turn' };
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-clear-reset', stopReason: 'end_turn' };
    },
    steerSession: async (input: { prompt: string }) => {
      steeredPrompts.push(input.prompt);
      return true;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-clear-reset', name: 'ClearReset', acpAgentId: 'agent-clear-reset' };
  const cid = 'c-clear-queue-reset';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: () => {},
  });
  const { conversation } = fakeConversation();

  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'first',
      displayText: 'first',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await turn1StartedP;

    // Trigger clearQueueRequested on the active run, then enqueue a second item before turn1 exits.
    const abortP = runner.abort(cid, { clearQueue: true });
    const turn2 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'second',
      displayText: 'second',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    releaseTurn1();
    await abortP;
    await turn1;
    await turn2StartedP;

    // Now on turn2 of the same run, enqueue a third item and verify steerQueueItem works again.
    const msg3 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'third',
      displayText: 'third',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'turn2 queue visible');
    const msg3Id = runner.getLiveState(cid)!.queue![0]!.id;

    const steered = await runner.steerQueueItem(cid, msg3Id);
    assert.equal(steered, true, 'clearQueue 后同一 run 的下一轮 steer 必须恢复正常');
    assert.deepEqual(steeredPrompts, ['third']);

    releaseTurn2();
    await msg3;
    const turn2Outcome = await turn2;
    assert.equal(turn2Outcome.status, 'completed');
  } finally {
    releaseTurn1();
    releaseTurn2();
    runner.dispose();
  }
});

test('P2-3 race: abort(clearQueue:true) 后下一轮清零 clearQueueRequested，迟到返回 false 的旧 steer 仍须 cancelled 不复活', async () => {
  const threadDoc: Record<string, unknown> = {};
  const runPromptCalls: string[] = [];
  let turn1Started!: () => void;
  const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
  let turn2Started!: () => void;
  const turn2StartedP = new Promise<void>((r) => { turn2Started = r; });
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let releaseTurn2!: () => void;
  const turn2Gate = new Promise<void>((r) => { releaseTurn2 = r; });
  let steerStarted!: () => void;
  const steerStartedP = new Promise<void>((r) => { steerStarted = r; });
  let releaseStaleSteer!: () => void;
  const staleSteerGate = new Promise<void>((r) => { releaseStaleSteer = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      runPromptCalls.push(options.prompt);
      options.onSessionId?.('sid-clear-epoch');
      if (options.prompt === 'first') {
        turn1Started();
        await turn1Gate;
        return { text: 'done:first', sessionId: 'sid-clear-epoch', stopReason: 'end_turn' };
      }
      if (options.prompt === 'second') {
        turn2Started();
        await turn2Gate;
        return { text: 'done:second', sessionId: 'sid-clear-epoch', stopReason: 'end_turn' };
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-clear-epoch', stopReason: 'end_turn' };
    },
    // Intentionally ignore signal so the old steer settles late after turn2 has already started.
    steerSession: async () => {
      steerStarted();
      await staleSteerGate;
      return false;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-clear-epoch', name: 'ClearEpoch', acpAgentId: 'agent-clear-epoch' };
  const cid = 'c-clear-epoch-race';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: () => {},
  });
  const { conversation } = fakeConversation();

  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'first',
      displayText: 'first',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await turn1StartedP;

    const target = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'stale-steer',
      displayText: 'stale-steer',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await waitUntil(() => Boolean(runner.getLiveState(cid)?.queue?.[0]?.id), 'stale target queued');
    const targetId = runner.getLiveState(cid)!.queue![0]!.id;

    // Start in-flight steer (removes target from queue before awaiting steerSession).
    const steerPromise = runner.steerQueueItem(cid, targetId);
    await steerStartedP;

    // Abort with clearQueue:true, then enqueue turn2 before turn1 finishes so drainLoop resets clearQueueRequested.
    const abortP = runner.abort(cid, { clearQueue: true });
    const turn2 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'second',
      displayText: 'second',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    releaseTurn1();
    await abortP;
    await turn1;
    await turn2StartedP;

    // Now turn2 is active (clearQueueRequested has been reset to false); release the stale steer returning false.
    releaseStaleSteer();
    assert.equal(await steerPromise, false, '迟到的旧 steer 必须返回 false');

    const targetOutcome = await target;
    assert.equal(targetOutcome.status, 'cancelled', 'clearQueue 期间的 in-flight steer 必须结算 cancelled');
    const liveQueue = runner.getLiveState(cid)?.queue ?? [];
    assert.equal(
      liveQueue.some((entry) => entry.id === targetId || entry.text.includes('stale-steer')),
      false,
      '被 clearQueue 取消的旧 steer 不得重插回队列',
    );

    releaseTurn2();
    const turn2Outcome = await turn2;
    assert.equal(turn2Outcome.status, 'completed');
    assert.deepEqual(runPromptCalls, ['first', 'second'], '被取消的旧 steer 不得执行');
  } finally {
    releaseTurn1();
    releaseTurn2();
    releaseStaleSteer();
    runner.dispose();
  }
});

test('#980: sendMessage(steer) 返回 false 期间发生 resetSession 时不得补发到新话题', async () => {
  const threadDoc: Record<string, unknown> = {};
  const runPromptCalls: string[] = [];
  let turn1Started!: () => void;
  const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let steerStarted!: () => void;
  const steerStartedP = new Promise<void>((r) => { steerStarted = r; });
  let releaseStaleSteer!: () => void;
  const staleSteerGate = new Promise<void>((r) => { releaseStaleSteer = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      runPromptCalls.push(options.prompt);
      options.onSessionId?.('sid-980-reset');
      if (options.prompt === 'first') {
        turn1Started();
        await turn1Gate;
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-980-reset', stopReason: 'end_turn' };
    },
    steerSession: async () => {
      steerStarted();
      await staleSteerGate;
      return false;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-980-reset', name: 'SteerReset980', acpAgentId: 'agent-980-reset' };
  const cid = 'c-980-reset';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: () => {},
  });
  const { conversation, entries } = fakeConversation();

  try {
    const turn1 = runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      displayEntry: { text: 'first' },
      modelPrompt: 'first',
      displayText: 'first',
      mode: 'followUp',
    });
    await turn1;
    await turn1StartedP;

    const steerSend = runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      displayEntry: { text: 'stale-direct-steer' },
      modelPrompt: 'stale-direct-steer',
      displayText: 'stale-direct-steer',
      mode: 'steer',
    });
    await steerStartedP;

    const resetP = runner.resetSession(cid, bot as never);
    releaseTurn1();
    await resetP;
    entries.push({ kind: 'pi.reset', data: {} });

    releaseStaleSteer();
    const sendRes = await steerSend;
    assert.equal(sendRes.conversationId, cid);
    assert.equal(sendRes.interruptedTasks, 0);
    assert.ok(sendRes.submissionId.startsWith('acp-'));

    // Flush event-loop turns deterministically in case a bogus turn tried to start.
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    assert.deepEqual(runPromptCalls, ['first'], 'reset 后迟到返回 false 的直接 steer 不得在新话题启动回合');
    assert.equal(runner.hasActiveRun(cid), false, 'reset 后不应残留活动运行');
    const resetIdx = entries.findIndex((entry) => entry.kind === 'pi.reset');
    assert.ok(resetIdx >= 0);
    assert.equal(entries.slice(resetIdx + 1).length, 0, 'pi.reset 后不得写入旧 steer 条目');
  } finally {
    releaseTurn1();
    releaseStaleSteer();
    runner.dispose();
  }
});

test('#980: 普通 sendMessage(steer) 返回 false（无 reset）仍回退入队并执行', async () => {
  const threadDoc: Record<string, unknown> = {};
  const runPromptCalls: string[] = [];
  let turn1Started!: () => void;
  const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let steerStarted!: () => void;
  const steerStartedP = new Promise<void>((r) => { steerStarted = r; });
  let releaseSteer!: () => void;
  const steerGate = new Promise<void>((r) => { releaseSteer = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      runPromptCalls.push(options.prompt);
      options.onSessionId?.('sid-980-fallback');
      if (options.prompt === 'first') {
        turn1Started();
        await turn1Gate;
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-980-fallback', stopReason: 'end_turn' };
    },
    steerSession: async () => {
      steerStarted();
      await steerGate;
      return false;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-980-fb', name: 'SteerFallback980', acpAgentId: 'agent-980-fb' };
  const cid = 'c-980-fallback';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: () => {},
  });
  const { conversation, entries } = fakeConversation();

  try {
    await runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      displayEntry: { text: 'first' },
      modelPrompt: 'first',
      displayText: 'first',
      mode: 'followUp',
    });
    await turn1StartedP;

    const steerSend = runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      displayEntry: { text: 'fallback-steer' },
      modelPrompt: 'fallback-steer',
      displayText: 'fallback-steer',
      mode: 'steer',
    });
    await steerStartedP;

    releaseSteer();
    await steerSend;
    releaseTurn1();
    await waitUntil(() => runPromptCalls.length === 2, 'fallback steer turn executes');

    assert.deepEqual(runPromptCalls, ['first', 'fallback-steer']);
    assert.ok(entries.some((e) => e.kind === 'app.chat' && e.data.text === 'fallback-steer'));
  } finally {
    releaseTurn1();
    releaseSteer();
    runner.dispose();
  }
});

test('#980: abort(clearQueue:true) 期间在途 sendMessage(steer) 与 deliverSystemInput(steer) 都不落入队列且后者返回 cancelled', async () => {
  const threadDoc: Record<string, unknown> = {};
  const runPromptCalls: string[] = [];
  let turn1Started!: () => void;
  const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
  let turn2Started!: () => void;
  const turn2StartedP = new Promise<void>((r) => { turn2Started = r; });
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
  let releaseTurn2!: () => void;
  const turn2Gate = new Promise<void>((r) => { releaseTurn2 = r; });
  let steerCount = 0;
  let bothSteersStarted!: () => void;
  const bothSteersStartedP = new Promise<void>((r) => { bothSteersStarted = r; });
  let releaseSteers!: () => void;
  const steersGate = new Promise<void>((r) => { releaseSteers = r; });

  const manager = {
    runPrompt: async (options: { prompt: string; onSessionId?: (id: string) => void }) => {
      runPromptCalls.push(options.prompt);
      options.onSessionId?.('sid-980-clear');
      if (options.prompt === 'first') {
        turn1Started();
        await turn1Gate;
      } else if (options.prompt === 'second') {
        turn2Started();
        await turn2Gate;
      }
      return { text: `done:${options.prompt}`, sessionId: 'sid-980-clear', stopReason: 'end_turn' };
    },
    steerSession: async () => {
      steerCount += 1;
      if (steerCount === 2) bothSteersStarted();
      await steersGate;
      return false;
    },
    evictSession: async () => {},
  } as never;

  const bot = { id: 'bot-980-clear', name: 'SteerClear980', acpAgentId: 'agent-980-clear' };
  const cid = 'c-980-clear';
  const runner = new AcpDirectChatRunner({
    harness: makeHarness(threadDoc),
    store: makeStore(bot),
    manager,
    onLiveUpdate: () => {},
  });
  const { conversation } = fakeConversation();

  try {
    const turn1 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'first',
      displayText: 'first',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    await turn1StartedP;

    const directSteer = runner.sendMessage({
      conversation,
      conversationId: cid,
      bot: bot as never,
      displayEntry: { text: 'stale-direct' },
      modelPrompt: 'stale-direct',
      displayText: 'stale-direct',
      mode: 'steer',
    });
    const sysSteer = runner.deliverSystemInput({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'stale-sys',
      displayText: 'stale-sys',
      mode: 'steer',
      origin: 'bot',
      sessionKind: 'assignment',
    });
    await bothSteersStartedP;

    const abortP = runner.abort(cid, { clearQueue: true });
    const turn2 = runner.runWorkerTurn({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'second',
      displayText: 'second',
      sessionKind: 'dm',
      timeoutMs: 10_000,
    });
    releaseTurn1();
    await abortP;
    await turn1;
    await turn2StartedP;

    // turn2 is active (clearQueueRequested reset to false), yet clearEpoch moved.
    releaseSteers();
    await directSteer;
    const sysRes = await sysSteer;
    assert.equal(sysRes.delivery, 'cancelled', 'clearQueue 后迟到的 deliverSystemInput(steer) 应返回 cancelled');
    assert.equal((runner.getLiveState(cid)?.queue ?? []).length, 0, '被取消的 steer 不得入队');

    releaseTurn2();
    await turn2;
    assert.deepEqual(runPromptCalls, ['first', 'second'], '不得执行任何被取消的 steer');

    // 普通 deliverSystemInput(steer) 失败（无 reset/clearQueue）仍回退 queued
    const normalSys = await runner.deliverSystemInput({
      conversation,
      conversationId: cid,
      bot: bot as never,
      modelPrompt: 'normal-sys-fallback',
      displayText: 'normal-sys-fallback',
      mode: 'steer',
      origin: 'bot',
      sessionKind: 'assignment',
    });
    assert.equal(normalSys.delivery, 'queued', '普通 steer 不可用仍应回退 queued');
    await waitUntil(() => runPromptCalls.includes('normal-sys-fallback'), 'normal system steer executes');
  } finally {
    releaseTurn1();
    releaseTurn2();
    releaseSteers();
    runner.dispose();
  }
});
