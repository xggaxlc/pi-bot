import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LiveDoc,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type Harness,
  type SubmissionRecord,
} from '@earendil-works/pi-durable';
import { getApproval, createApproval } from '../src/db/approvals.js';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../src/kernel/host/module-hooks.js';
import {
  activateFeishuBinding,
  getFeishuMessage,
  insertFeishuBinding,
  insertFeishuMessage,
  startFeishuRebind,
  updateFeishuMessage,
  type FeishuBindingStatus,
  type FeishuEngine,
  type FeishuMessageStatus,
} from '../kernel-plugins/feishu/server/db.js';
import { createFeishuSchema } from '../kernel-plugins/feishu/server/schema.js';
import { migrateBotDb } from '../src/db/schema.js';
import { AppThread } from '../src/domain/docs.js';
import { conversationIdOf } from '../src/domain/conversation-id.js';
import { feishuRequestId } from '../kernel-plugins/feishu/server/request-id.js';
import { h, importWeb, renderUi } from './helpers/web.js';

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));
const { feishuDisplayName } = await import('../kernel-plugins/feishu/server/prompt.js');
const { requesterOf } = await import('../kernel-plugins/feishu/server/requester.js');
type FeishuRequesterDeps = import('../kernel-plugins/feishu/server/requester.js').FeishuRequesterDeps;

const BOT_ID = 'bot-requester';
const CHAT_ID = 'oc_requester';
const OWNER_ID = 'ou_owner';
const MEMBER_ID = 'ou_member';
const CONVERSATION_ID = conversationIdOf('7');

type SeedOptions = {
  senderOpenId?: string;
  senderName?: string;
  ownerOpenId?: string;
  bindingStatus?: FeishuBindingStatus;
  engine?: FeishuEngine;
  status?: FeishuMessageStatus;
  withdrawnAt?: number;
  epoch?: number;
  bindingEpoch?: number;
  chatId?: string;
  bindingChatId?: string;
};

function seed(options: SeedOptions = {}) {
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  const ownerOpenId = options.ownerOpenId ?? OWNER_ID;
  const bindingChatId = options.bindingChatId ?? CHAT_ID;
  insertFeishuBinding(db, {
    botId: BOT_ID,
    appId: 'cli_requester',
    botOpenId: 'ou_bot',
    expectedOwnerOpenId: ownerOpenId,
    now: 1,
  });
  const activated = activateFeishuBinding(
    db,
    BOT_ID,
    { openId: ownerOpenId, name: 'Owner' },
    { id: bindingChatId, name: 'Group' },
    2,
  );
  assert.equal(activated.kind, 'bound');
  const bindingEpoch = options.bindingEpoch ?? activated.epoch;
  const messageId = 'om_requester';
  const chatId = options.chatId ?? CHAT_ID;
  const epoch = options.epoch ?? activated.epoch;
  const status = options.status ?? 'submitted';
  const engine = options.engine ?? 'native';
  insertFeishuMessage(db, {
    botId: BOT_ID,
    messageId,
    chatId,
    epoch,
    senderOpenId: options.senderOpenId ?? ownerOpenId,
    body: 'run',
    now: 3,
  });
  assert.equal(
    updateFeishuMessage(
      db,
      { botId: BOT_ID, messageId },
      { status: 'received' },
      {
        status,
        engine,
        senderName: options.senderName ?? '',
        withdrawnAt: options.withdrawnAt ?? 0,
      },
    ),
    true,
  );
  if (options.bindingStatus && options.bindingStatus !== 'active') {
    db.prepare('UPDATE feishu_bindings SET status = ? WHERE bot_id = ?').run(options.bindingStatus, BOT_ID);
  }
  if (bindingEpoch !== activated.epoch) {
    db.prepare('UPDATE feishu_bindings SET epoch = ? WHERE bot_id = ?').run(bindingEpoch, BOT_ID);
  }
  const row = getFeishuMessage(db, BOT_ID, messageId);
  assert.ok(row);
  return { db, row, requestId: feishuRequestId(row) };
}

function entry(id: number, kind: string, extra: Record<string, unknown> = {}): EntryRecord {
  return {
    id: Number(id) as EntryId,
    conversationId: CONVERSATION_ID,
    kind,
    ...extra,
  } as EntryRecord;
}

type FakeOptions = {
  entries?: EntryRecord[];
  live?: unknown;
  inspected?: unknown[];
  submission?: Partial<SubmissionRecord>;
  acp?: boolean;
  thread?: unknown;
};

function fakeHarness(options: FakeOptions) {
  const queries: unknown[] = [];
  const conversation = {
    id: CONVERSATION_ID,
    entries: async (query: Record<string, unknown>, limit = 100) => {
      queries.push(query);
      let items = [...(options.entries ?? [])];
      if (typeof query.minEntryId === 'number') {
        items = items.filter((item) => Number(item.id) >= Number(query.minEntryId));
      }
      if (typeof query.maxEntryId === 'number') {
        items = items.filter((item) => Number(item.id) <= Number(query.maxEntryId));
      }
      if (query.order === 'descending') items.reverse();
      return { items: items.slice(0, limit), next: undefined };
    },
    commit: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> =>
      await run({
        submissionByRequest: async () => options.submission,
      }),
  } as unknown as Conversation;
  const harness = {
    snapshot: async (type: unknown) => {
      if (type === AppThread) {
        return options.thread ?? { botId: BOT_ID, kind: 'dm', taskId: '' };
      }
      if (type === LiveDoc) return options.live;
      return undefined;
    },
    conversation: async (id: unknown) => (id === CONVERSATION_ID ? conversation : undefined),
    inspect: async () => ({
      scheduling: 'paused',
      tasks: [],
      submissions: options.inspected ?? [],
    }),
  } as unknown as Harness;
  return { harness, queries };
}

function nativeEntries(messageId: string): EntryRecord[] {
  return [
    entry(10, 'app.feishu-message', { data: { messageId } }),
    entry(11, 'assistant', {
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-native', input: { command: 'x' } }],
        },
      ],
    }),
  ];
}

function nativeRequest(
  seeded: ReturnType<typeof seed>,
  options: {
    callId?: string;
    inputRequestId?: string;
    inputs?: string[];
    inspected?: unknown[];
    entries?: EntryRecord[];
    live?: unknown;
    thread?: unknown;
  } = {},
) {
  const live = options.live === undefined ? { run: { inputs: options.inputs ?? ['input-1'], turns: 1 } } : options.live;
  const harness = fakeHarness({
    live,
    entries: options.entries ?? nativeEntries(seeded.row.messageId),
    inspected:
      options.inspected === undefined
        ? [
            {
              id: 'input-1',
              type: 'input',
              status: 'placed',
              requestId: options.inputRequestId ?? seeded.requestId,
            },
          ]
        : options.inspected,
    thread: options.thread,
  });
  const inspectSubmission: FeishuRequesterDeps['inspectSubmission'] = async (convId, requestId) => {
    const conversation = await harness.harness.conversation(conversationIdOf(convId), undefined as never);
    if (!conversation) return undefined;
    const rec = await conversation.commit(async (tx) => tx.submissionByRequest(requestId));
    return { conversation, rec };
  };
  const deps: FeishuRequesterDeps = {
    db: seeded.db,
    harness: () => harness.harness,
    hasActiveAcpRun: () => false,
    inspectSubmission,
  };
  return requesterOf(deps, {
    conversationId: String(CONVERSATION_ID),
    ...(options.callId === undefined ? { callId: 'call-native' } : { callId: options.callId }),
  });
}

function acpEntries(messageId: string): EntryRecord[] {
  return [
    entry(10, 'app.feishu-message', { data: { messageId } }),
    entry(11, 'app.acp-tool', { data: { title: 'bash' } }),
  ];
}

function acpRequest(
  seeded: ReturnType<typeof seed>,
  options: {
    entries?: EntryRecord[];
    submission?: Partial<SubmissionRecord>;
    live?: unknown;
    thread?: unknown;
    active?: boolean;
    onFirstQuery?: () => void;
  } = {},
) {
  let first = true;
  const harness = fakeHarness({
    live: options.live,
    entries: options.entries ?? acpEntries(seeded.row.messageId),
    submission: options.submission ?? { type: 'write', status: 'done', entry: 10 as EntryId },
    thread: options.thread,
  });
  const originalEntries = harness.harness.conversation;
  harness.harness.conversation = async (id, context) => {
    const conversation = await originalEntries(id, context);
    if (!conversation) return undefined;
    const original = conversation.entries;
    conversation.entries = async (query, limit, cursor, ctx) => {
      if (first) {
        first = false;
        options.onFirstQuery?.();
      }
      return await original(query, limit, cursor, ctx);
    };
    return conversation;
  };
  const inspectSubmission: FeishuRequesterDeps['inspectSubmission'] = async (convId, requestId) => {
    const conversation = await harness.harness.conversation(conversationIdOf(convId), undefined as never);
    if (!conversation) return undefined;
    const rec = await conversation.commit(async (tx) => tx.submissionByRequest(requestId));
    return { conversation, rec };
  };
  const deps: FeishuRequesterDeps = {
    db: seeded.db,
    harness: () => harness.harness,
    hasActiveAcpRun: () => options.active ?? true,
    inspectSubmission,
  };
  return requesterOf(deps, { conversationId: String(CONVERSATION_ID) });
}

test('native: owner and member names are sanitized; web and uncertain starts stay hidden', async () => {
  const owner = seed({ senderOpenId: OWNER_ID, senderName: '  甲\u0000「别名」  ' });
  assert.deepEqual(await nativeRequest(owner), {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: feishuDisplayName(owner.row.senderName, '主人'),
    role: 'owner',
  });
  owner.db.close();

  const member = seed({ senderOpenId: MEMBER_ID, senderName: '  乙  ' });
  assert.deepEqual(await nativeRequest(member), {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: '乙',
    role: 'member',
  });
  member.db.close();

  const sameName = seed({ senderOpenId: MEMBER_ID, senderName: '甲' });
  assert.equal((await nativeRequest(sameName))?.role, 'member');
  sameName.db.close();

  const blankOwner = seed({ senderName: '' });
  assert.equal((await nativeRequest(blankOwner))?.name, '主人');
  blankOwner.db.close();

  const blankMember = seed({ senderOpenId: MEMBER_ID, senderName: '' });
  assert.equal((await nativeRequest(blankMember))?.name, '成员');
  blankMember.db.close();

  const web = seed();
  assert.equal(await nativeRequest(web, { inputRequestId: 'web:req-1' }), null);
  assert.equal(await nativeRequest(web, { callId: '' }), null);
  web.db.close();
});

test('native: only the exact placed input and tool call can establish a requester', async () => {
  const seeded = seed();
  const wrongEntry = nativeEntries(seeded.row.messageId);
  wrongEntry[0] = entry(10, 'app.chat', { data: { messageId: seeded.row.messageId } });
  assert.equal(await nativeRequest(seeded, { entries: wrongEntry }), null);

  const noCall = nativeEntries(seeded.row.messageId).slice(0, 1);
  assert.equal(await nativeRequest(seeded, { entries: noCall }), null);
  assert.equal(await nativeRequest(seeded, { callId: 'another-call' }), null);
  const olderCall = [
    entry(9, 'assistant', {
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-native', input: { command: 'old' } }],
        },
      ],
    }),
    ...nativeEntries(seeded.row.messageId).slice(0, 1),
  ];
  assert.equal(await nativeRequest(seeded, { entries: olderCall }), null);
  assert.equal(
    await nativeRequest(seeded, {
      inspected: [
        { id: 'input-1', type: 'input', status: 'placed', requestId: seeded.requestId },
        { id: 'input-1', type: 'input', status: 'placed', requestId: seeded.requestId },
      ],
    }),
    null,
  );
  assert.equal(await nativeRequest(seeded, { live: null }), null);
  assert.equal(await nativeRequest(seeded, { inputs: ['input-1', 'input-2'] }), null);
  assert.equal(
    await nativeRequest(seeded, {
      live: { run: { inputs: ['input-1'], afterRun: { tasks: ['task-1'] } } },
    }),
    null,
  );
  for (const thread of [
    { botId: BOT_ID, kind: 'task', taskId: '' },
    { botId: BOT_ID, kind: 'task', taskId: 'work-1' },
    { botId: BOT_ID, kind: 'task', taskId: 'subagent:1' },
    { botId: BOT_ID, kind: 'task', taskId: 'swc:swarm-1' },
    { botId: BOT_ID, kind: 'dm', taskId: 'work-1' },
  ]) {
    assert.equal(await nativeRequest(seeded, { thread }), null, JSON.stringify(thread));
  }
  seeded.db.close();
});

test('native: stale rows and a binding change during the scan fail closed', async () => {
  for (const options of [
    { status: 'ready' as const },
    { withdrawnAt: 99 },
    { engine: 'acp' as const },
    { epoch: 2 },
    { bindingEpoch: 2 },
    { chatId: 'oc_other' },
    { bindingStatus: 'waiting_group' as const },
  ]) {
    const seeded = seed(options);
    assert.equal(await nativeRequest(seeded), null, JSON.stringify(options));
    seeded.db.close();
  }

  const rebound = seed();
  const entries = nativeEntries(rebound.row.messageId);
  const harness = fakeHarness({
    live: { run: { inputs: ['input-1'], turns: 1 } },
    entries,
    inspected: [{ id: 'input-1', type: 'input', status: 'placed', requestId: rebound.requestId }],
  });
  const originalConversation = harness.harness.conversation;
  harness.harness.conversation = async (id, context) => {
    const conversation = await originalConversation(id, context);
    if (!conversation) return undefined;
    const original = conversation.entries;
    let first = true;
    conversation.entries = async (query, limit, cursor, ctx) => {
      const page = await original(query, limit, cursor, ctx);
      if (first) {
        first = false;
        startFeishuRebind(rebound.db, BOT_ID, false, 4);
      }
      return page;
    };
    return conversation;
  };
  assert.equal(
    await requesterOf(
      {
        db: rebound.db,
        harness: () => harness.harness,
        hasActiveAcpRun: () => false,
        inspectSubmission: async () => undefined,
      },
      { conversationId: String(CONVERSATION_ID), callId: 'call-native' },
    ),
    null,
  );
  rebound.db.close();
});

test('acp: owner and member resolve from the active turn; other inputs and terminal records stay hidden', async () => {
  const owner = seed({ engine: 'acp' });
  assert.deepEqual(await acpRequest(owner), {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: '主人',
    role: 'owner',
  });
  assert.equal(await acpRequest(owner, { active: false }), null);

  const member = seed({ engine: 'acp', senderOpenId: MEMBER_ID, senderName: '乙' });
  assert.deepEqual(await acpRequest(member), {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: '乙',
    role: 'member',
  });

  const webBefore = [
    ...acpEntries(owner.row.messageId),
    entry(12, 'app.chat', { data: { text: 'web' } }),
  ];
  assert.equal(await acpRequest(owner, { entries: webBefore }), null);

  const unknownBefore = [
    ...acpEntries(owner.row.messageId),
    entry(12, 'app.unknown-output'),
  ];
  assert.equal(await acpRequest(owner, { entries: unknownBefore }), null);

  const terminalBefore = [
    ...acpEntries(owner.row.messageId),
    entry(12, 'app.acp-reply', { data: { text: 'done', stopReason: 'end_turn' } }),
  ];
  assert.equal(await acpRequest(owner, { entries: terminalBefore }), null);

  const allowedOutputs = [
    ...acpEntries(owner.row.messageId),
    entry(12, 'app.acp-reply', { data: { text: 'partial' } }),
    entry(13, 'app.note', { data: { text: 'notice' } }),
  ];
  assert.equal((await acpRequest(owner, { entries: allowedOutputs }))?.name, '主人');
  assert.equal(
    await acpRequest(owner, {
      entries: acpEntries(owner.row.messageId),
      submission: { type: 'write', status: 'done', entry: 99 as EntryId },
    }),
    null,
  );
  assert.equal(
    await acpRequest(owner, {
      entries: acpEntries(owner.row.messageId),
      submission: { type: 'input', status: 'done', entry: 10 as EntryId },
    }),
    null,
  );
  owner.db.close();
  member.db.close();
});

test('acp: binding revalidated after the transcript scan is required', async () => {
  const seeded = seed({ engine: 'acp' });
  assert.equal(
    await acpRequest(seeded, {
      onFirstQuery: () => startFeishuRebind(seeded.db, BOT_ID, false, 4),
    }),
    null,
  );
  seeded.db.close();
});

test('requester lookup fails closed for invalid conversations, missing threads and harness errors', async () => {
  const seeded = seed();
  const harness = fakeHarness({
    live: { run: { inputs: ['input-1'], turns: 1 } },
    entries: nativeEntries(seeded.row.messageId),
    inspected: [{ id: 'input-1', type: 'input', status: 'placed', requestId: seeded.requestId }],
  });
  const deps: FeishuRequesterDeps = {
    db: seeded.db,
    harness: () => harness.harness,
    hasActiveAcpRun: () => false,
    inspectSubmission: async () => undefined,
  };
  assert.equal(await requesterOf(deps, { conversationId: 'not-a-number', callId: 'call-native' }), null);
  assert.equal(await requesterOf(deps, { conversationId: '0', callId: 'call-native' }), null);
  assert.equal(
    await requesterOf({ ...deps, harness: () => ({}) as Harness }, { conversationId: String(CONVERSATION_ID) }),
    null,
  );
  seeded.db.close();
});

test('older approval rows remain readable, with unknown requested_by data ignored', () => {
  const db = new DatabaseSync(':memory:');
  migrateBotDb(db);
  db.exec('ALTER TABLE approvals DROP COLUMN requested_by');
  db.prepare(
    `INSERT INTO approvals
       (id, bot_id, conversation_id, task_id, call_id, tool, capability, args, args_hash,
        reason, status, remember, created_at)
     VALUES ('legacy', ?, ?, NULL, NULL, 'bash', 'shell', '{"command":"x"}', '', '', 'pending', 0, 1)`,
  ).run(BOT_ID, String(CONVERSATION_ID));
  migrateBotDb(db);
  assert.equal(getApproval(db, 'legacy')!.requestedBy, undefined);

  const base = {
    botId: BOT_ID,
    conversationId: String(CONVERSATION_ID),
    taskId: null,
    tool: 'bash',
    capability: 'shell',
    args: { command: 'x' },
    reason: '',
    status: 'pending' as const,
    createdAt: 1,
  };
  createApproval(db, {
    ...base,
    id: 'named',
    requestedBy: { source: 'feishu', sourceLabel: '飞书群', name: '甲', role: 'owner' },
  });
  assert.deepEqual(getApproval(db, 'named')!.requestedBy, {
    source: 'feishu',
    sourceLabel: '飞书群',
    name: '甲',
    role: 'owner',
  });
  db.prepare("UPDATE approvals SET requested_by = '{\"source\":\"other\"}' WHERE id = 'legacy'").run();
  assert.equal(getApproval(db, 'legacy')!.requestedBy, undefined);
  db.close();
});

const { SafetyApprovalCard } = await importWeb<{ SafetyApprovalCard: any }>(
  'features/board/SafetyApprovalCard',
);
const i18n = await importWeb<{
  setLocalePreference: (locale: string) => void;
}>('lib/i18n');

const CARD_APPROVAL = {
  id: 'ap-requester',
  botId: 'bot-requester',
  tool: 'bash',
  args: { command: 'ls' },
  reason: '',
  createdAt: 1_800_000_000_000,
};

test('approval card shows sanitized Feishu requester copy in all three locales', async () => {
  try {
    i18n.setLocalePreference('zh-Hans');
    const owner = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...CARD_APPROVAL,
          requestedBy: { source: 'feishu', sourceLabel: '飞书群', name: '甲', role: 'owner' },
        },
        botName: '豆见',
        onDecide: async () => {},
      }),
    );
    assert.match(owner, /由主人在 飞书群 的消息触发/);
    assert.match(owner, /允许/);
    assert.match(owner, /拒绝/);

    const member = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...CARD_APPROVAL,
          requestedBy: { source: 'feishu', sourceLabel: '飞书群', name: '<img src=x onerror=alert(1)>', role: 'member' },
        },
        botName: '豆见',
        onDecide: async () => {},
      }),
    );
    assert.match(member, /由 飞书群 成员 &lt;img src=x onerror=alert\(1\)&gt; 的消息触发/);
    assert.equal(member.includes('<img src=x'), false);

    i18n.setLocalePreference('zh-Hant');
    const traditional = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...CARD_APPROVAL,
          requestedBy: { source: 'feishu', sourceLabel: '飛書群', name: '乙', role: 'member' },
        },
        botName: '豆见',
        onDecide: async () => {},
      }),
    );
    assert.match(traditional, /由 飛書群 成員 乙 的訊息觸發/);

    i18n.setLocalePreference('en');
    const english = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...CARD_APPROVAL,
          requestedBy: { source: 'feishu', sourceLabel: 'Feishu', name: 'Bob', role: 'member' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(english, /Triggered by Feishu member Bob/);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('approval card hides requesters for web records and invalid roles', async () => {
  i18n.setLocalePreference('zh-Hans');
  for (const requestedBy of [
    undefined,
    null,
    { source: 'web', name: '甲', role: 'owner' },
    { source: 'feishu', name: '甲', role: 'admin' },
  ]) {
    const html = await renderUi(
      h(SafetyApprovalCard, {
        approval: { ...CARD_APPROVAL, requestedBy },
        botName: '豆见',
        onDecide: async () => {},
      }),
    );
    assert.doesNotMatch(html, /触发|Triggered/);
  }
});

