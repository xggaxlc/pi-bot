import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AcpDirectChatRunner } from '../src/runtime/acp-direct-chat.js';

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('P2-3 & P2-4: 恢复调用 subscribe/refreshBeforeDispatch；writeDeferredEntry 与恢复失败退避重试至成功或 failed 终态', async () => {
  const events: string[] = [];
  const makeWake = (id: string) => ({
    id: 1, botId: 'b-r', conversationId: '101', requestId: `wake:${id}`,
    sourceKind: 'custom_batch' as const, sourceId: id, sessionKind: 'dm',
    modelPrompt: `prompt-${id}`, displayText: `disp-${id}`, entryKind: 'app.webhooks-message',
    entryDataJson: JSON.stringify({ batchId: id }), createdAt: 1, lastError: '',
  });
  const makeHarness = (onConv?: () => Promise<unknown>) => () => ({
    conversation: async () => (onConv ? onConv() : {
      id: 101,
      commit: async () => undefined,
      submit: async () => {},
    }),
    snapshot: async () => undefined,
  }) as never;
  const customAcpPath = path.join(os.tmpdir(), 'pi-bot-missing-acp-retry.json');
  const bot = { id: 'b-r', name: 'R', acpAgentId: 'a-r' };
  const store = { getBot: () => bot, resolveCwd: () => os.tmpdir(), listBots: () => [bot], readSoul: () => '', readMemory: () => '' } as never;

  // Case 1: transient writeDeferredEntry failure retries with refresh, succeeds once without duplicate runPrompt
  let pending1 = [makeWake('wb-ok')];
  let submitFails = 1;
  let completed1 = 0;
  let failed1 = 0;
  let promptRuns1 = 0;
  const conv1 = {
    id: 101,
    commit: async () => undefined,
    submit: async (draft: { type: string }) => {
      if (draft.type === 'write' && submitFails > 0) {
        submitFails -= 1;
        throw new Error('transient write failure');
      }
    },
  };
  const r1 = new AcpDirectChatRunner({
    customAcpPath,
    harness: () => ({ conversation: async () => conv1, snapshot: async () => undefined }) as never,
    store,
    manager: { runPrompt: async () => { promptRuns1 += 1; return { text: 'ok', sessionId: 's', stopReason: 'end_turn' }; }, steerSession: async () => false, evictSession: async () => {} } as never,
    onLiveUpdate: () => {},
    pendingWakeRetry: { maxRetries: 2, baseDelayMs: 5 },
    pendingWakes: {
      persist: () => {},
      listPending: () => pending1,
      complete: () => { completed1 += 1; pending1 = []; },
      failOrCancel: () => { failed1 += 1; pending1 = []; },
      recordError: () => {},
      isSourceStillActionable: () => true,
      subscribe: (cid) => { events.push(`sub:${cid}`); },
      refreshBeforeDispatch: async (cid) => { events.push(`ref:${cid}`); },
    },
  });
  try {
    const stats = await r1.recoverPendingWakes();
    assert.equal(stats.recovered, 1);
    await waitFor(() => completed1 === 1 && promptRuns1 === 1, 'transient write failure recovers cleanly');
    assert.equal(failed1, 0);
    assert.equal(promptRuns1, 1, '不得重复执行');
    assert.ok(events.indexOf('sub:101') < events.indexOf('ref:101'), '恢复应先 subscribe 再 refreshBeforeDispatch');
  } finally {
    r1.dispose();
  }

  // Case 2: persistent writeDeferredEntry failure exhausts retries -> failOrCancel('fail')
  let pending2 = [makeWake('wb-fail')];
  let failDisp = '';
  let errors2 = 0;
  const r2 = new AcpDirectChatRunner({
    customAcpPath,
    harness: () => ({ conversation: async () => ({ id: 101, commit: async () => undefined, submit: async () => { throw new Error('permanent write err'); } }), snapshot: async () => undefined }) as never,
    store,
    manager: { runPrompt: async () => ({ text: 'never', sessionId: 's', stopReason: 'end_turn' }), steerSession: async () => false, evictSession: async () => {} } as never,
    onLiveUpdate: () => {},
    pendingWakeRetry: { maxRetries: 2, baseDelayMs: 5 },
    pendingWakes: {
      persist: () => {},
      listPending: () => pending2,
      complete: () => { throw new Error('should not complete'); },
      failOrCancel: (input) => { failDisp = input.disposition; pending2 = []; },
      recordError: () => { errors2 += 1; },
      isSourceStillActionable: () => true,
      defaultDiscardDisposition: () => 'fail',
    },
  });
  try {
    await r2.recoverPendingWakes();
    await waitFor(() => pending2.length === 0, 'exhausted wake settles failed');
    assert.equal(failDisp, 'fail');
    assert.equal(errors2, 3, '初始 + 2 次重试共记录 3 次错误');
  } finally {
    r2.dispose();
  }

  // Case 3: transient recoverPendingWakes error retries in-process and succeeds
  let pending3 = [makeWake('wb-rec')];
  let convAttempts = 0;
  let completed3 = 0;
  const r3 = new AcpDirectChatRunner({
    customAcpPath,
    harness: makeHarness(async () => {
      convAttempts += 1;
      if (convAttempts === 1) throw new Error('transient conv lookup');
      return { id: 101, commit: async () => undefined, submit: async () => {} };
    }),
    store,
    manager: { runPrompt: async () => ({ text: 'ok', sessionId: 's', stopReason: 'end_turn' }), steerSession: async () => false, evictSession: async () => {} } as never,
    onLiveUpdate: () => {},
    pendingWakeRetry: { maxRetries: 2, baseDelayMs: 5 },
    pendingWakes: {
      persist: () => {},
      listPending: () => pending3,
      complete: () => { completed3 += 1; pending3 = []; },
      failOrCancel: () => {},
      recordError: () => {},
      isSourceStillActionable: () => true,
    },
  });
  try {
    const stats = await r3.recoverPendingWakes();
    assert.equal(stats.failed, 1);
    await waitFor(() => completed3 === 1, 'recovery failure retries in same process');
    assert.ok(convAttempts >= 2);
  } finally {
    r3.dispose();
  }

  // Case 4: abort(clearQueue:true) cancels parked retry timer and discards wake
  let pending4 = [makeWake('wb-abort')];
  let discarded4 = '';
  const r4 = new AcpDirectChatRunner({
    customAcpPath,
    harness: makeHarness(async () => { throw new Error('hold for abort'); }),
    store,
    manager: { runPrompt: async () => ({ text: 'never', sessionId: 's', stopReason: 'end_turn' }), steerSession: async () => false, evictSession: async () => {} } as never,
    onLiveUpdate: () => {},
    pendingWakeRetry: { maxRetries: 3, baseDelayMs: 60_000 },
    pendingWakes: {
      persist: () => {},
      listPending: () => pending4,
      complete: () => {},
      failOrCancel: (input) => { discarded4 = input.disposition; pending4 = []; },
      recordError: () => {},
      isSourceStillActionable: () => true,
      defaultDiscardDisposition: () => 'fail',
    },
  });
  try {
    await r4.recoverPendingWakes();
    await r4.abort('101', { clearQueue: true });
    assert.equal(discarded4, 'fail');
    assert.equal(pending4.length, 0);
  } finally {
    r4.dispose();
  }
});
