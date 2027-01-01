/**
 * Unit and integration tests for Feishu proactive group sending (`feishu_send`, `outbox.ts`, `db-outbox.ts`).
 * Uses only a fake transport; never contacts real Feishu.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import sharp from 'sharp';
import { botHome, PATHS } from '../src/config.js';
import { KernelAcpService } from '../src/kernel/services/acp-registry.js';
import { KernelMediaService } from '../src/kernel/services/media-service.js';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../src/kernel/host/module-hooks.js';
import { KernelUploadsService } from '../src/kernel/services/uploads-service.js';
import { AcpPlatformBridge } from '../src/runtime/acp-platform-bridge/bridge.js';
import { dispatchBridgeTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/index.js';
import { allowedToolsForKind } from '../src/runtime/acp-platform-bridge/formatting.js';

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));

const {
  activateFeishuBinding,
  deleteFeishuBot,
  getFeishuBinding,
  insertFeishuBinding,
  resetFeishuSendingOnBoot,
  startFeishuRebind,
  suspendFeishuBinding,
} = await import('../kernel-plugins/feishu/server/db.js');
const { createFeishuSchema } = await import('../kernel-plugins/feishu/server/schema.js');
const { claimFeishuOutbox, countRecentFeishuOutbox, getFeishuOutbox, updateFeishuOutbox } = await import(
  '../kernel-plugins/feishu/server/db-outbox.js'
);
const {
  FEISHU_SEND_INPUT_SCHEMA,
  FEISHU_SEND_TOOL,
  FEISHU_SEND_TOOL_META,
  feishuSendRelease,
  feishuSendVisible,
} = await import('../kernel-plugins/feishu/server/feishu-send-meta.js');
const { FEISHU_SEND_TOOL_DESCRIPTION } = await import('../kernel-plugins/feishu/server/prompt.js');
const { FEISHU_LIMITS } = await import('../kernel-plugins/feishu/server/limits.js');
const { renderFeishuReply } = await import('../kernel-plugins/feishu/server/reply.js');
const {
  FEISHU_OUTBOX_IMAGE_MAX_BYTES,
  FEISHU_OUTBOX_RATE_LIMIT,
  FEISHU_OUTBOX_RATE_WINDOW_MS,
  FEISHU_SEND_TEXT,
  sendToGroup,
} = await import('../kernel-plugins/feishu/server/outbox.js');
const { FeishuScopeMissing, FeishuSendRejected } = await import('../kernel-plugins/feishu/server/transport.js');
const { noopLogger } = await import('../kernel-plugins/feishu/server/types.js');
const { default: feishuPlugin } = await import('../kernel-plugins/feishu/index.js');

type FeishuLimits = import('../kernel-plugins/feishu/server/limits.js').FeishuLimits;
type FeishuHookContext = import('../kernel-plugins/feishu/server/hooks.js').FeishuHookContext;
type FeishuGroupSendInput = import('../kernel-plugins/feishu/server/outbox.js').FeishuGroupSendInput;
type FeishuOutgoing = import('../kernel-plugins/feishu/server/transport.js').FeishuOutgoing;
type FeishuTransport = import('../kernel-plugins/feishu/server/transport.js').FeishuTransport;

const uploads = new KernelUploadsService();
const media = new KernelMediaService();

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-test-'));
  const db = new DatabaseSync(path.join(dir, 'feishu.db'));
  createFeishuSchema(db);
  return {
    dir,
    db,
    close: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function bind(db: DatabaseSync, botId: string, chatId = 'oc_chat_1', now = 1_000, appId = `cli_${botId}`): void {
  insertFeishuBinding(db, { botId, appId, botOpenId: 'ou_bot', expectedOwnerOpenId: 'ou_owner', now });
  activateFeishuBinding(db, botId, { openId: 'ou_owner', name: 'Owner' }, { id: chatId, name: 'Test Group' }, now + 1);
}

function makeFakeTransport(overrides: Partial<FeishuTransport> = {}) {
  const sent: FeishuOutgoing[] = [];
  const uploaded: Buffer[] = [];
  const transport: FeishuTransport = {
    chatInfo: async () => ({ name: 'Test Group', external: false, chatStatus: 'normal' }),
    memberName: async () => 'Owner',
    send: async (msg) => {
      sent.push(msg);
      return { messageId: `om_out_${sent.length}` };
    },
    downloadImage: async () => {
      throw new Error('not used');
    },
    uploadImage: async ({ data }) => {
      uploaded.push(data);
      return `img_key_${uploaded.length}`;
    },
    ...overrides,
  };
  return { transport, sent, uploads: uploaded };
}

function makeCtx(
  db: DatabaseSync,
  options: {
    now?: () => number;
    transport?: () => FeishuTransport | undefined;
    stopping?: () => boolean;
    limits?: Partial<FeishuLimits>;
  } = {},
): FeishuHookContext {
  const limits = { ...FEISHU_LIMITS, ...options.limits };
  return {
    db,
    store: { getBot: (id) => ({ id, name: id, defaultEnv: 'local' } as never) },
    uploads,
    media,
    log: noopLogger,
    limits,
    now: options.now ?? (() => 10_000),
    transport: options.transport ?? (() => undefined),
    stopping: options.stopping ?? (() => false),
    bindingFor: (row) => {
      const b = getFeishuBinding(db, row.botId);
      return b && b.status === 'active' && b.epoch === row.epoch && b.chatId === row.chatId ? b : undefined;
    },
  };
}

function input(overrides: Partial<FeishuGroupSendInput> = {}): FeishuGroupSendInput {
  return {
    botId: 'bot-a',
    conversationId: 'conv-1',
    session: 'dm',
    requestId: 'req-1',
    text: 'hello group',
    ...overrides,
  };
}

async function makePng(width: number, height: number): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } })
    .png()
    .toBuffer();
}

async function makeJpeg(width: number, height: number): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 3, background: { r: 40, g: 80, b: 120 } } })
    .jpeg()
    .toBuffer();
}

async function makeWebp(width: number, height: number): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } })
    .webp()
    .toBuffer();
}

async function makeGif(width: number, height: number): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 4, background: { r: 5, g: 6, b: 7, alpha: 1 } } })
    .gif()
    .toBuffer();
}

function makeFakeRemoteEnv(
  root: string,
  files: Map<string, { kind: 'file' | 'dir'; data?: Buffer; size?: number; realPath?: string }>,
  withReader = true,
): ExecutionEnv {
  const resolveEntry = (target: string) => files.get(target);
  const env = {
    cwd: root,
    canonicalPath: async (target: string) => {
      const entry = resolveEntry(target);
      if (!entry) return { ok: false, error: { code: 'not_found', message: 'missing' } };
      return { ok: true, value: entry.realPath ?? target };
    },
    fileInfo: async (target: string) => {
      const entry = resolveEntry(target);
      if (!entry) return { ok: false, error: { code: 'not_found', message: 'missing' } };
      return { ok: true, value: { kind: entry.kind, size: entry.size ?? entry.data?.length ?? 0 } };
    },
    readBinaryFile: async (target: string) => {
      const entry = resolveEntry(target);
      if (!entry?.data) return { ok: false, error: { code: 'not_found', message: 'missing' } };
      return { ok: true, value: entry.data };
    },
    ...(withReader
      ? {
          openBinaryReader: async (target: string) => {
            const entry = resolveEntry(target);
            if (!entry) return { ok: false, error: { code: 'not_found', message: 'missing' } };
            return {
              ok: true,
              value: {
                info: async () => ({
                  ok: true,
                  value: { kind: entry.kind, size: entry.size ?? entry.data?.length ?? 0 },
                }),
                read: async (offset: number, length: number) => {
                  const data = entry.data ?? Buffer.alloc(0);
                  return { ok: true, value: data.subarray(offset, offset + length) };
                },
                close: async () => {},
              },
            };
          },
        }
      : {}),
  };
  return env as unknown as ExecutionEnv;
}

test('release flag is open, tool definition has no group arg, prompt warns against reply duplication', () => {
  assert.equal(feishuSendRelease.open, true);
  assert.equal(FEISHU_SEND_TOOL, 'feishu_send');
  assert.deepEqual(Object.keys(FEISHU_SEND_INPUT_SCHEMA.properties as Record<string, unknown>).sort(), ['image', 'text']);
  assert.match(FEISHU_SEND_TOOL_DESCRIPTION, /不要用|两遍/);
  assert.match(FEISHU_SEND_TOOL_DESCRIPTION, /不确定.*不要自动重发/);
  for (const kind of ['assignment', 'subagent', 'swarm', 'swarm_coordinator'] as const) {
    assert.equal(allowedToolsForKind(kind).has('feishu_send'), false, kind);
  }
});

test('guards: session, binding states, empty input, disconnected, stopping', async (t) => {
  const h = makeDb();
  t.after(h.close);
  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport });

  assert.deepEqual(await sendToGroup(ctx, input()), { ok: false, message: FEISHU_SEND_TEXT.notBound });

  insertFeishuBinding(h.db, { botId: 'bot-a', appId: 'cli_a', botOpenId: 'ou_b', expectedOwnerOpenId: 'ou_o', now: 1 });
  assert.deepEqual(await sendToGroup(ctx, input()), { ok: false, message: FEISHU_SEND_TEXT.waiting });

  activateFeishuBinding(h.db, 'bot-a', { openId: 'ou_o', name: 'O' }, { id: 'oc_1', name: 'G' }, 2);
  assert.equal(feishuSendVisible(h.db, 'bot-a'), true);

  assert.deepEqual(await sendToGroup(ctx, input({ session: 'other' })), { ok: false, message: FEISHU_SEND_TEXT.session });
  assert.deepEqual(await sendToGroup(ctx, input({ text: '   ', image: '  ' })), { ok: false, message: FEISHU_SEND_TEXT.empty });
  assert.deepEqual(
    await sendToGroup(makeCtx(h.db, { transport: () => undefined }), input()),
    { ok: false, message: FEISHU_SEND_TEXT.notConnected },
  );
  assert.deepEqual(
    await sendToGroup(makeCtx(h.db, { transport: () => fake.transport, stopping: () => true }), input()),
    { ok: false, message: FEISHU_SEND_TEXT.stopping },
  );

  feishuSendRelease.open = false;
  try {
    assert.deepEqual(await sendToGroup(ctx, input()), { ok: false, message: FEISHU_SEND_TEXT.notOpen });
  } finally {
    feishuSendRelease.open = true;
  }

  suspendFeishuBinding(h.db, 'bot-a', 'oc_1', 'removed', 3);
  assert.equal(feishuSendVisible(h.db, 'bot-a'), false);
  assert.deepEqual(await sendToGroup(ctx, input()), { ok: false, message: FEISHU_SEND_TEXT.suspended });
  assert.equal(fake.sent.length, 0);
});

test('sends from dm and routine, neutralizes <at, splits long markdown without @owner substitution', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_1');
  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport, limits: { partChars: 30, maxParts: 5 } });

  const r1 = await sendToGroup(
    ctx,
    input({
      requestId: 'dm-1',
      session: 'dm',
      text: 'Hi @主人 <at user_id="all">all</at> </at> <AT id="x">y</AT>',
    }),
  );
  assert.equal(r1.ok, true);
  assert.equal(fake.sent.length >= 2, true);
  const combined = fake.sent.map((m) => (m.content.kind === 'markdown' ? m.content.markdown : '')).join('\n');
  assert.equal(/<\s*\/?\s*at\b/i.test(combined), false, combined);
  assert.ok(combined.includes('＜at'));
  assert.ok(combined.includes('＜/at'));
  assert.ok(combined.includes('@主人'));
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'dm-1')?.status, 'sent');
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'dm-1')?.partsSent, fake.sent.length);

  const r2 = await sendToGroup(ctx, input({ requestId: 'rt-1', session: 'routine', text: 'daily report' }));
  assert.equal(r2.ok, true);
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'rt-1')?.status, 'sent');
});

test('deduplication: writes sending row before transport.send; duplicate calls send only once', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_1');

  let statusDuringSend = '';
  let releaseSend!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  let calls = 0;
  const fake = makeFakeTransport({
    send: async (msg) => {
      calls += 1;
      statusDuringSend = getFeishuOutbox(h.db, 'bot-a', 'dup-1')?.status ?? '';
      await gate;
      fake.sent.push(msg);
      return { messageId: `om_${calls}` };
    },
  });
  const ctx = makeCtx(h.db, { transport: () => fake.transport });

  const first = sendToGroup(ctx, input({ requestId: 'dup-1', text: 'once' }));
  assert.equal(statusDuringSend, 'sending');
  const whileInFlight = await sendToGroup(ctx, input({ requestId: 'dup-1', text: 'once' }));
  assert.equal(whileInFlight.ok, false);
  assert.match(whileInFlight.message, /正在发送/);

  releaseSend();
  const r1 = await first;
  assert.equal(r1.ok, true);
  assert.equal(calls, 1);

  const afterSent = await sendToGroup(ctx, input({ requestId: 'dup-1', text: 'once' }));
  assert.equal(afterSent.ok, true);
  assert.match(afterSent.message, /已经发送/);
  assert.equal(calls, 1);
});

test('outcomes: explicit reject is failed, timeout/network drop is unknown, boot resets sending to unknown', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_1');

  const rejectFake = makeFakeTransport({
    send: async () => {
      throw new FeishuSendRejected('permanent', 'feishu send rejected (permanent, code 230002)');
    },
  });
  const rFail = await sendToGroup(makeCtx(h.db, { transport: () => rejectFake.transport }), input({ requestId: 'fail-1' }));
  assert.equal(rFail.ok, false);
  assert.match(rFail.message, /没有发出/);
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'fail-1')?.status, 'failed');
  const dupFail = await sendToGroup(makeCtx(h.db, { transport: () => rejectFake.transport }), input({ requestId: 'fail-1' }));
  assert.equal(dupFail.ok, false);
  assert.match(dupFail.message, /没有重复发送/);

  const hangFake = makeFakeTransport({
    send: () => new Promise(() => {}),
  });
  const rTimeout = await sendToGroup(
    makeCtx(h.db, { transport: () => hangFake.transport, limits: { sendMs: 30 } }),
    input({ requestId: 'to-1' }),
  );
  assert.equal(rTimeout.ok, false);
  assert.match(rTimeout.message, /不确定/);
  assert.match(rTimeout.message, /不要自动重发/);
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'to-1')?.status, 'unknown');

  const dupUnknown = await sendToGroup(makeCtx(h.db, { transport: () => hangFake.transport }), input({ requestId: 'to-1' }));
  assert.equal(dupUnknown.ok, false);
  assert.match(dupUnknown.message, /不要自动重发/);

  // Boot recovery turns in-flight sending rows into unknown, preventing resend on retry.
  h.db.prepare(
    `INSERT INTO feishu_outbox (bot_id, request_id, chat_id, epoch, status, text, image_name, parts_sent, error, created_at)
     VALUES ('bot-a', 'boot-1', 'oc_1', 1, 'sending', 'x', '', 0, '', 1000)`,
  ).run();
  resetFeishuSendingOnBoot(h.db);
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'boot-1')?.status, 'unknown');
  const okFake = makeFakeTransport();
  const afterBoot = await sendToGroup(makeCtx(h.db, { transport: () => okFake.transport }), input({ requestId: 'boot-1' }));
  assert.equal(afterBoot.ok, false);
  assert.match(afterBoot.message, /不确定/);
  assert.equal(okFake.sent.length, 0);
});

test('binding re-check after awaits: stops send on rebind, unbind, or suspend', async (t) => {
  const h = makeDb();
  t.after(h.close);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-ws-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const png = await makePng(8, 8);
  fs.writeFileSync(path.join(ws, 'pic.png'), png);

  // Rebind during uploadImage -> message is never sent.
  bind(h.db, 'bot-a', 'oc_old');
  const rebindFake = makeFakeTransport({
    uploadImage: async () => {
      startFeishuRebind(h.db, 'bot-a', false, 2000);
      activateFeishuBinding(h.db, 'bot-a', { openId: 'ou_owner', name: 'Owner' }, { id: 'oc_new', name: 'New' }, 2001);
      return 'img_1';
    },
  });
  const r1 = await sendToGroup(
    makeCtx(h.db, { transport: () => rebindFake.transport }),
    input({ requestId: 'reb-1', root: ws, text: 'caption', image: 'pic.png' }),
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.message, FEISHU_SEND_TEXT.bindingChanged);
  assert.equal(rebindFake.sent.length, 0);
  assert.equal(getFeishuOutbox(h.db, 'bot-a', 'reb-1')?.status, 'failed');

  // Unbind between part 1 and part 2 -> part 2 is never sent.
  let count = 0;
  const unbindFake = makeFakeTransport({
    send: async (msg) => {
      count += 1;
      unbindFake.sent.push(msg);
      if (count === 1) deleteFeishuBot(h.db, 'bot-a');
      return { messageId: `om_${count}` };
    },
  });
  const r2 = await sendToGroup(
    makeCtx(h.db, { transport: () => unbindFake.transport, limits: { partChars: 20, maxParts: 5 } }),
    input({ requestId: 'reb-2', text: 'first part line one\nsecond part line two that splits' }),
  );
  assert.equal(r2.ok, false);
  assert.equal(unbindFake.sent.length, 1);
  assert.match(r2.message, /已发出前 1/);
});

test('image validation: formats, traversal, symlink, secrets, non-image, fake magic, empty, size, dimensions, scope warning', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_1');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-img-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-out-'));
  const secretDir = path.join(PATHS.secrets, 'outbox-test');
  fs.mkdirSync(secretDir, { recursive: true });
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(secretDir, { recursive: true, force: true });
  });

  const png = await makePng(10, 10);
  const jpg = await makeJpeg(10, 10);
  const webp = await makeWebp(10, 10);
  const gif = await makeGif(10, 10);
  fs.writeFileSync(path.join(ws, 'ok.png'), png);
  fs.writeFileSync(path.join(ws, 'ok.jpg'), jpg);
  fs.writeFileSync(path.join(ws, 'ok.webp'), webp);
  fs.writeFileSync(path.join(ws, 'ok.gif'), gif);
  fs.writeFileSync(path.join(outside, 'secret.png'), png);
  fs.writeFileSync(path.join(secretDir, 'cred.png'), png);
  fs.symlinkSync(path.join(ws, 'ok.png'), path.join(ws, 'link.png'));
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(ws, 'note.txt'), 'not an image');
  fs.writeFileSync(path.join(ws, 'fake.png'), 'not actually png');
  fs.writeFileSync(path.join(ws, 'empty.png'), Buffer.alloc(0));
  const tooBig = Buffer.concat([png, Buffer.alloc(FEISHU_OUTBOX_IMAGE_MAX_BYTES + 1 - png.length)]);
  fs.writeFileSync(path.join(ws, 'big.png'), tooBig);
  fs.writeFileSync(path.join(ws, 'wide.gif'), await makeGif(2001, 2));
  fs.writeFileSync(path.join(ws, 'wide.png'), await makePng(12001, 2));

  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport });

  // Valid formats succeed.
  for (const name of ['ok.png', 'ok.jpg', 'ok.webp', 'ok.gif']) {
    const res = await sendToGroup(ctx, input({ requestId: `img-${name}`, root: ws, text: '', image: name }));
    assert.equal(res.ok, true, `${name}: ${res.message}`);
  }
  assert.equal(fake.uploads.length, 4);
  assert.equal(fake.sent.length, 4);

  // Refused cases upload and send nothing.
  const relOut = path.relative(ws, path.join(outside, 'secret.png'));
  for (const [id, img, expect] of [
    ['trav', relOut, /工作区内/],
    ['abs-out', path.join(outside, 'secret.png'), /工作区内/],
    ['secret-dir', path.join(secretDir, 'cred.png'), /凭据目录|工作区内/],
    ['symlink', 'link.png', /符号链接/],
    ['env', '.env', /不允许|只支持/],
    ['txt', 'note.txt', /只支持发送图片/],
    ['fake', 'fake.png', /内容.*不匹配|伪装|不是/],
    ['empty', 'empty.png', /空文件/],
    ['big', 'big.png', /10 MB/],
    ['wide-gif', 'wide.gif', /2000×2000/],
    ['wide-png', 'wide.png', /12000×12000/],
  ] as const) {
    const res = await sendToGroup(ctx, input({ requestId: `bad-${id}`, root: ws, text: 'caption', image: img }));
    assert.equal(res.ok, false, id);
    assert.match(res.message, expect, `${id}: ${res.message}`);
  }
  assert.equal(fake.uploads.length, 4);
  assert.equal(fake.sent.length, 4);

  // Missing upload scope sets warning and sends NO text; later success clears warning.
  const scopeFake = makeFakeTransport({
    uploadImage: async () => {
      throw new FeishuScopeMissing('im:resource:upload');
    },
  });
  const rScope = await sendToGroup(
    makeCtx(h.db, { transport: () => scopeFake.transport }),
    input({ requestId: 'scope-1', root: ws, text: 'must not go out', image: 'ok.png' }),
  );
  assert.equal(rScope.ok, false);
  assert.match(rScope.message, /im:resource:upload/);
  assert.equal(scopeFake.sent.length, 0);
  assert.match(getFeishuBinding(h.db, 'bot-a')?.warnings.send ?? '', /im:resource:upload/);

  const rRecover = await sendToGroup(ctx, input({ requestId: 'scope-2', root: ws, text: '', image: 'ok.png' }));
  assert.equal(rRecover.ok, true);
  assert.equal(getFeishuBinding(h.db, 'bot-a')?.warnings.send, undefined);
});

test('remote image: reads from remote ExecutionEnv (streaming and fallback), rejects traversal and oversized', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_1');
  const png = await makePng(6, 6);
  const files = new Map([
    ['/remote/ws/chart.png', { kind: 'file' as const, data: png }],
    ['/remote/ws/escape.png', { kind: 'file' as const, realPath: '/etc/escape.png', data: png }],
    ['/remote/ws/huge.png', { kind: 'file' as const, size: FEISHU_OUTBOX_IMAGE_MAX_BYTES + 10, data: png }],
  ]);

  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport });

  const envReader = makeFakeRemoteEnv('/remote/ws', files, true);
  const rOk = await sendToGroup(
    ctx,
    input({ requestId: 'rem-1', text: '', image: 'chart.png', remote: { env: envReader, root: '/remote/ws', context: BACKGROUND_CONTEXT } }),
  );
  assert.equal(rOk.ok, true, rOk.message);
  assert.equal(fake.uploads.length, 1);

  const envFallback = makeFakeRemoteEnv('/remote/ws', files, false);
  const rFallback = await sendToGroup(
    ctx,
    input({ requestId: 'rem-2', text: '', image: 'chart.png', remote: { env: envFallback, root: '/remote/ws', context: BACKGROUND_CONTEXT } }),
  );
  assert.equal(rFallback.ok, true, rFallback.message);
  assert.equal(fake.uploads.length, 2);

  const rEsc = await sendToGroup(
    ctx,
    input({ requestId: 'rem-3', text: '', image: 'escape.png', remote: { env: envReader, root: '/remote/ws', context: BACKGROUND_CONTEXT } }),
  );
  assert.equal(rEsc.ok, false);
  assert.match(rEsc.message, /工作区内/);

  const rHuge = await sendToGroup(
    ctx,
    input({ requestId: 'rem-4', text: '', image: 'huge.png', remote: { env: envReader, root: '/remote/ws', context: BACKGROUND_CONTEXT } }),
  );
  assert.equal(rHuge.ok, false);
  assert.match(rHuge.message, /10 MB|上限/);
  assert.equal(fake.uploads.length, 2);
});

test('rate limit: 20 sends per 10 minutes per bot; resets after window; isolated across bots', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-a', 'oc_a', 1_000, 'cli_a');
  bind(h.db, 'bot-b', 'oc_b', 1_000, 'cli_b');
  let now = 100_000;
  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport, now: () => now });

  for (let i = 0; i < FEISHU_OUTBOX_RATE_LIMIT; i += 1) {
    const res = await sendToGroup(ctx, input({ requestId: `rl-${i}`, text: `msg ${i}` }));
    assert.equal(res.ok, true, `send ${i}: ${res.message}`);
  }
  const blocked = await sendToGroup(ctx, input({ requestId: 'rl-20', text: 'over limit' }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.message, FEISHU_SEND_TEXT.rateLimited);

  // Duplicate still returns recorded status even while rate-limited.
  const dup = await sendToGroup(ctx, input({ requestId: 'rl-0', text: 'msg 0' }));
  assert.equal(dup.ok, true);
  assert.match(dup.message, /已经发送/);

  // Other bot is not affected.
  const other = await sendToGroup(ctx, input({ botId: 'bot-b', requestId: 'b-0', text: 'other bot' }));
  assert.equal(other.ok, true);

  // After 10 minutes + 1 ms, bot-a can send again.
  now += FEISHU_OUTBOX_RATE_WINDOW_MS + 1;
  const afterWindow = await sendToGroup(ctx, input({ requestId: 'rl-after', text: 'again' }));
  assert.equal(afterWindow.ok, true);
});

function mountFeishuPluginTools(options: {
  db: DatabaseSync;
  dataDir: string;
  getBot: (id: string) => unknown;
  transport: FeishuTransport;
}) {
  const legacyDb = new DatabaseSync(':memory:');
  const acpService = new KernelAcpService();
  acpService.setPluginBuiltin('feishu', true);
  let nativeTool: { execute: (args: any, api: any, ctx: any) => Promise<any> } | undefined;
  let provided: { service: { attachTransport: (t: FeishuTransport) => void } } | undefined;
  const noopDispose = () => () => {};
  const ctx = {
    logger: () => noopLogger,
    storage: { openDb: () => options.db },
    secrets: {
      scoped: () => ({ get: () => undefined, set: () => ({ name: '', createdAt: 0, updatedAt: 0 }), delete: () => false, list: () => [] }),
    },
    db: { db: legacyDb },
    lifecycle: {
      dataDir: options.dataDir,
      isTestMode: () => true,
      listTrashBots: () => [],
      subscribeConversation: () => {},
      refreshBeforeDispatch: async () => {},
      hasActiveAcpRun: () => false,
      isConversationRecovering: () => false,
      resetThread: async () => {},
      harness: () => ({}),
      onBeforeResume: noopDispose,
      onReady: noopDispose,
      onBeforeStop: noopDispose,
      onBotPurged: noopDispose,
      onRetention: noopDispose,
      onConversationRunEnded: noopDispose,
    },
    store: { getBot: options.getBot },
    uploads,
    media,
    conversations: { ensureDmThread: async () => { throw new Error('unused'); } },
    channels: {
      submitNativeInput: async () => { throw new Error('unused'); },
      enqueuePersistedAcpWake: async () => { throw new Error('unused'); },
      hasPersistedAcpWake: () => false,
      inspectSubmission: async () => undefined,
      readNativeOutcome: async () => undefined,
      readAcpTurn: async () => undefined,
      abortSubmission: async () => 'unused',
      parkedOnApprovalSince: async () => undefined,
      registerWakeSource: noopDispose,
      registerReceiptHandler: noopDispose,
      registerEntryKind: noopDispose,
    },
    http: { mountApi: noopDispose },
    harness: {
      registerExtension: (reg: { extension: { tools?: Array<{ name: string; execute: any }> } }) => {
        const found = reg.extension.tools?.find((tool) => tool.name === FEISHU_SEND_TOOL);
        if (found) nativeTool = found;
        return () => {};
      },
    },
    acp: {
      registerPromptSection: noopDispose,
      registerTool: (reg: Parameters<KernelAcpService['registerTool']>[0]) => acpService.registerTool(reg),
    },
    approvals: { registerRequesterResolver: noopDispose },
    events: { subscribe: noopDispose },
    provide: (_name: string, value: any) => {
      provided = value;
    },
    effect: () => {},
  };
  feishuPlugin.apply(ctx as never);
  assert.ok(nativeTool, 'plugin must register native feishu_send tool');
  assert.ok(provided, 'plugin must provide feishu service');
  provided.service.attachTransport(options.transport);
  return { acpService, nativeTool, close: () => legacyDb.close() };
}

test('ACP bridge integration: tool list visibility, dm/routine allowed, subagent/task refused, root respected', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-acp', 'oc_acp', 1_000, 'cli_acp');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-acp-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'acp.png'), await makePng(8, 8));

  const fake = makeFakeTransport();
  const mounted = mountFeishuPluginTools({
    db: h.db,
    dataDir: h.dir,
    getBot: (id: string) => ({ id, name: id, acpAgentId: 'codex' }),
    transport: fake.transport,
  });
  t.after(mounted.close);

  let decision: 'allow' | 'deny' = 'allow';
  const services = {
    store: {
      getBot: (id: string) => ({ id, name: id, acpAgentId: 'codex' }),
      resolveCwd: () => ws,
    },
    kernelAcpTools: mounted.acpService,
    evaluateCall: async () => ({ decision, capability: 'bot.message', reason: 'test', ...(decision === 'deny' ? { refused: '策略拒绝' } : {}) }),
    whoIs: async () => ({ thread: { cwd: ws } }),
    listBots: () => [],
    listTasks: () => [],
    getTask: () => undefined,
  };

  const bridge = new AcpPlatformBridge(() => services as never);
  t.after(() => bridge.dispose());
  const listed = (bridge as any).listToolsForContext({ botId: 'bot-acp', conversationId: 'c1', sessionKind: 'dm' });
  assert.equal(listed.some((tool: { name: string }) => tool.name === 'feishu_send'), true);

  const call = (sessionKind: string, args: Record<string, unknown>) =>
    dispatchBridgeTool(
      { getServices: () => services, options: {}, remoteBash: {} } as never,
      { botId: 'bot-acp', conversationId: 'c1', sessionKind } as never,
      'feishu_send',
      args,
    );

  const rSub = await call('subagent', { text: 'no' });
  assert.equal(rSub.isError, true);
  assert.equal(rSub.text, FEISHU_SEND_TEXT.session);

  const rTask = await call('assignment', { text: 'no' });
  assert.equal(rTask.isError, true);
  assert.equal(rTask.text, FEISHU_SEND_TEXT.session);

  decision = 'deny';
  const rDenied = await call('dm', { text: 'blocked by policy' });
  assert.equal(rDenied.isError, true);
  assert.equal(rDenied.text, '策略拒绝');
  assert.equal(fake.sent.length, 0);

  decision = 'allow';
  const rDm = await call('dm', { text: 'from acp dm', image: 'acp.png' });
  assert.equal(rDm.isError, false, rDm.text);
  const rRoutine = await call('routine', { text: 'from acp routine' });
  assert.equal(rRoutine.isError, false, rRoutine.text);
  assert.equal(fake.uploads.length, 1);
  assert.equal(fake.sent.length, 3);
  assert.equal(botHome('bot-acp').length > 0, true);
  assert.equal(FEISHU_SEND_TOOL_META.capability, 'bot.message');
});

test('native feishu_send plugin: dm/routine allowed, task/subagent/swarm refused, remote env enforced', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-nat', 'oc_nat', 1_000, 'cli_nat');
  const fake = makeFakeTransport();
  let defaultEnv = 'local';
  const mounted = mountFeishuPluginTools({
    db: h.db,
    dataDir: h.dir,
    getBot: (id: string) => ({ id, name: id, defaultEnv }),
    transport: fake.transport,
  });
  t.after(mounted.close);
  const tool = mounted.nativeTool;
  const run = async (
    thread: Record<string, unknown>,
    args: Record<string, unknown>,
    call: string | { callId: string; taskId: string; conversationId?: string },
    env?: ExecutionEnv,
  ) => {
    const api = typeof call === 'string' ? { callId: call, taskId: `task-${call}` } : call;
    return await tool.execute(
      args,
      {
        conversationId: 'c-nat',
        snapshot: async () => thread,
        env,
        ...api,
      } as never,
      BACKGROUND_CONTEXT,
    );
  };

  const rDm = await run({ botId: 'bot-nat', kind: 'dm' }, { text: 'native dm' }, 'call-dm-1');
  assert.equal(rDm.isError, false);
  const rDup = await run({ botId: 'bot-nat', kind: 'dm' }, { text: 'native dm' }, 'call-dm-1');
  assert.equal(rDup.isError, false);
  assert.equal(fake.sent.length, 1, 'same native callId only sends once');

  const rRoutine = await run({ botId: 'bot-nat', kind: 'task', taskId: 'sched:s1:r1' }, { text: 'native routine' }, 'call-rt-1');
  assert.equal(rRoutine.isError, false);
  for (const taskId of ['t1', 'sa1', 'sw:s:m', 'swc:s']) {
    const rOther = await run({ botId: 'bot-nat', kind: 'task', taskId }, { text: 'no' }, `call-${taskId}`);
    assert.equal(rOther.isError, true, taskId);
  }

  defaultEnv = 'dev-box';
  const rNoEnv = await run({ botId: 'bot-nat', kind: 'dm' }, { image: 'a.png' }, 'call-rem-noenv');
  assert.equal(rNoEnv.isError, true);
  assert.match(rNoEnv.output[0]!.text, /没有可用的执行环境/);

  const png = await makePng(6, 6);
  const remoteEnv = makeFakeRemoteEnv('/remote/ws', new Map([['/remote/ws/a.png', { kind: 'file', data: png }]]));
  const rRem = await run({ botId: 'bot-nat', kind: 'dm' }, { image: 'a.png' }, 'call-rem-ok', remoteEnv);
  assert.equal(rRem.isError, false);
  assert.equal(fake.uploads.length, 1);
});

test('native feishu_send plugin: the de-duplication key is the conversation and the tool call task, not the model call id', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-key', 'oc_key', 1_000, 'cli_key');
  const fake = makeFakeTransport();
  const mounted = mountFeishuPluginTools({
    db: h.db,
    dataDir: h.dir,
    getBot: (id: string) => ({ id, name: id, defaultEnv: 'local' }),
    transport: fake.transport,
  });
  t.after(mounted.close);
  const tool = mounted.nativeTool;
  const run = async (conversationId: string, taskId: string, callId: string, text: string) =>
    await tool.execute(
      { text },
      { conversationId, taskId, callId, snapshot: async () => ({ botId: 'bot-key', kind: 'dm' }) } as never,
      BACKGROUND_CONTEXT,
    );

  // Some models number calls per turn (`functions.feishu_send:0`), so the same callId arrives in another
  // conversation and again in the next turn of the same conversation: each call is a separate message.
  const first = await run('conv-a', 'task-1', 'functions.feishu_send:0', 'first');
  const otherConv = await run('conv-b', 'task-2', 'functions.feishu_send:0', 'other conversation');
  const nextTurn = await run('conv-a', 'task-3', 'functions.feishu_send:0', 'second turn');
  assert.deepEqual([first.isError, otherConv.isError, nextTurn.isError], [false, false, false]);
  assert.deepEqual(fake.sent.map((p) => (p.content.kind === 'markdown' ? p.content.markdown : '')), ['first', 'other conversation', 'second turn']);

  // The same call replayed after a crash (same conversation, call and tool task): nothing is sent twice.
  const replay = await run('conv-a', 'task-3', 'functions.feishu_send:0', 'second turn');
  assert.equal(replay.isError, false);
  assert.equal(replay.output[0]!.text, FEISHU_SEND_TEXT.duplicateSent);
  assert.equal(fake.sent.length, 3);

  const keys = (h.db.prepare('SELECT request_id FROM feishu_outbox').all() as Array<{ request_id: string }>)
    .map((r) => r.request_id)
    .sort();
  assert.deepEqual(keys, ['native:conv-a:task-1', 'native:conv-a:task-3', 'native:conv-b:task-2']);
});

test('overlong proactive send is rejected before sending, recording, rate-limit, or uploading images; exact 5 parts and replies work', async (t) => {
  const h = makeDb();
  t.after(h.close);
  bind(h.db, 'bot-len', 'oc_len', 1_000, 'cli_len');
  const ws = botHome('bot-len');
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'pic.png'), await makePng(8, 8));

  const fake = makeFakeTransport();
  const ctx = makeCtx(h.db, { transport: () => fake.transport });

  const over = await sendToGroup(ctx, input({ botId: 'bot-len', requestId: 'len-over', text: 'x'.repeat(19_980) + 'END' }));
  assert.equal(over.ok, false);
  assert.match(over.message, /太长|超过/);
  assert.match(over.message, /没有发送/);
  assert.match(over.message, /缩短|分几次/);
  assert.equal(fake.sent.length, 0);
  assert.equal(fake.uploads.length, 0);
  assert.equal(getFeishuOutbox(h.db, 'bot-len', 'len-over'), undefined);
  assert.equal(countRecentFeishuOutbox(h.db, 'bot-len', 0), 0);

  const overImg = await sendToGroup(ctx, input({ botId: 'bot-len', requestId: 'len-img', text: 'x'.repeat(19_980) + 'END', image: 'pic.png' }));
  assert.equal(overImg.ok, false);
  assert.equal(fake.uploads.length, 0);
  assert.equal(fake.sent.length, 0);
  assert.equal(getFeishuOutbox(h.db, 'bot-len', 'len-img'), undefined);

  const exact = await sendToGroup(ctx, input({ botId: 'bot-len', requestId: 'len-exact', text: 'x'.repeat(19_977) + 'END' }));
  assert.equal(exact.ok, true, exact.message);
  assert.equal(fake.sent.length, 5);
  const combined = fake.sent.map((m) => (m.content.kind === 'markdown' ? m.content.markdown : '')).join('');
  assert.equal(combined, 'x'.repeat(19_977) + 'END');

  const reply = renderFeishuReply({ outcome: 'answer', replyText: 'x'.repeat(19_980) + 'END' }, { openId: 'ou_o', name: 'Owner' }, FEISHU_LIMITS);
  assert.equal(reply.length, 5);
  assert.match(reply[4]!, /后面还有内容，请到网页查看/);

  claimFeishuOutbox(h.db, { botId: 'bot-len', requestId: 'len-dup', chatId: 'oc_len', epoch: 1, text: 'old', imageName: '', now: 1_000, windowMs: FEISHU_OUTBOX_RATE_WINDOW_MS, maxPerWindow: FEISHU_OUTBOX_RATE_LIMIT });
  updateFeishuOutbox(h.db, { botId: 'bot-len', requestId: 'len-dup' }, { status: 'sent', partsSent: 1 });
  const dup = await sendToGroup(ctx, input({ botId: 'bot-len', requestId: 'len-dup', text: 'x'.repeat(19_980) + 'END' }));
  assert.deepEqual(dup, { ok: true, message: FEISHU_SEND_TEXT.duplicateSent });

  assert.match(FEISHU_SEND_TOOL_DESCRIPTION, /5\s*段/);
  assert.match(FEISHU_SEND_TOOL_DESCRIPTION, /4000/);
});
