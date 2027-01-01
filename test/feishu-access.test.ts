/**
 * Backend tests for Feishu group access control (`access.ts`, `db/feishu-access.ts`, `routes/feishu-access.ts`).
 * Uses an in-memory DB / temp data dir and fake Feishu transport only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import type { FeishuBindingRecord, FeishuMessageRecord } from '../kernel-plugins/feishu/server/db.js';
import type { FeishuHookContext } from '../kernel-plugins/feishu/server/hooks.js';
import type { FeishuChatInfo, FeishuTransport } from '../kernel-plugins/feishu/server/transport.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-access-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

const { app, platform } = await import('../src/server.js');
const { KernelUploadsService } = await import('../src/kernel/services/uploads-service.js');
const F = await import('../kernel-plugins/feishu/server/db.js');
const { createFeishuSchema } = await import('../kernel-plugins/feishu/server/schema.js');
const { createFeishuSecretStore } = await import('../kernel-plugins/feishu/server/secrets.js');
const { setFeishuAccessMode } = await import('../kernel-plugins/feishu/server/db-access.js');
const { checkBeforeSubmit, FEISHU_GROUP_WARNING_TEXT, GROUP_CHECK_LIMITS, GROUP_CHECK_TTL_MS, isAllowed } = await import('../kernel-plugins/feishu/server/access.js');
const { judgeFeishuMessage } = await import('../kernel-plugins/feishu/server/binding.js');
const { FEISHU_LIMITS } = await import('../kernel-plugins/feishu/server/limits.js');
const { noopLogger } = await import('../kernel-plugins/feishu/server/types.js');

const feishu = platform.kernel.root.get('feishu') as import('../kernel-plugins/feishu/index.js').FeishuPluginService;
const feishuDb = new DatabaseSync(path.join(platform.kernel.storage.dataDir('feishu'), 'feishu.db'));
const secretStore = createFeishuSecretStore(feishuDb, platform.kernel.secrets.scoped('feishu'));
const uploads = new KernelUploadsService();

after(async () => {
  feishuDb.close();
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const OWNER_ID = 'ou_owner_full_secret_1234';
const MEMBER_ID = 'ou_member_full_secret_5678';
const BOT_ID_OPEN = 'ou_bot_full_secret_0000';

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  return db;
}

function bind(db: DatabaseSync, botId: string, chatId = 'oc_1', ownerOpenId = OWNER_ID): FeishuBindingRecord {
  F.insertFeishuBinding(db, {
    botId,
    appId: `cli_${botId.replace(/[^0-9a-f]/gi, '0').padEnd(16, '0').slice(0, 16)}`,
    botOpenId: BOT_ID_OPEN,
    expectedOwnerOpenId: ownerOpenId,
    now: 1,
  });
  F.activateFeishuBinding(db, botId, { openId: ownerOpenId, name: '主人' }, { id: chatId, name: '内部群' }, 1);
  return F.getFeishuBinding(db, botId)!;
}

function messageRow(botId: string, epoch: number, senderOpenId: string, messageId = 'om_1', chatId = 'oc_1'): FeishuMessageRecord {
  return {
    seq: 1,
    botId,
    messageId,
    chatId,
    epoch,
    senderOpenId,
    senderName: '',
    body: '你好',
    status: 'received',
    engine: '',
    gen: 0,
    withdrawnAt: 0,
    submittedAt: 0,
    noticeAt: 0,
    outcome: '',
    replyText: '',
    readyAt: 0,
    partsSent: 0,
    asNewMessage: false,
    attempts: 0,
    ambiguous: false,
    firstSentAt: 0,
    nextAttemptAt: 0,
    error: '',
    imageKeys: [],
    savedImages: [],
    parentId: '',
    createdAt: 10,
  };
}

function makeCtx(
  db: DatabaseSync,
  opts: {
    now?: () => number;
    transport?: () => FeishuTransport | undefined;
    stopping?: () => boolean;
    limits?: Record<string, unknown>;
  } = {},
): FeishuHookContext {
  return {
    db,
    store: { getBot: () => undefined },
    uploads,
    media: { metadata: async () => ({}) },
    log: noopLogger,
    limits: { ...FEISHU_LIMITS, ...opts.limits } as typeof FEISHU_LIMITS,
    now: opts.now ?? (() => 1_000),
    transport: opts.transport ?? (() => undefined),
    stopping: opts.stopping ?? (() => false),
    bindingFor: (row) => {
      const b = F.getFeishuBinding(db, row.botId);
      return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
    },
  };
}

function fakeTransport(chatInfo: (appId: string, chatId: string) => Promise<FeishuChatInfo>): FeishuTransport {
  return {
    chatInfo,
    memberName: async () => '成员',
    send: async () => ({ messageId: 'om_out' }),
    downloadImage: async () => Buffer.alloc(0),
    uploadImage: async () => 'img_1',
  };
}

const newBot = (name: string) => platform.store.createBot({ name, model: { provider: 'fake', modelId: 'fake-1' } } as never).id;

test('isAllowed and judgeFeishuMessage: owner vs everyone, bots rejected, empty open_id rejected, nickname ignored', () => {
  const db = memoryDb();
  const binding = bind(db, 'bot1');

  assert.equal(isAllowed(db, binding, OWNER_ID), true);
  assert.equal(isAllowed(db, binding, MEMBER_ID), false);
  assert.equal(isAllowed(db, binding, ''), false);

  const memberMsg = {
    messageId: 'om_m1',
    chatId: 'oc_1',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: MEMBER_ID,
    mentionedBot: true,
    text: '主人',
    attachments: 0,
    unsupported: false,
  };
  assert.deepEqual(judgeFeishuMessage(binding, memberMsg, (id) => isAllowed(db, binding, id)), {
    kind: 'ignore',
    reason: 'not_allowed',
  });

  // Switch on: human member allowed, owner allowed, bot sender still rejected.
  assert.equal(setFeishuAccessMode(db, binding, 'everyone', 2), true);
  const openBinding = F.getFeishuBinding(db, 'bot1')!;
  assert.equal(isAllowed(db, openBinding, OWNER_ID), true);
  assert.equal(isAllowed(db, openBinding, MEMBER_ID), true);
  assert.equal(isAllowed(db, openBinding, ''), false);
  assert.deepEqual(judgeFeishuMessage(openBinding, memberMsg, (id) => isAllowed(db, openBinding, id)), {
    kind: 'accept',
  });
  assert.deepEqual(
    judgeFeishuMessage(openBinding, { ...memberMsg, senderType: 'app' }, (id) => isAllowed(db, openBinding, id)),
    { kind: 'ignore', reason: 'not_user' },
  );

  // Empty ownerOpenId never treats empty sender as owner.
  const noOwner = { ...openBinding, ownerOpenId: '', accessMode: 'owner' as const };
  assert.equal(isAllowed(db, noOwner, ''), false);
});

test('checkBeforeSubmit: owner bypasses group check; non-owner checks internal group with 10-minute cache and warnings', async () => {
  const db = memoryDb();
  let nowMs = 10_000;
  let calls = 0;
  let result: FeishuChatInfo | 'throw' = { external: false, chatStatus: 'normal', name: '内部群' };

  const transport = fakeTransport(async () => {
    calls += 1;
    if (result === 'throw') throw new Error('network down');
    return result;
  });
  const ctx = makeCtx(db, { now: () => nowMs, transport: () => transport, limits: { groupCheckRetryMs: [1, 1] } });
  const b = bind(db, 'bot2');
  setFeishuAccessMode(db, b, 'everyone', nowMs);
  const binding = F.getFeishuBinding(db, 'bot2')!;

  // Owner never triggers chatInfo.
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, OWNER_ID), binding), 'run');
  assert.equal(calls, 0);

  // First non-owner checks group and caches result.
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 1);

  // Within 10 minutes: cached, no extra chatInfo call.
  nowMs += GROUP_CHECK_TTL_MS - 1;
  result = { external: true, chatStatus: 'normal', name: '外部群' };
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 1);

  // After 10 minutes: re-checks, sees external group, drops non-owner and sets group warning.
  nowMs += 1;
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'drop');
  assert.equal(calls, 2);
  assert.equal(F.getFeishuBinding(db, 'bot2')!.warnings.group, FEISHU_GROUP_WARNING_TEXT.external_group);

  // Owner is still unaffected even when the group became external.
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, OWNER_ID), binding), 'run');
  assert.equal(calls, 2);

  // Unreadable group after cache expiry: the check tries up to 3 times, then answers `unreadable` and updates the
  // warning to chat_unreadable.
  nowMs += GROUP_CHECK_TTL_MS;
  result = 'throw';
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'unreadable');
  assert.equal(calls, 5);
  assert.equal(F.getFeishuBinding(db, 'bot2')!.warnings.group, FEISHU_GROUP_WARNING_TEXT.chat_unreadable);

  // Within 30 seconds, the cached failure avoids hammering Feishu (still answered, never run).
  nowMs += 1_000;
  result = { external: false, chatStatus: 'normal', name: '内部群' };
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'unreadable');
  assert.equal(calls, 5);

  // After 30 seconds, group is internal again: clears warning and lets member run.
  nowMs += GROUP_CHECK_LIMITS.groupCheckFailureTtlMs - 1_000;
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot2', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 6);
  assert.equal(F.getFeishuBinding(db, 'bot2')!.warnings.group, undefined);
});

test('checkBeforeSubmit: missing transport keeps the message for later, and awaits re-check binding & access mode', async () => {
  const db = memoryDb();
  let transport: FeishuTransport | undefined;
  let nowMs = 5_000;
  const ctx = makeCtx(db, { now: () => nowMs, transport: () => transport });
  const b = bind(db, 'bot3');
  setFeishuAccessMode(db, b, 'everyone', nowMs);
  const open = F.getFeishuBinding(db, 'bot3')!;

  // Missing transport: not dropped, no warning and no cache; the intake lane retries the received row.
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot3', open.epoch, MEMBER_ID), open), 'later');
  assert.equal(F.getFeishuBinding(db, 'bot3')!.warnings.group, undefined);

  // Once transport arrives, the check runs and the member's message runs.
  transport = fakeTransport(async () => ({ external: false, chatStatus: 'normal', name: '内部群' }));
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot3', open.epoch, MEMBER_ID), open), 'run');
  assert.equal(F.getFeishuBinding(db, 'bot3')!.warnings.group, undefined);

  // Rebind while chatInfo is in flight: late response neither runs nor writes warning to new binding.
  nowMs += GROUP_CHECK_TTL_MS;
  let resolveChat!: (info: FeishuChatInfo) => void;
  transport = fakeTransport(() => new Promise<FeishuChatInfo>((res) => { resolveChat = res; }));
  const inflightRebind = checkBeforeSubmit(ctx, messageRow('bot3', open.epoch, MEMBER_ID), open);
  F.startFeishuRebind(db, 'bot3', true, nowMs);
  F.activateFeishuBinding(db, 'bot3', { openId: 'ou_new_owner', name: '新主人' }, { id: 'oc_2', name: '新群' }, nowMs + 1);
  resolveChat({ external: true, chatStatus: 'normal', name: '外部' });
  assert.equal(await inflightRebind, 'drop');
  const rebound = F.getFeishuBinding(db, 'bot3')!;
  assert.equal(rebound.accessMode, 'owner');
  assert.deepEqual(rebound.warnings, {});

  // Switch turned off while chatInfo is in flight: drops without writing a group warning.
  nowMs += GROUP_CHECK_TTL_MS;
  setFeishuAccessMode(db, rebound, 'everyone', nowMs);
  const open2 = F.getFeishuBinding(db, 'bot3')!;
  let resolveChat2!: (info: FeishuChatInfo) => void;
  transport = fakeTransport(() => new Promise<FeishuChatInfo>((res) => { resolveChat2 = res; }));
  const inflightClose = checkBeforeSubmit(ctx, messageRow('bot3', open2.epoch, MEMBER_ID), open2);
  setFeishuAccessMode(db, open2, 'owner', nowMs + 1);
  resolveChat2({ external: true, chatStatus: 'normal', name: '外部' });
  assert.equal(await inflightClose, 'drop');
  assert.deepEqual(F.getFeishuBinding(db, 'bot3')!.warnings, {});
});

test('checkBeforeSubmit: a single chatInfo blip is retried in the same check and the member runs', async () => {
  const db = memoryDb();
  let nowMs = 20_000;
  let calls = 0;
  const transport = fakeTransport(async () => {
    calls += 1;
    if (calls === 1) throw new Error('network blip');
    return { external: false, chatStatus: 'normal', name: '内部群' };
  });
  const ctx = makeCtx(db, { now: () => nowMs, transport: () => transport, limits: { groupCheckRetryMs: [1, 1] } });
  const b = bind(db, 'bot7');
  setFeishuAccessMode(db, b, 'everyone', nowMs);
  const binding = F.getFeishuBinding(db, 'bot7')!;

  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot7', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 2, 'second try inside the same check');
  assert.equal(F.getFeishuBinding(db, 'bot7')!.warnings.group, undefined);

  // The confirmed internal group is cached for 10 minutes.
  nowMs += GROUP_CHECK_TTL_MS - 1;
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot7', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 2);
});

test('checkBeforeSubmit: a persistent failure tries 3 times, answers unreadable and caches it for 30 seconds only', async () => {
  const db = memoryDb();
  let nowMs = 30_000;
  let calls = 0;
  let result: FeishuChatInfo | 'throw' = 'throw';
  const transport = fakeTransport(async () => {
    calls += 1;
    if (result === 'throw') throw new Error('network down');
    return result;
  });
  const ctx = makeCtx(db, { now: () => nowMs, transport: () => transport, limits: { groupCheckRetryMs: [1, 1] } });
  const b = bind(db, 'bot8');
  setFeishuAccessMode(db, b, 'everyone', nowMs);
  const binding = F.getFeishuBinding(db, 'bot8')!;

  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot8', binding.epoch, MEMBER_ID), binding), 'unreadable');
  assert.equal(calls, 3, 'three tries in one check');
  assert.equal(F.getFeishuBinding(db, 'bot8')!.warnings.group, FEISHU_GROUP_WARNING_TEXT.chat_unreadable);

  // Within 30 seconds the failure is cached: no further call, still unreadable, even though the group is reachable.
  result = { external: false, chatStatus: 'normal', name: '内部群' };
  nowMs += GROUP_CHECK_LIMITS.groupCheckFailureTtlMs - 1;
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot8', binding.epoch, MEMBER_ID), binding), 'unreadable');
  assert.equal(calls, 3);

  // After 30 seconds the group is checked again, succeeds, clears the warning and the member runs.
  nowMs += 1;
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot8', binding.epoch, MEMBER_ID), binding), 'run');
  assert.equal(calls, 4);
  assert.equal(F.getFeishuBinding(db, 'bot8')!.warnings.group, undefined);
});

test('checkBeforeSubmit: attempts stop when the total time is up; one hanging call does not retry', async () => {
  const db = memoryDb();
  let calls = 0;
  const transport = fakeTransport(() => {
    calls += 1;
    return new Promise<FeishuChatInfo>(() => {});
  });
  const ctx = makeCtx(db, {
    now: () => 40_000,
    transport: () => transport,
    limits: { groupCheckTotalMs: 60, groupCheckRetryMs: [1, 1] },
  });
  const b = bind(db, 'bot9');
  setFeishuAccessMode(db, b, 'everyone', 40_000);
  const binding = F.getFeishuBinding(db, 'bot9')!;

  const started = Date.now();
  assert.equal(await checkBeforeSubmit(ctx, messageRow('bot9', binding.epoch, MEMBER_ID), binding), 'unreadable');
  const elapsed = Date.now() - started;
  assert.equal(calls, 1, 'the hanging call used up the whole time budget');
  assert.ok(elapsed >= 40 && elapsed < 2_000, `took ${elapsed} ms`);
});

test('checkBeforeSubmit: a retry never runs the message after the switch was turned off or the group rebound', async () => {
  for (const how of ['switch-off', 'rebind'] as const) {
    const db = memoryDb();
    const b = bind(db, 'bot10');
    setFeishuAccessMode(db, b, 'everyone', 50_000);
    const binding = F.getFeishuBinding(db, 'bot10')!;
    let calls = 0;
    let fail!: (error: Error) => void;
    const transport = fakeTransport(() => {
      calls += 1;
      return new Promise<FeishuChatInfo>((_, reject) => {
        fail = reject;
      });
    });
    const ctx = makeCtx(db, { now: () => 50_000, transport: () => transport, limits: { groupCheckRetryMs: [1, 1] } });

    const pending = checkBeforeSubmit(ctx, messageRow('bot10', binding.epoch, MEMBER_ID), binding);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls, 1, how);
    if (how === 'switch-off') setFeishuAccessMode(db, binding, 'owner', 50_001);
    else {
      F.startFeishuRebind(db, 'bot10', false, 50_001);
      F.activateFeishuBinding(db, 'bot10', { openId: OWNER_ID, name: '主人' }, { id: 'oc_2', name: '新群' }, 50_002);
    }
    fail(new Error('network blip'));
    assert.equal(await pending, 'drop', how);
    assert.equal(calls, 1, `${how}: no retry after the change`);
    assert.deepEqual(F.getFeishuBinding(db, 'bot10')!.warnings, {}, how);
  }
});

test('setFeishuAccessMode CAS refuses waiting_group, stale epoch, new appId, and unbound rows', () => {
  const db = memoryDb();
  F.insertFeishuBinding(db, { botId: 'bot4', appId: 'cli_0000000000000044', botOpenId: BOT_ID_OPEN, expectedOwnerOpenId: OWNER_ID, now: 1 });
  const waiting = F.getFeishuBinding(db, 'bot4')!;
  assert.equal(setFeishuAccessMode(db, waiting, 'everyone', 2), false);

  F.activateFeishuBinding(db, 'bot4', { openId: OWNER_ID, name: '主人' }, { id: 'oc_1', name: '群' }, 3);
  const old = F.getFeishuBinding(db, 'bot4')!;
  assert.equal(setFeishuAccessMode(db, old, 'everyone', 4), true);

  // Rebind changes owner/epoch and resets accessMode to owner; stale handle cannot flip it back.
  F.startFeishuRebind(db, 'bot4', true, 5);
  F.activateFeishuBinding(db, 'bot4', { openId: 'ou_other', name: '新主人' }, { id: 'oc_2', name: '群2' }, 6);
  assert.equal(F.getFeishuBinding(db, 'bot4')!.accessMode, 'owner');
  assert.equal(setFeishuAccessMode(db, old, 'everyone', 7), false);
  assert.equal(F.getFeishuBinding(db, 'bot4')!.accessMode, 'owner');

  // Unbind + re-scan with new appId: stale handle cannot write.
  const second = F.getFeishuBinding(db, 'bot4')!;
  F.deleteFeishuBot(db, 'bot4');
  assert.equal(setFeishuAccessMode(db, second, 'everyone', 8), false);
  F.insertFeishuBinding(db, { botId: 'bot4', appId: 'cli_0000000000000055', botOpenId: BOT_ID_OPEN, expectedOwnerOpenId: OWNER_ID, now: 9 });
  F.activateFeishuBinding(db, 'bot4', { openId: OWNER_ID, name: '主人' }, { id: 'oc_3', name: '群3' }, 10);
  assert.equal(setFeishuAccessMode(db, second, 'everyone', 11), false);
  assert.equal(F.getFeishuBinding(db, 'bot4')!.accessMode, 'owner');
});

test('onMessage acknowledges without awaiting chatInfo group check', async () => {
  const botId = newBot('FastAck');
  const db = feishuDb;
  const binding = bind(db, botId, 'oc_ack');
  setFeishuAccessMode(db, binding, 'everyone', Date.now());
  let chatChecked = 0;
  let releaseChat!: () => void;
  const chatGate = new Promise<void>((res) => { releaseChat = res; });
  feishu.service.attachTransport(fakeTransport(async () => {
    chatChecked += 1;
    await chatGate;
    return { external: false, chatStatus: 'normal', name: '内部群' };
  }));

  const res = await feishu.service.onMessage(botId, {
    messageId: 'om_fast_1',
    chatId: 'oc_ack',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: MEMBER_ID,
    mentionedBot: true,
    text: '在吗',
    attachments: 0,
    unsupported: false,
  });
  assert.equal(res, 'accepted');
  assert.equal(F.getFeishuMessage(db, botId, 'om_fast_1')?.status, 'received');
  // Release any background intake check before moving on.
  releaseChat();
  assert.ok(chatChecked <= 1);
  feishu.service.attachTransport(undefined);
});

test('PUT /api/p/feishu/bots/:id/access: validation, 409 states, unbind race, owner change reset, and no full open_id', async () => {
  const botId = newBot('AccessRoute');
  const db = feishuDb;
  const responses: string[] = [];
  const call = async (method: string, url: string, body?: string | object) => {
    const res = await app.request(`http://localhost${url}`, {
      method,
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    responses.push(text);
    return { status: res.status, json: JSON.parse(text) };
  };

  // Unbound -> 409.
  assert.equal((await call('PUT', `/api/p/feishu/bots/${botId}/access`, { mode: 'everyone' })).status, 409);

  // Unknown bot -> 404.
  assert.equal((await call('PUT', '/api/p/feishu/bots/nobody/access', { mode: 'everyone' })).status, 404);

  // Waiting group -> 409.
  F.insertFeishuBinding(db, { botId, appId: 'cli_00000000000000a1', botOpenId: BOT_ID_OPEN, expectedOwnerOpenId: OWNER_ID, now: 1 });
  const waitingRes = await call('PUT', `/api/p/feishu/bots/${botId}/access`, { mode: 'everyone' });
  assert.equal(waitingRes.status, 409);
  assert.match(waitingRes.json.error, /先绑定群/);

  // Bind group -> invalid bodies return 400.
  F.activateFeishuBinding(db, botId, { openId: OWNER_ID, name: '甲' }, { id: 'oc_r1', name: '群1' }, 2);
  for (const bad of ['{bad', '', '{}', '[]', 'null', { mode: 'all' }, { mode: true }, { mode: 'everyone', extra: 1 }]) {
    const r = await call('PUT', `/api/p/feishu/bots/${botId}/access`, bad);
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    assert.match(r.json.error, /[\u4e00-\u9fa5]/);
  }

  // Turn ON and OFF.
  const on = await call('PUT', `/api/p/feishu/bots/${botId}/access`, { mode: 'everyone' });
  assert.equal(on.status, 200);
  assert.equal(on.json.binding.accessMode, 'everyone');
  assert.equal(F.getFeishuBinding(db, botId)!.accessMode, 'everyone');

  // When credentials are enabled on this host (and a loader is present), a group warning surfaces via binding.lastError.
  const activeBinding = F.getFeishuBinding(db, botId)!;
  const linkAny = feishu.link as unknown as { loader?: unknown };
  const origLoader = linkAny.loader;
  linkAny.loader = async () => { throw new Error('unused'); };
  try {
    secretStore.write(botId, { appId: activeBinding.appId, appSecret: 'fake-secret', enabledOn: feishu.link.here }, Date.now());
    F.setFeishuWarning(db, activeBinding, 'group', FEISHU_GROUP_WARNING_TEXT.external_group);
    const warnedState = await call('GET', `/api/p/feishu/bots/${botId}`);
    assert.equal(warnedState.json.binding.lastError, FEISHU_GROUP_WARNING_TEXT.external_group);
    F.setFeishuWarning(db, activeBinding, 'group', '');
    const clearedState = await call('GET', `/api/p/feishu/bots/${botId}`);
    assert.equal(clearedState.json.binding.lastError, undefined);
  } finally {
    linkAny.loader = origLoader;
  }

  // Change owner resets access mode to owner (while waiting and after re-activating).
  const rebind = await call('POST', `/api/p/feishu/bots/${botId}/rebind`, { changeOwner: true });
  assert.equal(rebind.status, 200);
  assert.equal(F.getFeishuBinding(db, botId)!.accessMode, 'owner');
  F.activateFeishuBinding(db, botId, { openId: 'ou_new_full_secret_9999', name: '乙' }, { id: 'oc_r2', name: '群2' }, 3);
  const afterRebind = await call('GET', `/api/p/feishu/bots/${botId}`);
  assert.equal(afterRebind.json.binding.accessMode, 'owner');

  // Unbind in progress -> 409 and nothing written.
  const origBusy = feishu.link.busy.bind(feishu.link);
  (feishu.link as { busy: (id: string) => boolean }).busy = (id: string) => id === botId;
  try {
    const busyRes = await call('PUT', `/api/p/feishu/bots/${botId}/access`, { mode: 'everyone' });
    assert.equal(busyRes.status, 409);
    assert.equal(F.getFeishuBinding(db, botId)!.accessMode, 'owner');
  } finally {
    (feishu.link as { busy: (id: string) => boolean }).busy = origBusy;
  }

  // Unbound while request body is being parsed -> 409 and row stays gone.
  const res = await app.request(`http://localhost/api/p/feishu/bots/${botId}/access`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        setTimeout(() => {
          F.deleteFeishuBot(db, botId);
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ mode: 'everyone' })));
          controller.close();
        }, 10);
      },
    }),
    // @ts-expect-error duplex is required by undici for streamed request bodies
    duplex: 'half',
  });
  const lateText = await res.text();
  responses.push(lateText);
  assert.equal(res.status, 409);
  assert.equal(F.getFeishuBinding(db, botId), undefined);

  // No response may leak any full open_id.
  const all = responses.join('\n');
  for (const id of [OWNER_ID, MEMBER_ID, BOT_ID_OPEN, 'ou_new_full_secret_9999']) {
    assert.equal(all.includes(id), false, `response leaked ${id}`);
  }
});
