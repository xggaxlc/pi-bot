import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import type { QueuedInput } from '../src/runtime/conversation-queue.js';
import type { BotDb } from '../src/db.js';
import type { ConversationService } from '../src/runtime/conversation-service.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-card-hold-promote-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-card-hold-promote-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

const { ConversationQueue } = await import('../src/runtime/conversation-queue.js');
const { CardHoldService, CARD_HOLD_TTL_MS } = await import('../src/runtime/card-hold.js');
const { BotDb: RealBotDb } = await import('../src/db.js');

const ctx = BACKGROUND_CONTEXT;

interface FakeItem {
  id: number;
  mode: 'followUp';
  content: string;
  entry?: { kind: string; data?: unknown };
  requestId?: string;
}

class FakeInbox {
  items: FakeItem[] = [];
  nextId = 1;
  records = new Map<number, { type: 'input'; status: string; reason?: string }>();
  marked: string[] = [];
  cleared: string[] = [];
  aborted: number[] = [];
  submitted: string[] = [];
  failSubmit: string | undefined;
  failSubmitOnce = false;
  submitDelayMs = 0;
  inFlightSubmits = 0;
  maxInFlightSubmits = 0;

  enqueue(content: string, extra: { requestId?: string; kind?: string } = {}): FakeItem {
    const item: FakeItem = {
      id: this.nextId++,
      mode: 'followUp',
      content,
      ...(extra.requestId === undefined ? {} : { requestId: extra.requestId }),
      ...(extra.kind === undefined ? {} : { entry: { kind: extra.kind } }),
    };
    this.items.push(item);
    this.records.set(item.id, { type: 'input', status: 'queued' });
    return item;
  }

  harness() {
    return {
      abortSubmission: async (id: number) => {
        this.aborted.push(id);
        const item = this.items.find((row) => row.id === id);
        this.items = this.items.filter((row) => row.id !== id);
        this.records.set(id, { type: 'input', status: 'unanswered', reason: 'aborted' });
        return item;
      },
      inspect: async () => ({
        submissions: this.items.map((item) => ({ id: item.id, requestId: item.requestId })),
      }),
      submission: async (id: number) => ({
        status: async () => this.records.get(id),
      }),
      conversation: async () => this.conversation(),
    };
  }

  conversation(): Conversation {
    return {
      id: 'c1',
      watch: async () => ({
        value: { docs: { 'pi.inbox': { items: this.items } } },
        stop: async () => undefined,
      }),
      submit: async (draft: { content?: unknown; entry?: { kind?: string } }) => {
        this.inFlightSubmits += 1;
        this.maxInFlightSubmits = Math.max(this.maxInFlightSubmits, this.inFlightSubmits);
        try {
          if (this.submitDelayMs > 0) await new Promise((r) => setTimeout(r, this.submitDelayMs));
          const text = typeof draft.content === 'string' ? draft.content : JSON.stringify(draft.content ?? '');
          if (this.failSubmit && text.includes(this.failSubmit)) {
            if (this.failSubmitOnce) this.failSubmit = undefined;
            throw new Error('forced submit failure');
          }
          this.submitted.push(text);
          return this.enqueue(text, { kind: draft.entry?.kind });
        } finally {
          this.inFlightSubmits -= 1;
        }
      },
    } as unknown as Conversation;
  }

  queue(): ConversationQueue {
    return new ConversationQueue({
      harness: () => this.harness() as never,
      liveState: async () => ({ conversationId: 'c1', running: true, partial: '', tools: [] }) as never,
      releaseApprovals: () => {
        throw new Error('releaseApprovals must not run during card-hold promote');
      },
      queuedHandoffs: async () => [],
      markInterruptedHandoffs: async () => {
        throw new Error('markInterruptedHandoffs must not run during card-hold promote');
      },
      markWithdrawnReceipt: (requestId) => {
        this.marked.push(requestId);
      },
      clearWithdrawnReceipt: (requestId) => {
        this.cleared.push(requestId);
      },
    });
  }
}

function textsOf(world: FakeInbox): string[] {
  return world.items.map((item) => item.content);
}

test('withdraw then answer: receipt is marked before abort, cleared if not withdrawn, and requeued behind the answer', async () => {
  const world = new FakeInbox();
  world.enqueue('QUEUED_FOLLOWUP');
  const receipt = world.enqueue('RECEIPT_BODY', { requestId: 'receipt:work-1', kind: 'app.bot-message' });
  const queue = world.queue();
  const conversation = world.conversation();

  await queue.promoteThenSubmit(conversation, 'c1', async () => {
    await conversation.submit({ type: 'input', content: 'ANSWER', entry: { kind: 'app.work-answer' } } as never, ctx);
  });

  assert.ok(world.marked.includes('receipt:work-1'), 'requestId must be marked before abortSubmission');
  assert.deepEqual(textsOf(world), ['ANSWER', 'QUEUED_FOLLOWUP', 'RECEIPT_BODY']);
  assert.equal(world.items[0]?.entry?.kind, 'app.work-answer');
  assert.ok(world.aborted.includes(receipt.id));
});

test('abort that does not actually withdraw a receipt clears the withdrawn intent', async () => {
  const world = new FakeInbox();
  world.enqueue('RECEIPT_BODY', { requestId: 'receipt:work-2', kind: 'app.bot-message' });
  // abortSubmission leaves the item queued (simulates "already placed / not withdrawn")
  const custom = new ConversationQueue({
    harness: () =>
      ({
        ...world.harness(),
        abortSubmission: async (id: number) => {
          world.aborted.push(id);
          // do not remove from inbox, do not mark unanswered/aborted
        },
      }) as never,
    liveState: async () => ({ conversationId: 'c1', running: true, partial: '', tools: [] }) as never,
    releaseApprovals: () => undefined,
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
    markWithdrawnReceipt: (requestId) => {
      world.marked.push(requestId);
    },
    clearWithdrawnReceipt: (requestId) => {
      world.cleared.push(requestId);
    },
  });
  const conversation = world.conversation();
  await custom.promoteThenSubmit(conversation, 'c1', async () => {
    await conversation.submit({ type: 'input', content: 'ANSWER', entry: { kind: 'app.work-answer' } } as never, ctx);
  });
  assert.deepEqual(world.marked, ['receipt:work-2']);
  assert.deepEqual(world.cleared, ['receipt:work-2']);
  assert.ok(textsOf(world).includes('RECEIPT_BODY'));
  assert.ok(textsOf(world).includes('ANSWER'));
});

test('a failed withdrawal restores previously withdrawn inputs without retracting the accepted message', async () => {
  const world = new FakeInbox();
  world.enqueue('OLD1');
  const second = world.enqueue('OLD2');
  const accepted = world.enqueue('USER');
  const harness = world.harness();
  const queue = new ConversationQueue({
    harness: () => ({ ...harness, abortSubmission: async (id: number) => {
      if (id === second.id) throw new Error('withdrawal failed');
      return harness.abortSubmission(id);
    } }) as never,
    liveState: async () => ({ conversationId: 'c1', running: true, partial: '', tools: [] }),
    releaseApprovals: () => { throw new Error('must not release approvals'); },
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
  });
  await assert.rejects(() => queue.promoteExistingSubmission(world.conversation(), 'c1', String(accepted.id)), /withdrawal failed/);
  assert.deepEqual(textsOf(world).sort(), ['OLD1', 'OLD2', 'USER']);
  assert.ok(!world.aborted.includes(accepted.id));
});

test('promoteThenSubmit puts withdrawn items back when submitPriority throws, and does not drop the old queue', async () => {
  const world = new FakeInbox();
  world.enqueue('QUEUED_FOLLOWUP');
  world.enqueue('WEBHOOK_EVENT', { requestId: 'hook:1', kind: 'app.webhooks-message' });
  const queue = world.queue();
  const conversation = world.conversation();
  world.failSubmit = 'ANSWER';

  await assert.rejects(
    () =>
      queue.promoteThenSubmit(conversation, 'c1', async () => {
        await conversation.submit({ type: 'input', content: 'ANSWER', entry: { kind: 'app.work-answer' } } as never, ctx);
      }),
    /forced submit failure/,
  );

  assert.deepEqual(textsOf(world), ['QUEUED_FOLLOWUP', 'WEBHOOK_EVENT']);
});

test('a later priority answer does not withdraw an earlier work-answer already ahead of the old queue', async () => {
  const world = new FakeInbox();
  world.enqueue('FIRST_ANSWER', { kind: 'app.work-answer' });
  world.enqueue('QUEUED_FOLLOWUP');
  const queue = world.queue();
  const conversation = world.conversation();

  await queue.promoteThenSubmit(conversation, 'c1', async () => {
    await conversation.submit({ type: 'input', content: 'SECOND_ANSWER', entry: { kind: 'app.work-answer' } } as never, ctx);
  });

  assert.deepEqual(textsOf(world), ['FIRST_ANSWER', 'SECOND_ANSWER', 'QUEUED_FOLLOWUP']);
});

test('concurrent promoteThenSubmit on the same conversation never overlaps withdraw/requeue', async () => {
  const world = new FakeInbox();
  world.enqueue('QUEUED_FOLLOWUP');
  world.submitDelayMs = 40;
  const queue = world.queue();
  const conversation = world.conversation();

  await Promise.all([
    queue.promoteThenSubmit(conversation, 'c1', async () => {
      await conversation.submit({ type: 'input', content: 'A', entry: { kind: 'app.work-answer' } } as never, ctx);
    }),
    queue.promoteThenSubmit(conversation, 'c1', async () => {
      await conversation.submit({ type: 'input', content: 'B', entry: { kind: 'app.work-answer' } } as never, ctx);
    }),
  ]);

  assert.equal(world.maxInFlightSubmits, 1, 'promotes on one conversation must be serial');
  assert.ok(textsOf(world).includes('QUEUED_FOLLOWUP'));
  assert.ok(textsOf(world).includes('A'));
  assert.ok(textsOf(world).includes('B'));
  assert.equal(textsOf(world).at(-1), 'QUEUED_FOLLOWUP');
  assert.equal(world.items.length, 3);
});

test('promoting a committed user submission never withdraws that submission', async () => {
  const world = new FakeInbox();
  world.enqueue('OLD');
  const accepted = world.enqueue('USER');
  const queue = world.queue();
  await queue.promoteExistingSubmission(world.conversation(), 'c1', String(accepted.id));
  assert.deepEqual(textsOf(world), ['USER', 'OLD']);
  assert.ok(!world.aborted.includes(accepted.id));
});

test('card hold TTL releases the queue while leaving the secret and approval pending across restart', async () => {
  const db = new RealBotDb(path.join(data, 'ttl.db'));
  let now = 1000;
  const warnings: string[] = [];
  const deps = {
    db,
    conversations: () => ({ snapshotQueuedInputs: async () => [] }) as unknown as ConversationService,
    now: () => now,
    onWarning: async (_id: string, message: string) => { warnings.push(message); },
  };
  try {
    db.db.prepare("INSERT INTO thread_index(conversation_id, bot_id, kind, created_at) VALUES ('c1', 'b', 'dm', ?)").run(now);
    db.insertSecretRequest({ id: 'sr', botId: 'b', conversationId: 'c1', keyName: 'TEST_KEY', label: 'test', reason: 'test', createdAt: now });
    db.createApproval({ id: 'ap', botId: 'b', conversationId: 'c1', taskId: null, tool: 'bash', capability: 'shell', args: {}, reason: 'test', status: 'pending', remember: false, createdAt: now });
    const svc = new CardHoldService(deps, { bindHook: false });
    assert.equal(svc.shouldHold('c1'), true);
    now += CARD_HOLD_TTL_MS;
    let completed = false;
    await svc.task.definition.phases.wait(
      { input: { conversationId: 'c1' }, state: { checkpoint: { phase: 'wait' } } } as never,
      { commit: async () => { completed = true; } } as never, ctx,
    );
    assert.equal(completed, true);
    assert.equal(warnings.length, 1);
    assert.equal(db.getSecretRequest('sr')?.status, 'pending');
    assert.equal(db.getApproval('ap')?.status, 'pending');
    const restarted = new CardHoldService(deps, { bindHook: false });
    assert.equal(restarted.shouldHold('c1'), false);
    assert.equal(restarted.shouldPromote('c1'), false);
    db.insertSecretRequest({ id: 'new', botId: 'b', conversationId: 'c1', keyName: 'NEW_KEY', label: 'test', reason: 'test', createdAt: ++now });
    assert.equal(restarted.shouldHold('c1'), true);
  } finally { db.close(); }
});

test('card hold cannot auto-complete at TTL while delivering a card reply', async (t) => {
  const db = new RealBotDb(path.join(data, 'ttl-delivering.db'));
  let now = 1000;
  const warnings: string[] = [];
  const world = new FakeInbox();
  world.enqueue('OLD');
  const svc = new CardHoldService({
    db,
    conversations: () => ({ snapshotQueuedInputs: async () => world.items }) as unknown as ConversationService,
    now: () => now,
    onWarning: async (_id, message) => { warnings.push(message); },
  }, { bindHook: false });
  let finishDelivery!: () => void;
  const result = new Promise<void>((resolve) => { finishDelivery = resolve; });
  let deliveryStarted!: () => void;
  const started = new Promise<void>((resolve) => { deliveryStarted = resolve; });
  let delivery: Promise<void> | undefined;
  try {
    db.db.prepare("INSERT INTO thread_index(conversation_id, bot_id, kind, created_at) VALUES ('c1', 'b', 'dm', ?)").run(now);
    db.insertSecretRequest({ id: 'sr', botId: 'b', conversationId: 'c1', keyName: 'TEST_KEY', label: 'test', reason: 'test', createdAt: now });
    assert.equal(svc.shouldHold('c1'), true);
    delivery = svc.withDelivery('c1', async () => {
      deliveryStarted();
      await result;
      db.resolveSecretRequest('sr', 'declined', now);
    });
    await started;
    now += CARD_HOLD_TTL_MS;
    assert.equal(svc.shouldHold('c1'), false, 'the card has reached TTL');
    void t;
    let completed = false;
    let sleptState: { status?: string; signals?: Array<{ signal: string; key: string }>; until?: number } | undefined;
    const task = { input: { conversationId: 'c1' }, state: { checkpoint: { phase: 'wait' } } } as never;
    const runtime = {
      commit: async (fn: () => unknown) => {
        const next = (await fn()) as typeof sleptState;
        if (next?.status === 'terminal') completed = true;
        if (next?.status === 'sleeping') sleptState = next;
      },
    } as never;
    await svc.task.definition.phases.wait(task, runtime, ctx);
    assert.equal(completed, false, 'TTL must not terminate a hold during delivery');
    assert.equal(sleptState?.status, 'sleeping', 'hold must sleep waiting for wake signal during delivery');
    assert.equal(sleptState?.signals?.[0]?.signal, 'app.card_hold.wake');
    assert.equal(svc.isHolding('c1'), true);
    assert.equal(db.cardHoldReleasedAt('c1'), -1);
    assert.deepEqual(warnings, []);
    assert.equal(db.getSecretRequest('sr')?.status, 'pending');

    finishDelivery();
    await delivery;
    await svc.task.definition.phases.wait(task, runtime, ctx);
    assert.equal(completed, true, 'delivery completion permits drain');
    assert.equal(svc.isHolding('c1'), false);
    assert.equal(db.getSecretRequest('sr')?.status, 'declined');
  } finally {
    finishDelivery();
    await delivery;
    db.close();
  }
});

test('CardHoldService: failed promote releases the hold and reports a warning without failing an accepted message', async () => {
  const promoteCalls: string[] = [];
  const warnings: string[] = [];
  let releasedAt = -1;
  let open = true;
  const svc = new CardHoldService(
    {
      db: {
        isDmThread: () => true,
        hasOpenDmDecisionOnConversation: () => open,
        hasPendingSecretRequestOnConversation: () => false,
        hasPendingApprovalsForConversation: () => false,
        cardHoldReleasedAt: () => releasedAt,
        markCardHoldReleased: (_id: string, at: number) => { releasedAt = at; },
      } as unknown as BotDb,
      conversations: () =>
        ({
          snapshotQueuedInputs: async () =>
            [{ id: '1', mode: 'followUp', content: 'QUEUED_FOLLOWUP' }] as QueuedInput[],
          liveState: async () => ({ waitingForUser: true }),
          promoteThenSubmit: async () => {
            promoteCalls.push('then');
            throw new Error('promote failed');
          },
          promoteExistingSubmission: async () => {
            promoteCalls.push('existing');
            throw new Error('promote failed');
          },
        }) as unknown as ConversationService,
      onWarning: async (_id, message) => { warnings.push(message); },
    },
    { bindHook: false },
  );

  await svc.withDelivery('c1', async () => {
    open = false;
    await svc.afterUserMessage('c1', '99');
  });
  assert.deepEqual(promoteCalls, ['existing']);
  assert.equal(warnings.length, 1);
  assert.ok(releasedAt >= 0);
  assert.equal(svc.shouldHold('c1'), false);
});

test('CardHoldService: after restart, shouldPromote is true while a DM card is still pending even if activeHolds is empty', async () => {
  let open = true;
  const promoted: string[] = [];
  const svc = new CardHoldService(
    {
      db: {
        isDmThread: () => true,
        hasOpenDmDecisionOnConversation: () => open,
        hasPendingSecretRequestOnConversation: () => false,
        hasPendingApprovalsForConversation: () => false,
        cardHoldReleasedAt: () => -1,
      } as unknown as BotDb,
      conversations: () =>
        ({
          snapshotQueuedInputs: async () =>
            [{ id: '1', mode: 'followUp', content: 'QUEUED_FOLLOWUP' }] as QueuedInput[],
          liveState: async () => ({ waitingForUser: false }),
          promoteThenSubmit: async (_id: string, submit: () => Promise<void>) => {
            promoted.push('priority');
            await submit();
          },
        }) as unknown as ConversationService,
    },
    { bindHook: false },
  );

  assert.equal(svc.isHolding('c1'), false);
  assert.equal(svc.shouldPromote('c1'), true, 'pending DM card must promote even with empty activeHolds');

  const conversation = {
    id: 'c1',
    submit: async () => {
      promoted.push('submit');
    },
  } as unknown as Conversation;

  await svc.withDelivery('c1', async () => {
    open = false;
    await svc.submitPriorityInput(conversation, { type: 'input', content: 'ANSWER' } as never);
  });

  assert.deepEqual(promoted, ['priority', 'submit']);
});
