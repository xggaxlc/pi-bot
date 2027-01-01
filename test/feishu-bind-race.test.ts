/**
 * Regression tests for #1020: concurrent owner @-mentions while waiting to bind.
 * Uses an in-memory DB and fake transport; never contacts real Feishu.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../src/kernel/host/module-hooks.js';
import {
  activateFeishuBinding,
  deleteFeishuBot,
  getFeishuMessage,
  insertFeishuBinding,
  listFeishuMessages,
  startFeishuRebind,
  suspendFeishuBinding,
} from '../kernel-plugins/feishu/server/db.js';
import { createFeishuSchema } from '../kernel-plugins/feishu/server/schema.js';
import type { FeishuInboundMessage, FeishuOutgoing, FeishuTransport } from '../kernel-plugins/feishu/server/transport.js';

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));
const { FeishuService } = await import('../kernel-plugins/feishu/server/service.js');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function msg(messageId: string, chatId: string, senderOpenId: string, text: string): FeishuInboundMessage {
  return {
    messageId,
    chatId,
    chatType: 'group',
    senderType: 'user',
    senderOpenId,
    mentionedBot: true,
    text,
    attachments: 0,
    unsupported: false,
  };
}

function makeWorld(options: {
  chatInfo?: FeishuTransport['chatInfo'];
  memberName?: FeishuTransport['memberName'];
  hasBot?: boolean;
  onEnsureDmThread?: () => void;
} = {}) {
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  insertFeishuBinding(db, {
    botId: 'b1',
    appId: 'cli_1',
    botOpenId: 'ou_bot',
    expectedOwnerOpenId: 'ou_owner',
    now: 1_000,
  });
  const sent: FeishuOutgoing[] = [];
  const unused = () => {
    throw new Error('not used');
  };
  const service = new FeishuService({
    db,
    store: { getBot: (id) => (options.hasBot ? ({ id, name: id } as never) : undefined) },
    uploads: {
      storeInboundAttachments: unused,
      buildNativeContent: unused,
      trashBotUploads: unused,
      uploadPath: unused,
      uploadUrl: unused,
      listBotUploads: unused,
      detectImageMime: unused,
      readOutboundFile: unused,
    },
    media: { metadata: unused },
    ensureDmThread: async () => {
      options.onEnsureDmThread?.();
      throw new Error('stop after kick');
    },
    subscribe: unused,
    refreshBeforeDispatch: unused,
    submitNativeInput: unused,
    enqueuePersistedAcpWake: unused,
    hasPersistedAcpWake: unused,
    inspectSubmission: unused,
    readNativeOutcome: unused,
    readAcpTurn: unused,
    abortSubmission: unused,
    parkedOnApprovalSince: unused,
    hasActiveAcpRun: () => false,
    isRecovering: () => false,
    resetThread: unused,
    now: () => 2_000,
  });
  const transport: FeishuTransport = {
    chatInfo: options.chatInfo ?? (async (appId, chatId) => ({ name: `${appId}:${chatId}`, external: false, chatStatus: 'normal' })),
    memberName: options.memberName ?? (async () => 'Owner'),
    send: async (out) => {
      sent.push(out);
      return { messageId: `om_out_${sent.length}` };
    },
    downloadImage: unused,
    uploadImage: unused,
  };
  service.attachTransport(transport);
  return { db, service, sent, close: async () => { await service.stop(); db.close(); } };
}

test('two concurrent owner messages in the same group while waiting: both stored once, first binds', async (t) => {
  const gates = [deferred<void>(), deferred<void>()];
  let calls = 0;
  let kicks = 0;
  const w = makeWorld({
    hasBot: true,
    onEnsureDmThread: () => {
      kicks += 1;
    },
    chatInfo: async (_appId, chatId) => {
      const idx = calls++;
      await gates[idx]?.promise;
      return { name: `group-${chatId}`, external: false, chatStatus: 'normal' };
    },
  });
  t.after(w.close);

  const p1 = w.service.onMessage('b1', msg('om_1', 'oc_1', 'ou_owner', 'first'));
  const p2 = w.service.onMessage('b1', msg('om_2', 'oc_1', 'ou_owner', 'second'));
  await flush();
  assert.equal(calls, 2);

  gates[0]!.resolve();
  assert.equal(await p1, 'bound');
  gates[1]!.resolve();
  assert.equal(await p2, 'accepted');

  const rows = listFeishuMessages(w.db, 'b1', ['received', 'submitted', 'ready', 'sent']);
  assert.deepEqual(rows.map((r) => [r.messageId, r.chatId, r.epoch, r.body, r.outcome]), [
    ['om_1', 'oc_1', 1, 'first', ''],
    ['om_2', 'oc_1', 1, 'second', ''],
  ]);
  await flush();
  assert.ok(kicks >= 1, 'service kicked after storing recovered message');
});

test('two concurrent bare @ mentions: first gets bound preset, second gets empty preset (not bound)', async (t) => {
  const gates = [deferred<void>(), deferred<void>()];
  let calls = 0;
  const w = makeWorld({
    hasBot: true,
    chatInfo: async (_appId, chatId) => {
      const idx = calls++;
      await gates[idx]?.promise;
      return { name: `group-${chatId}`, external: false, chatStatus: 'normal' };
    },
  });
  t.after(w.close);

  const p1 = w.service.onMessage('b1', msg('om_b1', 'oc_1', 'ou_owner', ''));
  const p2 = w.service.onMessage('b1', msg('om_b2', 'oc_1', 'ou_owner', ''));
  await flush();
  gates[0]!.resolve();
  assert.equal(await p1, 'bound');
  gates[1]!.resolve();
  assert.equal(await p2, 'accepted');

  assert.equal(getFeishuMessage(w.db, 'b1', 'om_b1')?.outcome, 'bound');
  assert.equal(getFeishuMessage(w.db, 'b1', 'om_b2')?.outcome, 'empty');
  assert.equal(getFeishuMessage(w.db, 'b1', 'om_b2')?.epoch, 1);
  await flush();
  assert.deepEqual(
    w.sent.map((m) => m.replyTo),
    ['om_b1', 'om_b2'],
  );
});

test('memberName lost path: second owner message held at memberName is re-judged and accepted', async (t) => {
  const nameGate = deferred<string>();
  let nameCalls = 0;
  const w = makeWorld({
    memberName: async () => {
      nameCalls += 1;
      return nameCalls === 2 ? await nameGate.promise : 'Owner';
    },
  });
  t.after(w.close);

  const p1 = w.service.onMessage('b1', msg('om_n1', 'oc_1', 'ou_owner', ''));
  const p2 = w.service.onMessage('b1', msg('om_n2', 'oc_1', 'ou_owner', ''));
  assert.equal(await p1, 'bound');
  nameGate.resolve('Owner');
  assert.equal(await p2, 'accepted');

  assert.equal(getFeishuMessage(w.db, 'b1', 'om_n1')?.outcome, 'bound');
  assert.equal(getFeishuMessage(w.db, 'b1', 'om_n2')?.outcome, 'empty');
});

test('same messageId delivered concurrently twice: stored once, second returns duplicate', async (t) => {
  const gates = [deferred<void>(), deferred<void>()];
  let calls = 0;
  const w = makeWorld({
    chatInfo: async (_appId, chatId) => {
      const idx = calls++;
      await gates[idx]?.promise;
      return { name: `group-${chatId}`, external: false, chatStatus: 'normal' };
    },
  });
  t.after(w.close);

  const p1 = w.service.onMessage('b1', msg('om_dup', 'oc_1', 'ou_owner', 'hello'));
  const p2 = w.service.onMessage('b1', msg('om_dup', 'oc_1', 'ou_owner', 'hello'));
  await flush();
  gates[0]!.resolve();
  assert.equal(await p1, 'bound');
  gates[1]!.resolve();
  assert.equal(await p2, 'duplicate');

  const rows = listFeishuMessages(w.db, 'b1', ['received', 'submitted', 'ready', 'sent']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.messageId, 'om_dup');
});

test('second message from another group is still lost and not stored', async (t) => {
  const gates = [deferred<void>(), deferred<void>()];
  let calls = 0;
  const w = makeWorld({
    chatInfo: async (_appId, chatId) => {
      const idx = calls++;
      await gates[idx]?.promise;
      return { name: `group-${chatId}`, external: false, chatStatus: 'normal' };
    },
  });
  t.after(w.close);

  const p1 = w.service.onMessage('b1', msg('om_g1', 'oc_1', 'ou_owner', 'first'));
  const p2 = w.service.onMessage('b1', msg('om_g2', 'oc_2', 'ou_owner', 'other group'));
  await flush();
  gates[0]!.resolve();
  assert.equal(await p1, 'bound');
  gates[1]!.resolve();
  assert.equal(await p2, 'lost');

  assert.ok(getFeishuMessage(w.db, 'b1', 'om_g1'));
  assert.equal(getFeishuMessage(w.db, 'b1', 'om_g2'), undefined);
});

for (const scenario of ['rebind_other_group', 'owner_changed', 'owner_changed_everyone', 'app_changed', 'unbound', 'suspended'] as const) {
  test(`binding changed while waiting (${scenario}): old message stays lost`, async (t) => {
    const gate = deferred<void>();
    const w = makeWorld({
      chatInfo: async () => {
        await gate.promise;
        return { name: 'group', external: false, chatStatus: 'normal' };
      },
    });
    t.after(w.close);

    const pending = w.service.onMessage('b1', msg('om_old', 'oc_1', 'ou_owner', 'stale'));
    await flush();

    if (scenario === 'rebind_other_group') {
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_owner', name: 'O' }, { id: 'oc_1', name: 'G1' }, 2_000);
      startFeishuRebind(w.db, 'b1', false, 2_001);
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_owner', name: 'O' }, { id: 'oc_2', name: 'G2' }, 2_002);
    } else if (scenario === 'owner_changed') {
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_other', name: 'Other' }, { id: 'oc_1', name: 'G1' }, 2_000);
    } else if (scenario === 'owner_changed_everyone') {
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_other', name: 'Other' }, { id: 'oc_1', name: 'G1' }, 2_000);
      w.db.prepare("UPDATE feishu_bindings SET access_mode = 'everyone' WHERE bot_id = ?").run('b1');
    } else if (scenario === 'app_changed') {
      deleteFeishuBot(w.db, 'b1');
      insertFeishuBinding(w.db, { botId: 'b1', appId: 'cli_2', botOpenId: 'ou_bot2', expectedOwnerOpenId: 'ou_owner', now: 2_000 });
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_owner', name: 'O' }, { id: 'oc_1', name: 'G1' }, 2_001);
    } else if (scenario === 'unbound') {
      deleteFeishuBot(w.db, 'b1');
    } else {
      activateFeishuBinding(w.db, 'b1', { openId: 'ou_owner', name: 'O' }, { id: 'oc_1', name: 'G1' }, 2_000);
      suspendFeishuBinding(w.db, 'b1', 'oc_1', 'removed', 2_001);
    }

    gate.resolve();
    assert.equal(await pending, 'lost');
    assert.equal(getFeishuMessage(w.db, 'b1', 'om_old'), undefined);
  });
}
