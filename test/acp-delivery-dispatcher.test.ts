import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deliverAcpBotMessage,
  deliverAcpFollowUpWake,
  deliverAcpKernelChannelMessage,
  deliverAcpPersistedWake,
  deliverAcpReceipt,
  deliverAcpRoutineWake,
  deliverAcpSecretAnswer,
  deliverAcpSubagentMessage,
  deliverAcpTaskMessage,
  deliverAcpWebhookBatch,
  deliverAcpWorkAnswer,
  stopAcpForShutdown,
} from '../src/runtime/conversation-service/acp-delivery.js';

type DeliveryOutcome = 'steered' | 'queued' | 'interrupted' | 'cancelled';

function makeState(options: { delivery?: DeliveryOutcome } = {}) {
  const calls = {
    enqueued: [] as unknown[],
    delivered: [] as unknown[],
    persisted: [] as unknown[],
    abortAll: 0,
    dispose: 0,
  };
  const acpDirect = {
    enqueueSystemInput(input: unknown) {
      calls.enqueued.push(input);
      return { conversationId: 'conv-1', submissionId: 'sub-1' };
    },
    deliverSystemInput(input: unknown) {
      calls.delivered.push(input);
      return Promise.resolve({
        conversationId: 'conv-1',
        submissionId: 'sub-2',
        delivery: options.delivery ?? 'queued',
      });
    },
    enqueuePersistedWake(input: unknown) {
      calls.persisted.push(input);
      return Promise.resolve({ conversationId: 'conv-1', submissionId: 'sub-3' });
    },
    hasActiveRun() {
      return false;
    },
    async abort() {},
    async abortAll() {
      calls.abortAll += 1;
    },
    dispose() {
      calls.dispose += 1;
    },
    async recoverPendingWakes() {
      return { recovered: 0, deduped: 0, settled: 0, failed: 0 };
    },
  };
  return { state: { acpDirect } as never, calls };
}

const baseInput = {
  conversation: {} as never,
  conversationId: 'conv-1',
  bot: { id: 'bot-1' } as never,
  modelPrompt: 'prompt-text',
  displayText: 'display-text',
};

test('ACP 投递路由表：enqueue 类入口的固定参数与透传逐字一致', () => {
  const { state, calls } = makeState();
  deliverAcpWorkAnswer(state, { ...baseInput, sessionKind: 'swarm' });
  deliverAcpWorkAnswer(state, { ...baseInput, sessionKind: 'assignment' });
  deliverAcpBotMessage(state, { ...baseInput, mode: 'interrupt' });
  deliverAcpBotMessage(state, { ...baseInput, mode: 'steer' });
  deliverAcpReceipt(state, baseInput);
  deliverAcpRoutineWake(state, baseInput);
  assert.deepEqual(calls.enqueued, [
    { ...baseInput, sessionKind: 'swarm', mode: 'followUp', origin: 'system' },
    { ...baseInput, sessionKind: 'assignment', mode: 'followUp', origin: 'system' },
    { ...baseInput, mode: 'interrupt', origin: 'bot', sessionKind: 'dm' },
    { ...baseInput, mode: 'steer', origin: 'bot', sessionKind: 'dm' },
    { ...baseInput, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
    { ...baseInput, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
  ]);
  assert.equal(calls.delivered.length, 0);
  assert.equal(calls.persisted.length, 0);
});

test('ACP 投递路由表：task/subagent 走 deliverSystemInput、origin 默认与返回值透传', async () => {
  for (const outcome of ['steered', 'queued', 'interrupted', 'cancelled'] as const) {
    const { state } = makeState({ delivery: outcome });
    assert.equal(await deliverAcpTaskMessage(state, { ...baseInput, mode: 'interrupt' }), outcome);
    assert.equal(await deliverAcpSubagentMessage(state, { ...baseInput, mode: 'steer', origin: 'user' }), outcome);
  }

  const { state, calls } = makeState();
  await deliverAcpTaskMessage(state, { ...baseInput, mode: 'steer' });
  await deliverAcpTaskMessage(state, { ...baseInput, mode: 'interrupt', origin: 'user' });
  await deliverAcpSubagentMessage(state, { ...baseInput, mode: 'followUp' });
  await deliverAcpSubagentMessage(state, { ...baseInput, mode: 'steer', origin: 'bot' });
  assert.deepEqual(calls.delivered, [
    { ...baseInput, mode: 'steer', origin: 'bot', sessionKind: 'assignment' },
    { ...baseInput, mode: 'interrupt', origin: 'user', sessionKind: 'assignment' },
    { ...baseInput, mode: 'followUp', origin: 'bot', sessionKind: 'subagent' },
    { ...baseInput, mode: 'steer', origin: 'bot', sessionKind: 'subagent' },
  ]);
  assert.equal(calls.enqueued.length, 0);
  assert.equal(calls.persisted.length, 0);
});

test('ACP 投递路由表：secret/webhook/followup 唤醒源命中、未命中与 trim 语义', async () => {
  const { state, calls } = makeState();

  const secretHit = {
    ...baseInput,
    deferredEntry: { kind: 'app.secret-answer', requestId: 'secret-req:1', data: { requestId: '  secret-1  ' } },
  };
  const secretBlank = {
    ...baseInput,
    deferredEntry: { kind: 'app.secret-answer', requestId: 'secret-req:2', data: { requestId: '   ' } },
  };
  const secretNoRequestId = {
    ...baseInput,
    deferredEntry: { kind: 'app.secret-answer', data: { requestId: 'secret-3' } },
  };
  await deliverAcpSecretAnswer(state, secretHit);
  await deliverAcpSecretAnswer(state, secretBlank);
  await deliverAcpSecretAnswer(state, secretNoRequestId);

  const webhookHit = {
    ...baseInput,
    deferredEntry: { kind: 'app.webhook-event', requestId: 'webhook-req:1', data: { batchId: ' batch-1 ' } },
  };
  const webhookNonString = {
    ...baseInput,
    deferredEntry: { kind: 'app.webhook-event', requestId: 'webhook-req:2', data: { batchId: 42 } },
  };
  await deliverAcpWebhookBatch(state, webhookHit);
  await deliverAcpWebhookBatch(state, webhookNonString);

  const followUpHit = {
    ...baseInput,
    sessionKind: 'assignment',
    deferredEntry: { kind: 'app.followup-wake', requestId: 'followup-req:1', data: { followUpId: ' followup-1 ' } },
  };
  const followUpHitDefaultDm = {
    ...baseInput,
    deferredEntry: { kind: 'app.followup-wake', requestId: 'followup-req:2', data: { followUpId: 'followup-2' } },
  };
  const followUpMiss = {
    ...baseInput,
    sessionKind: 'subagent',
    deferredEntry: { kind: 'app.followup-wake', data: { followUpId: 'followup-3' } },
  };
  await deliverAcpFollowUpWake(state, followUpHit);
  await deliverAcpFollowUpWake(state, followUpHitDefaultDm);
  await deliverAcpFollowUpWake(state, followUpMiss);

  assert.deepEqual(calls.persisted, [
    { ...secretHit, mode: 'followUp', origin: 'system', sessionKind: 'dm', sourceKind: 'secret_answer', sourceId: 'secret-1' },
    { ...webhookHit, mode: 'followUp', origin: 'system', sessionKind: 'dm', sourceKind: 'webhook_batch', sourceId: 'batch-1' },
    { ...followUpHit, mode: 'followUp', origin: 'system', sessionKind: 'assignment', sourceKind: 'followup', sourceId: 'followup-1' },
    { ...followUpHitDefaultDm, mode: 'followUp', origin: 'system', sessionKind: 'dm', sourceKind: 'followup', sourceId: 'followup-2' },
  ]);
  assert.deepEqual(calls.enqueued, [
    { ...secretBlank, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
    { ...secretNoRequestId, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
    { ...webhookNonString, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
    { ...followUpMiss, mode: 'followUp', origin: 'system', sessionKind: 'subagent' },
  ]);
});

test('ACP 投递路由表：persistedWake 直接持久化且 sessionKind 默认 dm', async () => {
  const { state, calls } = makeState();
  await deliverAcpPersistedWake(state, { ...baseInput, sourceKind: 'custom_wake', sourceId: 'src-1' });
  await deliverAcpPersistedWake(state, { ...baseInput, sourceKind: 'custom_wake', sourceId: 'src-2', sessionKind: 'subagent' });
  assert.deepEqual(calls.persisted, [
    { ...baseInput, sourceKind: 'custom_wake', sourceId: 'src-1', mode: 'followUp', origin: 'system', sessionKind: 'dm' },
    { ...baseInput, sourceKind: 'custom_wake', sourceId: 'src-2', mode: 'followUp', origin: 'system', sessionKind: 'subagent' },
  ]);
  assert.equal(calls.enqueued.length, 0);
});

test('ACP 投递路由表：kernelChannelMessage 的 disposed 守卫', async () => {
  const { state, calls } = makeState();
  assert.deepEqual(deliverAcpKernelChannelMessage(state, baseInput), { accepted: true });
  assert.deepEqual(calls.enqueued, [
    { ...baseInput, mode: 'followUp', origin: 'system', sessionKind: 'dm' },
  ]);

  await stopAcpForShutdown(state);
  assert.equal(calls.abortAll, 1);
  assert.equal(calls.dispose, 1);
  assert.deepEqual(deliverAcpKernelChannelMessage(state, baseInput), { accepted: false });
  assert.equal(calls.enqueued.length, 1);

  deliverAcpReceipt(state, baseInput);
  assert.equal(calls.enqueued.length, 2);
});
