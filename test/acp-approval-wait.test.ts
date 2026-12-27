import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ACP_APPROVAL_POLL_MS,
  ACP_APPROVAL_WAIT_MS,
  awaitApprovalDecision,
  releaseConversationApprovals,
} from '../src/runtime/acp/approval-wait.js';

const APPROVAL_ID = 'ap-1';
const CONVERSATION_ID = 'conv-1';

function makeServices(overrides: Record<string, unknown> = {}): never {
  return {
    db: {
      getApproval: () => undefined,
      releasePendingApprovalsForConversation: () => [],
      audit: () => {},
    },
    events: { publish: () => {} },
    ...overrides,
  } as never;
}

function decided(status: string, remember = false) {
  return { kind: 'decided' as const, approval: { id: APPROVAL_ID, status, remember } };
}

/** 轮询等待用的是 unref 计时器：单独一个它撑着时测试进程会提前退出，挂一个 ref'd 计时器兜住。 */
async function withKeepAlive<T>(run: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => {}, 5_000);
  try {
    return await run();
  } finally {
    clearTimeout(timer);
  }
}

test('常量集中定义：默认 5 分钟等待上限、250ms 兜底轮询间隔', () => {
  assert.equal(ACP_APPROVAL_WAIT_MS, 5 * 60 * 1000);
  assert.equal(ACP_APPROVAL_POLL_MS, 250);
});

test('waitForApprovalDecision：decided allowed 透传 remember 与 signal/timeoutMs，且不撤回审批卡', async () => {
  const calls: Array<{ id: string; signal?: AbortSignal; timeoutMs?: number }> = [];
  const released: string[] = [];
  const controller = new AbortController();
  const services = makeServices({
    waitForApprovalDecision: async (id: string, opts: { signal?: AbortSignal; timeoutMs?: number }) => {
      calls.push({ id, ...opts });
      return decided('allowed', true);
    },
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 4321,
    conversationId: CONVERSATION_ID,
    signals: [controller.signal],
  });

  assert.deepEqual(decision, { status: 'allowed', remember: true });
  assert.deepEqual(calls, [{ id: APPROVAL_ID, signal: controller.signal, timeoutMs: 4321 }]);
  assert.deepEqual(released, []);
});

test('waitForApprovalDecision：decided 的非 allowed 状态（denied / expired）一律映射为 denied 且不撤回', async () => {
  for (const status of ['denied', 'expired']) {
    const released: string[] = [];
    const services = makeServices({
      waitForApprovalDecision: async () => decided(status),
      releaseApprovals: (cid: string) => released.push(cid),
    });
    const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 100,
      conversationId: CONVERSATION_ID,
    });
    assert.deepEqual(decision, { status: 'denied' }, status);
    assert.deepEqual(released, [], `${status} 是已落定的审批，不该再撤回`);
  }
});

test('waitForApprovalDecision：timeout 时撤回该会话待定审批卡并返回 timeout', async () => {
  const released: string[] = [];
  const services = makeServices({
    waitForApprovalDecision: async () => ({ kind: 'timeout' as const }),
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 10,
    conversationId: CONVERSATION_ID,
  });

  assert.deepEqual(decision, { status: 'timeout' });
  assert.deepEqual(released, [CONVERSATION_ID]);
});

test('waitForApprovalDecision：signal 中止时撤回并返回 aborted', async () => {
  const released: string[] = [];
  const controller = new AbortController();
  const services = makeServices({
    waitForApprovalDecision: (_id: string, opts: { signal?: AbortSignal }) =>
      new Promise((resolve) => {
        assert.equal(opts.signal, controller.signal);
        opts.signal?.addEventListener('abort', () => resolve({ kind: 'aborted' as const }), { once: true });
      }),
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const pending = awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 5_000,
    conversationId: CONVERSATION_ID,
    signals: [controller.signal],
  });
  controller.abort();

  assert.deepEqual(await pending, { status: 'aborted' });
  assert.deepEqual(released, [CONVERSATION_ID]);
});

test('兜底轮询（无 waitForApprovalDecision）：库里已 allowed 返回 remember，不撤回', async () => {
  const released: string[] = [];
  let reads = 0;
  const services = makeServices({
    db: {
      getApproval: (id: string) => {
        reads += 1;
        return { id, status: 'allowed', remember: true };
      },
      releasePendingApprovalsForConversation: () => [],
      audit: () => {},
    },
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 5_000,
    conversationId: CONVERSATION_ID,
  });

  assert.deepEqual(decision, { status: 'allowed', remember: true });
  assert.equal(reads, 1);
  assert.deepEqual(released, []);
});

test('兜底轮询：行缺失或 denied / expired 返回 denied，不撤回', async () => {
  for (const row of [undefined, { status: 'denied' }, { status: 'expired' }]) {
    const released: string[] = [];
    const services = makeServices({
      db: {
        getApproval: () => row,
        releasePendingApprovalsForConversation: () => [],
        audit: () => {},
      },
      releaseApprovals: (cid: string) => released.push(cid),
    });
    const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 5_000,
      conversationId: CONVERSATION_ID,
    });
    assert.deepEqual(decision, { status: 'denied' }, JSON.stringify(row));
    assert.deepEqual(released, []);
  }
});

test('兜底轮询：超时（按 250ms 间隔轮询到截止）撤回审批卡并返回 timeout', async () => {
  await withKeepAlive(async () => {
    const released: string[] = [];
    const services = makeServices({
      db: {
        getApproval: () => ({ id: APPROVAL_ID, status: 'pending' }),
        releasePendingApprovalsForConversation: () => [],
        audit: () => {},
      },
      releaseApprovals: (cid: string) => released.push(cid),
    });

    const started = Date.now();
    const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 10,
      conversationId: CONVERSATION_ID,
    });

    assert.deepEqual(decision, { status: 'timeout' });
    assert.ok(Date.now() - started >= ACP_APPROVAL_POLL_MS - 20, '确实等了一个轮询间隔再判超时');
    assert.deepEqual(released, [CONVERSATION_ID]);
  });
});

test('兜底轮询：进入前已中止的 signal 立即返回 aborted 并撤回', async () => {
  const released: string[] = [];
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  const services = makeServices({
    db: {
      getApproval: () => {
        reads += 1;
        return { id: APPROVAL_ID, status: 'pending' };
      },
      releasePendingApprovalsForConversation: () => [],
      audit: () => {},
    },
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 5_000,
    conversationId: CONVERSATION_ID,
    signals: [controller.signal],
  });

  assert.deepEqual(decision, { status: 'aborted' });
  assert.equal(reads, 0, '中止判定先于读库');
  assert.deepEqual(released, [CONVERSATION_ID]);
});

test('兜底轮询：等待期间中止会立刻醒来并撤回，不必等满轮询间隔', async () => {
  await withKeepAlive(async () => {
    const released: string[] = [];
    const controller = new AbortController();
    const services = makeServices({
      db: {
        getApproval: () => ({ id: APPROVAL_ID, status: 'pending' }),
        releasePendingApprovalsForConversation: () => [],
        audit: () => {},
      },
      releaseApprovals: (cid: string) => released.push(cid),
    });

    const started = Date.now();
    const pending = awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 5_000,
      conversationId: CONVERSATION_ID,
      signals: [controller.signal],
    });
    await delay(30);
    controller.abort();
    const decision = await pending;

    assert.deepEqual(decision, { status: 'aborted' });
    assert.ok(Date.now() - started < 200, '中止后应立即结束');
    assert.deepEqual(released, [CONVERSATION_ID]);
  });
});

test('兜底轮询：isAborted 谓词（无 signal）也能判中止', async () => {
  const released: string[] = [];
  const services = makeServices({
    db: {
      getApproval: () => ({ id: APPROVAL_ID, status: 'pending' }),
      releasePendingApprovalsForConversation: () => [],
      audit: () => {},
    },
    releaseApprovals: (cid: string) => released.push(cid),
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 5_000,
    conversationId: CONVERSATION_ID,
    isAborted: () => true,
  });

  assert.deepEqual(decision, { status: 'aborted' });
  assert.deepEqual(released, [CONVERSATION_ID]);
});

test('兜底轮询：signals 传函数时每轮重新取（动态 turn abort）', async () => {
  await withKeepAlive(async () => {
    const released: string[] = [];
    const controller = new AbortController();
    let lookups = 0;
    const services = makeServices({
      db: {
        getApproval: () => ({ id: APPROVAL_ID, status: 'pending' }),
        releasePendingApprovalsForConversation: () => [],
        audit: () => {},
      },
      releaseApprovals: (cid: string) => released.push(cid),
    });

    const pending = awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 5_000,
      conversationId: CONVERSATION_ID,
      signals: () => {
        lookups += 1;
        return [controller.signal];
      },
    });
    await delay(30);
    controller.abort();
    const decision = await pending;

    assert.deepEqual(decision, { status: 'aborted' });
    assert.ok(lookups >= 2, '每轮都重新取信号');
    assert.deepEqual(released, [CONVERSATION_ID]);
  });
});

test('useServiceWaiter: false 时即使有 waitForApprovalDecision 也保持按库轮询', async () => {
  let waiterCalls = 0;
  const services = makeServices({
    db: {
      getApproval: (id: string) => ({ id, status: 'allowed', remember: false }),
      releasePendingApprovalsForConversation: () => [],
      audit: () => {},
    },
    waitForApprovalDecision: async () => {
      waiterCalls += 1;
      return decided('denied');
    },
  });

  const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
    timeoutMs: 5_000,
    conversationId: CONVERSATION_ID,
    useServiceWaiter: false,
  });

  assert.deepEqual(decision, { status: 'allowed', remember: false });
  assert.equal(waiterCalls, 0);
});

test('releaseConversationApprovals：优先 services.releaseApprovals；缺省回落库 + 事件；缺失或抛错不炸', () => {
  const preferred: string[] = [];
  releaseConversationApprovals(
    makeServices({
      releaseApprovals: (cid: string) => preferred.push(cid),
      db: {
        releasePendingApprovalsForConversation: () => {
          throw new Error('should not touch db when services.releaseApprovals exists');
        },
      },
    }),
    CONVERSATION_ID,
  );
  assert.deepEqual(preferred, [CONVERSATION_ID]);

  const published: unknown[] = [];
  releaseConversationApprovals(
    makeServices({
      events: { publish: (event: unknown) => published.push(event) },
      db: {
        releasePendingApprovalsForConversation: () => [
          { id: 'ap-1', status: 'expired' },
          { id: 'ap-2', status: 'denied' },
        ],
      },
    }),
    CONVERSATION_ID,
  );
  assert.deepEqual(published, [
    { type: 'approval_resolved', data: { id: 'ap-1', status: 'expired' } },
    { type: 'approval_resolved', data: { id: 'ap-2', status: 'denied' } },
  ]);

  // 两边都没有：静默跳过，不抛
  assert.doesNotThrow(() =>
    releaseConversationApprovals(makeServices({ db: { audit: () => {} } }), CONVERSATION_ID),
  );
  // 库抛错：吞掉并记 warn，不抛
  assert.doesNotThrow(() =>
    releaseConversationApprovals(
      makeServices({
        events: { publish: () => {} },
        db: {
          releasePendingApprovalsForConversation: () => {
            throw new Error('db boom');
          },
        },
      }),
      CONVERSATION_ID,
    ),
  );
});

test('releaseConversationApprovals：services.releaseApprovals 抛错时不抛并继续 db + 事件兜底', () => {
  const published: unknown[] = [];
  assert.doesNotThrow(() =>
    releaseConversationApprovals(
      makeServices({
        releaseApprovals: () => {
          throw new Error('sqlite busy');
        },
        events: { publish: (event: unknown) => published.push(event) },
        db: {
          releasePendingApprovalsForConversation: () => [{ id: 'ap-9', status: 'expired' }],
        },
      }),
      CONVERSATION_ID,
    ),
  );
  assert.deepEqual(published, [{ type: 'approval_resolved', data: { id: 'ap-9', status: 'expired' } }]);

  // 首选与兜底都抛：仍然不向调用方抛
  assert.doesNotThrow(() =>
    releaseConversationApprovals(
      makeServices({
        releaseApprovals: () => {
          throw new Error('primary boom');
        },
        events: { publish: () => {} },
        db: {
          releasePendingApprovalsForConversation: () => {
            throw new Error('fallback boom');
          },
        },
      }),
      CONVERSATION_ID,
    ),
  );
});

test('awaitApprovalDecision：没有 conversationId（未传或空串）时超时不调用撤回、不抛', async () => {
  for (const conversationId of [undefined, '']) {
    let releaseCalls = 0;
    const services = makeServices({
      waitForApprovalDecision: async () => ({ kind: 'timeout' as const }),
      releaseApprovals: () => {
        releaseCalls += 1;
      },
    });
    const decision = await awaitApprovalDecision(services, APPROVAL_ID, {
      timeoutMs: 10,
      ...(conversationId === undefined ? {} : { conversationId }),
    });
    assert.deepEqual(decision, { status: 'timeout' });
    assert.equal(releaseCalls, 0, `conversationId=${JSON.stringify(conversationId)} 不该撤回`);
  }
});
