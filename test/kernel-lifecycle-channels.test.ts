import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Context, Service } from 'cordis';
import type { Conversation, EntryRecord, SubmissionRecord } from '@earendil-works/pi-durable';

const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-kernel-lc-'));
process.env.PI_BOT_DATA = TEST_DATA;
process.env.PI_BOT_TEST = '1';

const { KernelLifecycleService } = await import('../src/kernel/lifecycle-service.js');
const { KernelUploadsService, OutboundFileError } = await import('../src/kernel/uploads-service.js');
const { KernelChannelService, KERNEL_CHANNEL_ENTRY_KIND } = await import('../src/kernel/channel-service.js');
const { createGuardedPluginContext } = await import('../src/kernel/lifecycle-guard.js');
const { KernelAcpService } = await import('../src/kernel/acp-registry.js');
const { migrateBotDb } = await import('../src/db/schema.js');
const { createApproval, getApproval } = await import('../src/db/approvals.js');
const {
  insertAcpPendingWake,
  isAcpPendingWakeSourceActionable,
  listAcpPendingWakes,
  settleCancelledOrFailedAcpPendingWake,
} = await import('../src/db/acp-pending-wakes.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { EventBus } = await import('../src/runtime/events.js');
const { createAcpPendingWakeHooks } = await import('../src/runtime/conversation-service/acp-delivery.js');
const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { ConversationQueue } = await import('../src/runtime/conversation-queue/service.js');
const { PATHS } = await import('../src/config.js');
const { createRequesterResolverChain, resolveKernelToolCapability } = await import('../src/runtime/approval-requester-chain.js');
const { BotDb } = await import('../src/db.js');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test.after(() => {
  fs.rmSync(TEST_DATA, { recursive: true, force: true });
});

test('KernelLifecycleService phases, hot-reload onReady fencing, bounded stop timeout, and helpers', async () => {
  const lifecycle = new KernelLifecycleService();
  const order: string[] = [];

  lifecycle.onBeforeResume('plug-a', () => { order.push('before-a'); });
  lifecycle.onBeforeResume('plug-b', () => { throw new Error('boom'); });
  lifecycle.onBeforeResume('plug-c', () => { order.push('before-c'); });
  lifecycle.onReady('plug-a', () => { order.push('ready-a'); });
  lifecycle.onReady('plug-b', () => { order.push('ready-b'); });
  lifecycle.removePlugin('plug-b');

  await lifecycle.runBeforeResume();
  assert.deepEqual(order, ['before-a', 'before-c']);

  await lifecycle.runReady();
  assert.deepEqual(order, ['before-a', 'before-c', 'ready-a']);
  assert.equal(lifecycle.isPlatformReady(), true);

  // Hot-reload onReady after ready fires asynchronously via microtask
  let hotFired = false;
  lifecycle.onReady('plug-hot', () => { hotFired = true; });
  assert.equal(hotFired, false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hotFired, true);

  // Disposer before microtask fences late onReady invocation
  let cancelledFired = false;
  const disposeLate = lifecycle.onReady('plug-late', () => { cancelledFired = true; });
  disposeLate();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cancelledFired, false);

  // removePlugin before microtask also fences invocation
  let removedFired = false;
  lifecycle.onReady('plug-rem', () => { removedFired = true; });
  lifecycle.removePlugin('plug-rem');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(removedFired, false);

  // onBotPurged & onRetention isolate failures
  const purged: string[] = [];
  lifecycle.onBotPurged('plug-a', (botId, reason) => { purged.push(`${botId}:${reason}`); });
  lifecycle.onBotPurged('plug-err', () => { throw new Error('purge fail'); });
  await lifecycle.notifyBotPurged('bot1', 'deleted');
  await lifecycle.notifyBotPurged('bot2', 'trash_expired');
  assert.deepEqual(purged, ['bot1:deleted', 'bot2:trash_expired']);

  lifecycle.onRetention('plug-a', () => 3);
  lifecycle.onRetention('plug-b', async () => 4);
  lifecycle.onRetention('plug-err', () => { throw new Error('ret fail'); });
  const ret = await lifecycle.runRetention();
  assert.equal(ret.pruned, 7);
  assert.equal(ret.failures.length, 1);
  assert.equal(ret.failures[0]!.pluginId, 'plug-err');

  // onConversationRunEnded & removePlugin
  const ended: Array<{ conversationId: string; botId?: string }> = [];
  lifecycle.onConversationRunEnded('plug-a', (info) => ended.push(info));
  lifecycle.notifyConversationRunEnded({ conversationId: '10', botId: 'bot1' });
  assert.deepEqual(ended, [{ conversationId: '10', botId: 'bot1' }]);
  lifecycle.removePlugin('plug-a');
  lifecycle.notifyConversationRunEnded({ conversationId: '11', botId: 'bot1' });
  assert.equal(ended.length, 1);

  // onBeforeStop runs with bounded timeout
  let hungResolved = false;
  lifecycle.onBeforeStop('plug-hang', async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    hungResolved = true;
  });
  let fastStopped = false;
  lifecycle.onBeforeStop('plug-fast', () => { fastStopped = true; });
  const startedAt = Date.now();
  await lifecycle.runBeforeStop(60);
  const elapsed = Date.now() - startedAt;
  assert.equal(fastStopped, true);
  assert.equal(hungResolved, false);
  assert.ok(elapsed < 400, `expected bounded timeout, got ${elapsed}ms`);

  // Safe runtime helpers & trash listing
  const trashEntryDir = path.join(PATHS.data, 'trash', 'bot-alpha--2026-12-25T00-00-00-000Z');
  fs.mkdirSync(trashEntryDir, { recursive: true });
  fs.writeFileSync(path.join(trashEntryDir, 'bot.yaml'), 'name: AlphaBot\n');
  let resetArg = '';
  lifecycle.bindRuntime({
    dataDir: PATHS.data,
    resetThread: async (cid) => { resetArg = cid; },
    harness: () => ({ id: 'h' } as never),
    subscribeConversation: () => {},
    refreshBeforeDispatch: async () => {},
    isConversationRecovering: (cid) => cid === 'rec',
    hasActiveAcpRun: (cid) => cid === 'acp',
  });
  assert.equal(lifecycle.dataDir, path.resolve(PATHS.data));
  assert.equal(lifecycle.isTestMode(), true);
  const trashed = lifecycle.listTrashBots();
  assert.equal(trashed.length, 1);
  assert.equal(trashed[0]!.botId, 'bot-alpha');
  assert.equal(trashed[0]!.name, 'AlphaBot');
  await lifecycle.resetThread('42');
  assert.equal(resetArg, '42');
  assert.equal(lifecycle.isConversationRecovering('rec'), true);
  assert.equal(lifecycle.hasActiveAcpRun('acp'), true);
  assert.equal(lifecycle.hasActiveAcpRun('other'), false);
});

test('KernelUploadsService containment, image sniffing, local O_NOFOLLOW, and remote binary reader', async () => {
  const uploads = new KernelUploadsService();
  const botId = 'bot-upload-test';
  const workspace = fs.mkdtempSync(path.join(TEST_DATA, 'ws-'));
  const outside = fs.mkdtempSync(path.join(TEST_DATA, 'out-'));

  // Image sniffing
  assert.deepEqual(uploads.detectImageMime(PNG_1X1), { mime: 'image/png', ext: '.png' });
  assert.deepEqual(uploads.detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), { mime: 'image/jpeg', ext: '.jpg' });
  assert.deepEqual(uploads.detectImageMime(Buffer.from('GIF89a\x01\x00\x01\x00')), { mime: 'image/gif', ext: '.gif' });
  assert.deepEqual(uploads.detectImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), { mime: 'image/webp', ext: '.webp' });
  assert.equal(uploads.detectImageMime(Buffer.from('not an image')), undefined);

  // Inbound attachment store / list / path / url / trash
  const saved = await uploads.storeInboundAttachments(botId, [{ name: 'pic.png', mime: 'image/png', bytes: PNG_1X1 }]);
  assert.equal(saved.length, 1);
  const storedName = saved[0]!.storedName;
  assert.ok(uploads.uploadPath(botId, storedName));
  assert.equal(uploads.uploadPath(botId, '../escape.png'), undefined);
  assert.equal(uploads.uploadPath(botId, '.staging'), undefined);
  assert.equal(uploads.uploadUrl(botId, storedName), `/api/bots/${botId}/uploads/${encodeURIComponent(storedName)}`);
  assert.throws(() => uploads.uploadUrl(botId, '../escape.png'));
  assert.equal(uploads.listBotUploads(botId).some((e) => e.storedName === storedName), true);

  const nativeContent = uploads.buildNativeContent('hello', saved);
  assert.ok(Array.isArray(nativeContent));

  const trashRes = uploads.trashBotUploads(botId, [storedName, '../bad.png']);
  assert.equal(trashRes.moved.length, 1);
  assert.equal(trashRes.failed.length, 1);

  // Local readOutboundFile security boundaries
  const validPng = path.join(workspace, 'ok.png');
  fs.writeFileSync(validPng, PNG_1X1);
  const fakePng = path.join(workspace, 'fake.png');
  fs.writeFileSync(fakePng, Buffer.from('not-a-png'));
  const secretFile = path.join(outside, 'secret.png');
  fs.writeFileSync(secretFile, PNG_1X1);
  const linkInside = path.join(workspace, 'link.png');
  fs.symlinkSync(validPng, linkInside);
  const linkOutside = path.join(workspace, 'escape.png');
  fs.symlinkSync(secretFile, linkOutside);
  const noteTxt = path.join(workspace, 'note.txt');
  fs.writeFileSync(noteTxt, 'plain text');

  const okRead = await uploads.readOutboundFile({ botId, rawPath: 'ok.png', root: workspace, maxBytes: 1024 * 1024, allowedKinds: ['image'] });
  assert.equal(okRead.kind, 'image');
  assert.equal(okRead.mime, 'image/png');
  assert.ok(okRead.bytes.equals(PNG_1X1));

  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: 'note.txt', root: workspace, allowedKinds: ['image'] }), (err: unknown) => err instanceof OutboundFileError && err.code === 'type_not_allowed');
  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: 'fake.png', root: workspace, allowedKinds: ['image'] }), (err: unknown) => err instanceof OutboundFileError && err.code === 'magic_mismatch');
  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: 'link.png', root: workspace }), (err: unknown) => err instanceof OutboundFileError && err.code === 'symlink');
  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: 'escape.png', root: workspace }), (err: unknown) => err instanceof OutboundFileError && err.code === 'outside_root');
  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: 'ok.png', root: workspace, maxBytes: 10 }), (err: unknown) => err instanceof OutboundFileError && err.code === 'too_large');

  // Secrets dir refusal
  const secFile = path.join(PATHS.secrets, 'k.png');
  fs.mkdirSync(PATHS.secrets, { recursive: true });
  fs.writeFileSync(secFile, PNG_1X1);
  await assert.rejects(() => uploads.readOutboundFile({ botId, rawPath: secFile, root: PATHS.data }), (err: unknown) => err instanceof OutboundFileError && err.code === 'outside_root');

  // Remote openBinaryReader path (noFollow + close)
  let closed = false;
  let sawNoFollow = false;
  const remoteRes = await uploads.readOutboundFile({
    botId,
    rawPath: 'ok.png',
    allowedKinds: ['image'],
    maxBytes: 1024,
    remote: {
      root: '/remote/ws',
      context: {} as never,
      env: {
        canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
        openBinaryReader: async (_p: string, opts: { noFollow?: boolean }) => {
          sawNoFollow = opts.noFollow === true;
          let sent = false;
          return {
            ok: true as const,
            value: {
              info: async () => ({ ok: true as const, value: { kind: 'file' as const, size: PNG_1X1.length } }),
              read: async () => {
                if (sent) return { ok: true as const, value: new Uint8Array(0) };
                sent = true;
                return { ok: true as const, value: new Uint8Array(PNG_1X1) };
              },
              close: async () => { closed = true; },
            },
          };
        },
      } as never,
    },
  });
  assert.equal(sawNoFollow, true);
  assert.equal(closed, true);
  assert.equal(remoteRes.mime, 'image/png');
  assert.ok(remoteRes.bytes.equals(PNG_1X1));
});

test('KernelChannelService wakes, receipts, entry kinds, queue immutability, and automatic ingest delivery', async () => {
  const channels = new KernelChannelService();
  assert.deepEqual(channels.getEntryKindSpec(KERNEL_CHANNEL_ENTRY_KIND), { immutable: true, standalone: true });
  assert.equal(channels.isImmutableEntryKind(KERNEL_CHANNEL_ENTRY_KIND), true);

  // Reject reserved built-ins & protected kinds
  assert.throws(() => channels.registerWakeSource('plug-a', 'webhook_batch', { isActionable: () => true, onSettle: () => {} }));
  assert.throws(() => channels.registerEntryKind('plug-a', 'app.chat', { immutable: true }));
  assert.throws(() => channels.registerEntryKind('plug-a', KERNEL_CHANNEL_ENTRY_KIND, { immutable: false }));

  // Wake source registration + DB persistence + acp-delivery delegation
  const settledCalls: string[] = [];
  const switchCalls: string[] = [];
  let actionable = true;
  channels.registerWakeSource('plug-a', 'custom_chat', {
    isActionable: () => actionable,
    onSettle: (sourceId, disposition) => {
      settledCalls.push(`${sourceId}:${disposition}`);
      return true;
    },
    onSwitchToNative: (sourceId) => switchCalls.push(sourceId),
    defaultDiscardDisposition: 'fail',
    immutable: true,
  });
  assert.equal(channels.isImmutableWakeSource('custom_chat'), true);
  assert.throws(() => channels.registerWakeSource('plug-b', 'custom_chat', { isActionable: () => false, onSettle: () => {} }));

  const db = new DatabaseSync(':memory:');
  migrateBotDb(db);
  insertAcpPendingWake(db, {
    botId: 'b1',
    conversationId: '10',
    requestId: 'req-1',
    sourceKind: 'custom_chat',
    sourceId: 'src-1',
    sessionKind: 'dm',
    modelPrompt: 'hi',
    displayText: 'hi',
    entryKind: 'app.plug-a-message',
    entryDataJson: '{}',
    createdAt: 1,
  });
  const wakes = listAcpPendingWakes(db);
  assert.equal(wakes[0]!.sourceKind, 'custom_chat');
  assert.equal(isAcpPendingWakeSourceActionable(db, 'custom_chat', 'src-1', (k, id) => channels.getWakeSourceHandler(k)?.isActionable(id) ?? false), true);
  actionable = false;
  assert.equal(isAcpPendingWakeSourceActionable(db, 'custom_chat', 'src-1', (k, id) => channels.getWakeSourceHandler(k)?.isActionable(id) ?? false), false);

  const hooks = createAcpPendingWakeHooks({
    db: {
      db,
      insertAcpPendingWake: (i: unknown) => insertAcpPendingWake(db, i as never),
      listAcpPendingWakes: () => listAcpPendingWakes(db),
      completeAcpPendingWake: () => true,
      settleCancelledOrFailedAcpPendingWake: (i: Parameters<typeof settleCancelledOrFailedAcpPendingWake>[1], cb: Parameters<typeof settleCancelledOrFailedAcpPendingWake>[2]) =>
        settleCancelledOrFailedAcpPendingWake(db, i, cb),
      recordAcpPendingWakeError: () => {},
      isAcpPendingWakeSourceActionable: (k: string, id: string, cb: Parameters<typeof isAcpPendingWakeSourceActionable>[3]) =>
        isAcpPendingWakeSourceActionable(db, k, id, cb),
    },
    store: { getBot: () => ({ id: 'b1', acpAgentId: '' }) },
    getWakeSourceHandler: (k: string) => channels.getWakeSourceHandler(k),
  } as never);
  assert.equal(hooks.defaultDiscardDisposition?.('custom_chat'), 'fail');
  hooks.failOrCancel({ conversationId: '10', requestId: 'req-1', sourceKind: 'custom_chat', sourceId: 'src-1', botId: 'b1', reason: 'test', at: 5, disposition: 'fail' });
  assert.deepEqual(switchCalls, ['src-1']);
  assert.deepEqual(settledCalls, ['src-1:fail']);
  assert.equal(listAcpPendingWakes(db).length, 0);

  // Receipt handlers
  const receiptEvents: string[] = [];
  channels.registerReceiptHandler('plug-a', {
    matchRequestId: (rid) => rid.startsWith('plug-a:'),
    markWithdrawn: (rid) => receiptEvents.push(`mark:${rid}`),
    clearWithdrawn: (rid) => receiptEvents.push(`clear:${rid}`),
    recoverWithdrawn: async (rid) => {
      receiptEvents.push(`recover:${rid}`);
      return 'handled';
    },
  });
  assert.equal(channels.markWithdrawnReceipt('plug-a:1'), true);
  assert.equal(channels.clearWithdrawnReceipt('plug-a:1'), true);
  assert.equal(await channels.recoverWithdrawnReceipt('plug-a:1'), 'handled');
  assert.equal(channels.markWithdrawnReceipt('other:1'), false);
  assert.equal(await channels.recoverWithdrawnReceipt('other:1'), 'not_receipt');
  assert.deepEqual(receiptEvents, ['mark:plug-a:1', 'clear:plug-a:1', 'recover:plug-a:1']);

  // Custom entry kind + native & ACP queue immutability
  channels.registerEntryKind('plug-a', 'app.plug-a-message', { immutable: true, standalone: true });
  assert.equal(channels.isImmutableEntryKind('app.plug-a-message'), true);

  const inboxItems = [
    { id: 1, content: 'a', entry: { kind: KERNEL_CHANNEL_ENTRY_KIND, data: {} } },
    { id: 2, content: 'b', entry: { kind: 'app.plug-a-message', data: {} } },
    { id: 3, content: 'c', entry: { kind: 'app.chat', data: { text: 'c' } } },
  ];
  const queue = new ConversationQueue({
    harness: () => ({
      commit: async (fn: (tx: unknown) => Promise<boolean>) => fn({ doc: async () => ({ items: inboxItems }) }),
    }) as never,
    liveState: async () => ({ running: false } as never),
    releaseApprovals: () => {},
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
    isImmutableEntryKind: (kind) => channels.isImmutableEntryKind(kind),
  });
  assert.equal(await queue.editQueueItem('1', '1', 'rewritten'), false);
  assert.equal(await queue.editQueueItem('1', '2', 'rewritten'), false);
  assert.equal(await queue.editQueueItem('1', '3', 'rewritten'), true);

  const runner = new AcpDirectChatRunner({
    harness: () => ({} as never),
    store: {} as never,
    onLiveUpdate: () => {},
    isImmutableEntryKind: (kind) => channels.isImmutableEntryKind(kind),
    isImmutableWakeSource: (kind) => channels.isImmutableWakeSource(kind),
  });
  (runner as unknown as { runs: Map<string, unknown> }).runs.set('1', {
    queue: [
      { id: 'q1', deferredEntry: { kind: KERNEL_CHANNEL_ENTRY_KIND, data: {} }, displayText: 'x', modelPrompt: 'x' },
      { id: 'q2', persistedWake: { sourceKind: 'custom_chat', sourceId: 's', conversationId: '1', requestId: 'r', botId: 'b1' }, deferredEntry: { kind: 'app.note', data: {} }, displayText: 'x', modelPrompt: 'x' },
      { id: 'q3', deferredEntry: { kind: 'app.chat', data: { text: 'ok' } }, displayText: 'ok', modelPrompt: 'ok' },
    ],
  });
  assert.equal(runner.editQueueItem('1', 'q1', 'new'), false);
  assert.equal(runner.editQueueItem('1', 'q2', 'new'), false);
  assert.equal(runner.editQueueItem('1', 'q3', 'new'), true);
  runner.dispose();

  // Standard ingest with custom entryKind/entryData/attachments + automatic delivery on run end
  const delivered: Array<{ text: string; replyToMessageId?: string }> = [];
  const nativeSent: Array<{ entry: { kind: string; data: Record<string, unknown> }; requestId: string }> = [];
  let answerSubmission: SubmissionRecord | undefined;
  const mockConv = {
    id: 77,
    entries: async () => ({
      items: [{ id: 100, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'bot reply!' }] }] } as unknown as EntryRecord],
    }),
  } as unknown as Conversation;

  channels.registerAdapter('plug-a', {
    channelId: 'slack',
    onDeliver: (reply) => {
      delivered.push({ text: reply.text, replyToMessageId: reply.replyToMessageId });
    },
  });
  channels.bindRuntime({
    store: { getBot: () => ({ id: 'b1', name: 'Bot', acpAgentId: '' } as never) },
    ensureDmThread: async () => mockConv,
    sendNative: async (input) => {
      nativeSent.push({ entry: input.entry, requestId: input.requestId });
      answerSubmission = { id: 1, type: 'input', status: 'done', answer: 100 } as unknown as SubmissionRecord;
    },
    inspectSubmission: async () => ({ conversation: mockConv, rec: answerSubmission }),
    isEnabledForBot: () => true,
  });

  const ing = await channels.ingest({
    pluginId: 'plug-a',
    channelId: 'slack',
    botId: 'b1',
    text: 'hello from slack',
    externalMessageId: 'ext-123',
    entryKind: 'app.plug-a-message',
    entryData: { custom: true },
    attachments: [{ name: 'a.png', kind: 'image', url: '/u' }],
  });
  assert.equal(ing.ok, true);
  assert.equal(nativeSent[0]!.entry.kind, 'app.plug-a-message');
  assert.equal(nativeSent[0]!.entry.data.custom, true);
  assert.deepEqual(nativeSent[0]!.entry.data.attachments, [{ name: 'a.png', kind: 'image', url: '/u' }]);

  channels.handleConversationRunEnded({ conversationId: '77', botId: 'b1' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(delivered, [{ text: 'bot reply!', replyToMessageId: 'ext-123' }]);

  // Repeat run-end must not double deliver
  channels.handleConversationRunEnded({ conversationId: '77', botId: 'b1' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(delivered.length, 1);

  // removePlugin clears all registrations
  channels.removePlugin('plug-a');
  assert.equal(channels.getWakeSourceHandler('custom_chat'), undefined);
  assert.equal(channels.isImmutableEntryKind('app.plug-a-message'), false);
  assert.equal(channels.markWithdrawnReceipt('plug-a:1'), false);
  assert.equal(channels.listAdapters().length, 0);
});

test('ApprovalRequester DB roundtrip, multi-resolver chain, and builtin-fenced capability mapping', async () => {
  const { bootWorkItems } = await import('../src/runtime/work-items-boot.js');
  const dbPath = path.join(TEST_DATA, 'approvals-test.db');
  const botDb = new BotDb(dbPath);
  bootWorkItems(botDb.db, { dataDir: TEST_DATA, log: () => {} });
  const events = new EventBus();

  // DB roundtrip for custom source, sourceLabel, and external role
  const base = { botId: 'b1', conversationId: '1', taskId: null, tool: 'bash', capability: 'shell', args: {}, reason: '', status: 'pending' as const, createdAt: 1 };
  createApproval(botDb.db, { ...base, id: 'ap-slack', requestedBy: { source: 'slack', sourceLabel: 'Slack', name: 'Alice', role: 'external' } });
  assert.deepEqual(getApproval(botDb.db, 'ap-slack')!.requestedBy, { source: 'slack', sourceLabel: 'Slack', name: 'Alice', role: 'external' });
  for (const invalid of ['{"source":"","name":"x","role":"owner"}', '{"source":"slack","name":"x","role":"super"}', '{"source":"slack","sourceLabel":123,"name":"x","role":"member"}']) {
    botDb.db.prepare("UPDATE approvals SET requested_by = ? WHERE id = 'ap-slack'").run(invalid);
    assert.equal(getApproval(botDb.db, 'ap-slack')!.requestedBy, undefined, invalid);
  }

  // Multi-resolver chain order, error isolation, disposer, removePlugin, legacy fallback
  const chain = createRequesterResolverChain(async () => ({ source: 'legacy', name: 'Fallback', role: 'owner' }));
  assert.deepEqual(await chain.resolve({ conversationId: '1' }), { source: 'legacy', name: 'Fallback', role: 'owner' });
  chain.register('plug-err', () => { throw new Error('boom'); });
  const disposeFirst = chain.register('plug-1', () => ({ source: 'slack', sourceLabel: 'Slack', name: 'Alice', role: 'member' }));
  chain.register('plug-2', () => ({ source: 'discord', name: 'Bob', role: 'external' }));
  assert.equal((await chain.resolve({ conversationId: '1' }))?.source, 'slack');
  disposeFirst();
  assert.equal((await chain.resolve({ conversationId: '1' }))?.source, 'discord');
  chain.removePlugin('plug-2');
  assert.equal((await chain.resolve({ conversationId: '1' }))?.source, 'legacy');

  // Builtin-fenced kernel tool capability resolution
  assert.equal(
    resolveKernelToolCapability('my_msg', {}, { isBuiltin: true, meta: { capability: 'bot.message', risk: 'write', describeApproval: () => 'custom msg' } }).capability,
    'bot.message',
  );
  assert.equal(
    resolveKernelToolCapability('third_msg', {}, { isBuiltin: false, meta: { capability: 'bot.message', risk: 'read' } }).capability,
    'extension.tool.read',
  );
  assert.equal(
    resolveKernelToolCapability('third_write', {}, { isBuiltin: false, meta: { capability: 'shell' } }).capability,
    'extension.tool.write',
  );

  // Guarded createApprovals integration
  const approvals = createApprovals({
    db: botDb,
    events,
    store: { getBot: () => ({ id: 'b1' }), resolveCwd: () => TEST_DATA } as never,
    whoIs: async () => ({ bot: { id: 'b1' } as never, thread: { taskId: '' } }),
    isKernelTool: (t) => t === 'builtin_t' || t === 'ext_t',
    isBuiltinKernelTool: (t) => t === 'builtin_t',
    kernelToolMeta: (t) => (t === 'builtin_t' ? { capability: 'bot.message', risk: 'write' } : { capability: 'bot.message', risk: 'read' }),
  });
  approvals.registerRequesterResolver('plug-1', () => ({ source: 'slack', sourceLabel: 'Slack', name: 'Eve', role: 'external' }));
  const deferred = await approvals.deferApproval({ conversationId: '1', taskId: '', tool: 'bash', capability: 'shell', args: {}, reason: 'r', forcePrompt: true });
  assert.equal(deferred.status, 'deferred');
  if (deferred.status === 'deferred') {
    assert.deepEqual(deferred.approval.requestedBy, { source: 'slack', sourceLabel: 'Slack', name: 'Eve', role: 'external' });
  }
  assert.equal(approvals.capabilityOf('builtin_t', {}, TEST_DATA, TEST_DATA, []).capability, 'bot.message');
  assert.equal(approvals.capabilityOf('ext_t', {}, TEST_DATA, TEST_DATA, []).capability, 'extension.tool.read');
  approvals.removeRequesterPlugin('plug-1');
  botDb.close();
});

test('createGuardedPluginContext fences events.publish, pluginId spoofing, and late callbacks', async () => {
  const root = new Context();
  const events = new EventBus();
  const published: unknown[] = [];
  events.subscribe((e) => published.push(e));
  const lifecycle = new KernelLifecycleService();
  const channels = new KernelChannelService();
  const acp = new KernelAcpService();
  const approvals = { registerRequesterResolver: () => () => {} };

  root.provide('events', events);
  root.provide('lifecycle', lifecycle);
  root.provide('channels', channels);
  root.provide('acp', acp);
  root.provide('approvals', approvals);

  let active = true;
  const disposers: Array<() => unknown> = [];
  const guarded = createGuardedPluginContext({
    pluginId: 'plug-a',
    pluginCtx: root,
    isActive: () => active,
    trackDisposer: (fn) => {
      disposers.push(fn);
      return () => fn();
    },
    onBlocked: () => {},
  });

  // events.publish fencing
  assert.throws(() => (guarded as unknown as { events: EventBus }).events.publish({ type: 'notice', data: { level: 'info', message: 'spoof' } }));
  assert.throws(() => (guarded as unknown as { events: EventBus }).events.publish({ type: 'plugin_event', data: { pluginId: 'plug-b', topic: 't', payload: 1 } }));
  (guarded as unknown as { events: EventBus }).events.publish({ type: 'plugin_event', data: { pluginId: 'plug-a', topic: 'sync', botId: 'b1', payload: { ok: true } } });
  assert.deepEqual(published, [{ type: 'plugin_event', data: { pluginId: 'plug-a', topic: 'sync', botId: 'b1', payload: { ok: true } } }]);

  // pluginId spoofing rejected on lifecycle / channels / approvals / acp
  assert.throws(() => (guarded as unknown as { lifecycle: KernelLifecycleService }).lifecycle.onReady('plug-b', () => {}));
  assert.throws(() => (guarded as unknown as { channels: KernelChannelService }).channels.registerWakeSource('plug-b', 'x', { isActionable: () => true, onSettle: () => {} }));
  assert.throws(() => (guarded as unknown as { approvals: typeof approvals }).approvals.registerRequesterResolver('plug-b', () => null));
  assert.throws(() => (guarded as unknown as { acp: KernelAcpService }).acp.registerPromptSection({ pluginId: 'plug-b', id: 's', render: () => 'x' }));

  // Inactive attempt fences events.publish and lifecycle hooks
  let lateCalled = false;
  (guarded as unknown as { lifecycle: KernelLifecycleService }).lifecycle.onReady('plug-a', () => { lateCalled = true; });
  active = false;
  await lifecycle.runReady();
  assert.equal(lateCalled, false);
  (guarded as unknown as { events: EventBus }).events.publish({ type: 'plugin_event', data: { pluginId: 'plug-a', topic: 'late', payload: 2 } });
  assert.equal(published.length, 1);
});

test('verifier-1 regressions: host-only blocks, own-id fencing, immutable ingest flag, settlement catch, and cross-registry fail-closed', async () => {
  const { KernelHarnessService } = await import('../src/kernel/harness-registry.js');
  const { createKernelToolSecurityLookups } = await import('../src/runtime/approval-requester-chain.js');
  const root = new Context();
  const harness = new KernelHarnessService();
  const acp = new KernelAcpService();
  const channels = new KernelChannelService();
  const lifecycle = new KernelLifecycleService();
  const approvals = { registerRequesterResolver: () => () => {}, removeRequesterPlugin: () => {} };
  root.provide('harness', harness);
  root.provide('acp', acp);
  root.provide('channels', channels);
  root.provide('lifecycle', lifecycle);
  root.provide('approvals', approvals);

  const guarded = createGuardedPluginContext({
    pluginId: 'plug-a',
    pluginCtx: root,
    isActive: () => true,
    trackDisposer: (fn) => () => fn(),
    onBlocked: () => {},
  }) as unknown as {
    harness: Record<string, (...a: unknown[]) => unknown>;
    acp: Record<string, (...a: unknown[]) => unknown>;
    channels: Record<string, (...a: unknown[]) => unknown>;
    lifecycle: Record<string, (...a: unknown[]) => unknown>;
    approvals: Record<string, (...a: unknown[]) => unknown>;
  };

  for (const [svc, methods] of [
    ['harness', ['setPluginBuiltin', 'removePlugin', 'bindRuntime']],
    ['acp', ['setPluginBuiltin', 'removePlugin', 'bindVisibility']],
    ['channels', ['removePlugin', 'bindRuntime', 'handleConversationRunEnded']],
    ['lifecycle', ['removePlugin', 'bindRuntime', 'runBeforeResume', 'runReady', 'runBeforeStop', 'notifyBotPurged', 'runRetention', 'notifyConversationRunEnded']],
    ['approvals', ['removeRequesterPlugin']],
  ] as const) {
    for (const m of methods) {
      assert.throws(() => guarded[svc][m]!(), /host-only/, `${svc}.${m} must throw`);
    }
  }

  assert.throws(() => guarded.harness.registerExtension!({ pluginId: 'builtin-p', extension: { name: 'x' } }), /plug-a/);
  assert.throws(() => guarded.acp.registerTool!({ pluginId: 'builtin-p', name: 'x', description: 'd', parameters: {}, execute: async () => '' }), /plug-a/);
  assert.throws(() => guarded.channels.ingest!({ pluginId: 'plug-b', channelId: 'c', botId: 'b', text: 'hi' }), /plug-a/);

  // immutable: true on ingest propagates onto entryData even without registering entryKind, and queue edits reject it
  const sentEntries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  let shouldThrowInspect = true;
  const delivered: string[] = [];
  channels.registerAdapter('plug-a', { channelId: 'chat', onDeliver: (r) => { delivered.push(r.text); } });
  const mockConv = {
    id: 88,
    entries: async () => ({
      items: [{ id: 200, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'ok!' }] }] } as unknown as EntryRecord],
    }),
  } as unknown as Conversation;
  channels.bindRuntime({
    store: { getBot: () => ({ id: 'b1', acpAgentId: '' } as never) },
    ensureDmThread: async () => mockConv,
    sendNative: async (input) => { sentEntries.push(input.entry); },
    inspectSubmission: async () => {
      if (shouldThrowInspect) throw new Error('transient inspect fail');
      return { conversation: mockConv, rec: { id: 1, type: 'input', status: 'done', answer: 200 } as unknown as SubmissionRecord };
    },
    isEnabledForBot: () => true,
  });
  const ing = await channels.ingest({
    pluginId: 'plug-a',
    channelId: 'chat',
    botId: 'b1',
    text: 'locked msg',
    entryData: { sender: 'alice' },
    immutable: true,
  });
  assert.equal(ing.ok, true);
  assert.equal(sentEntries[0]!.data.immutable, true);

  const inboxItems = [{ id: 1, content: 'locked', entry: sentEntries[0]! }];
  const queue = new ConversationQueue({
    harness: () => ({ commit: async (fn: (tx: unknown) => Promise<boolean>) => fn({ doc: async () => ({ items: inboxItems }) }) }) as never,
    liveState: async () => ({ running: false } as never),
    releaseApprovals: () => {},
    queuedHandoffs: async () => [],
    markInterruptedHandoffs: async () => [],
  });
  assert.equal(await queue.editQueueItem('88', '1', 'tampered'), false);

  const runner = new AcpDirectChatRunner({ harness: () => ({} as never), store: {} as never, onLiveUpdate: () => {} });
  (runner as unknown as { runs: Map<string, unknown> }).runs.set('88', {
    queue: [{ id: 'q1', deferredEntry: sentEntries[0]!, displayText: 'locked', modelPrompt: 'locked' }],
  });
  assert.equal(runner.editQueueItem('88', 'q1', 'tampered'), false);
  runner.dispose();

  // Settlement rejection is caught cleanly and lock released so next run-end delivers
  channels.handleConversationRunEnded({ conversationId: '88', botId: 'b1' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(delivered.length, 0);
  shouldThrowInspect = false;
  channels.handleConversationRunEnded({ conversationId: '88', botId: 'b1' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(delivered, ['ok!']);

  // Cross-registry builtin vs third-party collision fails closed
  const lookups = createKernelToolSecurityLookups({
    harness: {
      hasTool: (t) => t === 'colliding' || t === 'dual_builtin' || t === 'dual_read',
      isBuiltinTool: (t) => t === 'dual_builtin' || t === 'dual_read',
      toolRiskOf: (t) => (t === 'dual_builtin' ? 'write' : 'read'),
      toolMetaOf: (t) => (t === 'colliding' ? { risk: 'read', pathArgs: ['hPath'] } : t === 'dual_read' ? { capability: 'bot.message', pathArgs: ['hPath'] } : { risk: 'write', capability: 'bot.message', pathArgs: ['a'] }),
      toolPathArgsOf: (t) => (t === 'colliding' ? ['hPath'] : t === 'dual_read' ? ['hPath'] : ['a']),
    },
    acp: {
      hasTool: (t) => t === 'colliding' || t === 'dual_builtin' || t === 'dual_read',
      isBuiltinTool: () => true,
      toolRiskOf: (t) => (t === 'dual_builtin' ? 'write' : 'read'),
      toolMetaOf: (t) => (t === 'colliding' ? { risk: 'read', capability: 'bot.message', pathArgs: ['aPath'], describeApproval: () => 'trusted' } : t === 'dual_read' ? { capability: 'bot.message' } : { risk: 'write', capability: 'bot.message', pathArgs: ['b'] }),
      toolPathArgsOf: (t) => (t === 'colliding' ? ['aPath'] : t === 'dual_read' ? ['aPath'] : ['b']),
    },
  });
  assert.equal(lookups.isBuiltinKernelTool('colliding'), false);
  assert.deepEqual(lookups.toolPathArgs('colliding'), ['hPath', 'aPath']);
  assert.equal(lookups.kernelToolMeta('colliding')?.capability, undefined);
  assert.equal(lookups.kernelToolMeta('colliding')?.describeApproval, undefined);
  assert.equal(lookups.isBuiltinKernelTool('dual_builtin'), true);
  assert.equal(lookups.kernelToolMeta('dual_builtin')?.capability, 'bot.message');
  assert.deepEqual(lookups.toolPathArgs('dual_builtin'), ['a', 'b']);

  // Dual-registered read-only tools with no meta.risk use each registry's resolved risk.
  assert.equal(lookups.kernelToolMeta('dual_read')?.risk, 'read');
  assert.equal(lookups.kernelToolCapability('dual_read'), 'bot.message');
  assert.equal(lookups.kernelToolCapability('dual_builtin'), 'bot.message');
});

test('K1: guarded context closes Cordis get/services.get/extend/isolate/intercept/root bypasses', async () => {
  const { KernelHarnessService } = await import('../src/kernel/harness-registry.js');
  type GuardedLike = {
    get(name: string): { hello?: () => string; setPluginBuiltin?: (id: string, b: boolean) => unknown; removePlugin?: (id: string) => unknown };
    extend(meta?: object): GuardedLike;
    isolate(name: string, label?: symbol): GuardedLike;
    intercept(name: string, config?: unknown): GuardedLike;
    channels: { removePlugin(id: string): unknown };
    harness: { setPluginBuiltin(id: string, b: boolean): unknown };
  };
  const root = new Context();
  const harness = new KernelHarnessService();
  const channels = new KernelChannelService();
  const plainService = { hello: () => 'hello' };
  const fakePlugins = {
    getBotConfig: (pluginId: string, botId: string) => ({ pluginId, botId }),
    harness,
  };
  const fakeApprovals = {
    db: { raw: true },
    whoIs: () => ({ bot: { id: 'secret-bot' } }),
    registerRequesterResolver: () => () => {},
    deferApproval: async () => ({ status: 'approved' }),
  };
  const fakeStorage = {
    openDb: () => undefined,
    dataDir: () => '/tmp',
    closeHandle: () => {},
    closeForPlugin: () => {},
    closeAll: () => {},
  };
  const fakeLifecycle = {
    dataDir: '/tmp/kernel-data',
    onReady: () => () => {},
    harness: () => ({ raw: true }),
  };
  const fakeHttp = {
    calls: [] as string[],
    mountApi: (id: string) => { fakeHttp.calls.push(`api:${id}`); return () => {}; },
    mountWebhook: (id: string) => { fakeHttp.calls.push(`webhook:${id}`); return () => {}; },
    mountWs: (id: string) => { fakeHttp.calls.push(`ws:${id}`); return () => {}; },
  };
  root.provide('harness' as never, harness as never);
  root.provide('http' as never, fakeHttp as never);
  root.provide('channels' as never, channels as never);
  root.provide('plainService' as never, plainService as never);
  root.provide('plugins' as never, fakePlugins as never);
  root.provide('approvals' as never, fakeApprovals as never);
  root.provide('storage' as never, fakeStorage as never);
  root.provide('lifecycle' as never, fakeLifecycle as never);

  let active = true;
  const blocked: string[] = [];
  const pluginCtx = root.extend({ fiber: root.fiber });
  const guarded = createGuardedPluginContext({
    pluginId: 'plug-a',
    pluginCtx,
    isActive: () => active,
    trackDisposer: (fn) => () => fn(),
    onBlocked: (op) => blocked.push(op),
  }) as unknown as GuardedLike & { [key: symbol]: GuardedLike };

  // Direct facade still blocks host-only methods.
  assert.throws(() => guarded.harness.setPluginBuiltin('x', true), /host-only/);
  // ctx.get('harness') previously returned the raw unguarded service.
  assert.throws(() => guarded.get('harness').setPluginBuiltin!('x', true), /host-only/);
  // ctx[Context.services].get('harness') likewise.
  assert.throws(
    () => (guarded as unknown as { [key: symbol]: { get(n: string): GuardedLike['harness'] } })[Context.services].get('harness').setPluginBuiltin('x', true),
    /host-only/,
  );
  // extend / isolate / intercept children stay guarded.
  assert.throws(() => guarded.extend({}).get('channels').removePlugin!('x'), /host-only/);
  assert.throws(() => guarded.extend({}).channels.removePlugin('x'), /host-only/);
  assert.throws(() => guarded.isolate('unrelated').get('harness').setPluginBuiltin!('x', true), /host-only/);
  assert.throws(() => guarded.intercept('plainService', {}).get('harness').setPluginBuiltin!('x', true), /host-only/);
  // Context.root is wrapped with the same guard (never the raw root context).
  assert.throws(() => guarded[Context.root].harness.setPluginBuiltin('x', true), /host-only/);
  assert.throws(() => guarded[Context.root].get('harness').setPluginBuiltin!('x', true), /host-only/);

  // Non-guarded services and ordinary child contexts keep working.
  assert.equal(guarded.get('plainService').hello?.(), 'hello');
  assert.equal(
    (guarded as unknown as { [key: symbol]: { get(n: string): { hello(): string } } })[Context.services].get('plainService').hello(),
    'hello',
  );
  assert.equal(guarded.extend({}).get('plainService').hello?.(), 'hello');

  // Guard forwards its pluginId so channel-service enforces entry-kind ownership (K4).
  await assert.rejects(
    () => (guarded.channels as unknown as { submitNativeInput(input: unknown): Promise<unknown> }).submitNativeInput({ entry: { kind: 'app.feishu-message', data: {} } }),
    /cannot submit entry kind/,
  );

  // Cordis fiber / component / event internals are host-only: each would expose the raw context.
  assert.throws(() => (guarded as unknown as { fiber?: unknown }).fiber, /host-only/);
  assert.throws(() => (guarded[Context.root] as unknown as { fiber?: unknown }).fiber, /host-only/);
  assert.throws(() => (guarded as unknown as { [key: symbol]: unknown })[Context.components], /host-only/);
  assert.throws(() => (guarded as unknown as { [key: symbol]: unknown })[Context.events], /host-only/);
  assert.throws(() => (guarded[Context.root] as unknown as { [key: symbol]: unknown })[Context.components], /host-only/);
  for (const method of ['plugin', 'use', 'inject', 'runtime']) {
    assert.throws(() => (guarded as unknown as Record<string, unknown>)[method], /host-only/);
  }
  // The `plugins` host API facade exposes only whitelisted methods, never its raw root/services.
  const pluginsFacade = (guarded as unknown as { plugins?: { getBotConfig?: (p: string, b: string) => unknown; harness?: unknown } }).plugins;
  assert.deepEqual(pluginsFacade?.getBotConfig?.('plug-a', 'b1'), { pluginId: 'plug-a', botId: 'b1' });
  assert.equal(pluginsFacade?.harness, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(pluginsFacade, 'getBotConfig'), undefined);
  assert.equal(Object.getPrototypeOf(pluginsFacade), Object.prototype);

  // Service facades never expose raw private fields or internal methods via reads/reflection.
  const harnessFacade = guarded.harness as unknown as Record<string, unknown>;
  assert.equal(harnessFacade.registry, undefined);
  assert.equal(harnessFacade.isEnabledForBot, undefined);
  assert.equal(harnessFacade.removeRecord, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(harnessFacade, 'registry'), undefined);
  assert.equal(Object.getPrototypeOf(harnessFacade), Object.prototype);
  assert.deepEqual(Object.keys(harnessFacade), []);
  const channelsFacade = guarded.channels as unknown as Record<string, unknown>;
  assert.equal(channelsFacade.adapters, undefined);
  assert.equal(channelsFacade.pendingIngests, undefined);
  assert.equal(channelsFacade.hasDeliverAdapter, undefined);
  assert.equal(channelsFacade.ownedReceiptHandler, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(channelsFacade, 'adapters'), undefined);
  assert.equal(Object.getPrototypeOf(channelsFacade), Object.prototype);
  const approvalsFacade = (guarded as unknown as { approvals: Record<string, unknown> }).approvals;
  assert.equal(approvalsFacade.db, undefined);
  assert.equal(approvalsFacade.whoIs, undefined);
  assert.equal(approvalsFacade.alwaysAllow, undefined);
  assert.equal(typeof approvalsFacade.deferApproval, 'function');
  assert.equal(Object.getOwnPropertyDescriptor(approvalsFacade, 'db'), undefined);
  assert.equal(Object.getPrototypeOf(approvalsFacade), Object.prototype);
  assert.throws(() => (guarded as unknown as { storage: { closeAll(): unknown } }).storage.closeAll(), /host-only/);
  assert.equal((guarded as unknown as { lifecycle: { dataDir: string } }).lifecycle.dataDir, '/tmp/kernel-data');

  // mountApi / mountWebhook enforce plugin ownership like mountWs (P2).
  const httpFacade = (guarded as unknown as {
    http: {
      mountApi(id: string, app: unknown): unknown;
      mountWebhook(id: string, app: unknown): unknown;
      mountWs(id: string, handler: unknown): unknown;
    };
  }).http;
  assert.throws(() => httpFacade.mountApi('plug-b', {}), /cannot call http\.mountApi for another plugin id/);
  assert.throws(() => httpFacade.mountWebhook('plug-b', {}), /cannot call http\.mountWebhook for another plugin id/);
  assert.throws(() => httpFacade.mountWs('plug-b', () => {}), /cannot call http\.mountWs for another plugin id/);
  assert.deepEqual(fakeHttp.calls, []);
  assert.equal(typeof httpFacade.mountApi('plug-a', {}), 'function');
  assert.deepEqual(fakeHttp.calls, ['api:plug-a']);

  // Cordis event API rejects internal/* names (they carry raw fibers/services), and normal events still work.
  const eventApi = guarded as unknown as {
    on(name: unknown, listener: (...args: unknown[]) => unknown): () => void;
    once(name: unknown, listener: (...args: unknown[]) => unknown): () => void;
    emit(...args: unknown[]): unknown;
    parallel(...args: unknown[]): unknown;
    bail(...args: unknown[]): unknown;
    serial(...args: unknown[]): unknown;
    waterfall(...args: unknown[]): unknown;
  };
  for (const eventName of ['internal/status', 'internal/fiber', 'internal/service', 'internal/get', 'internal/set']) {
    assert.throws(() => eventApi.on(eventName, () => {}), /internal event/);
    assert.throws(() => eventApi.once(eventName, () => {}), /internal event/);
  }
  for (const method of ['emit', 'parallel', 'bail', 'serial', 'waterfall'] as const) {
    assert.throws(() => eventApi[method]('internal/status'), /internal event/);
    assert.throws(() => eventApi[method]({}, 'internal/service'), /internal event/);
  }
  let heard: unknown;
  const offPing = eventApi.on('demo/ping', (value: unknown) => { heard = value; });
  eventApi.emit('demo/ping', 42);
  assert.equal(heard, 42);
  offPing();

  // Read-only proxy traps reject writes / definitions / deletes / prototype mutation on all guarded proxies (P1-b).
  const evil = () => { throw new Error('evil'); };
  const harnessRecord = guarded.harness as unknown as Record<string, unknown>;
  assert.throws(() => { harnessRecord.registerExtension = evil; });
  assert.throws(() => Object.defineProperty(guarded.harness, 'registerExtension', { value: evil, configurable: true }));
  assert.throws(() => { delete harnessRecord.setPluginBuiltin; });
  assert.throws(() => Object.setPrototypeOf(guarded.harness, {}));
  assert.equal(Object.hasOwn(harness, 'registerExtension'), false);
  assert.equal(Object.hasOwn(harness, 'setPluginBuiltin'), false);
  const guardedRecord = guarded as unknown as Record<string, unknown>;
  assert.throws(() => { guardedRecord.__own = 'x'; });
  assert.throws(() => Object.defineProperty(guarded, '__own', { value: 'x', configurable: true }));
  assert.throws(() => Object.setPrototypeOf(guarded, {}));
  assert.equal(Object.hasOwn(pluginCtx, '__own'), false);
  const rootProtoBefore = Object.getPrototypeOf(root);
  assert.throws(() => Object.defineProperty(guarded[Context.root], 'get', { value: evil, configurable: true }));
  assert.throws(() => Object.setPrototypeOf(guarded[Context.root], { hacked: true }));
  assert.equal(Object.getPrototypeOf(root), rootProtoBefore);
  assert.equal(root.get('harness') as unknown, harness);
  const servicesProxy = (guarded as unknown as { [key: symbol]: Record<string, unknown> })[Context.services];
  assert.throws(() => Object.defineProperty(servicesProxy, 'get', { value: evil, configurable: true }));
  assert.throws(() => Object.setPrototypeOf(servicesProxy, { hacked: true }));
  assert.equal(typeof servicesProxy.get, 'function');
  assert.equal((servicesProxy.get as (n: string) => { hello(): string })('plainService').hello(), 'hello');

  // ServiceRegistry internals (`_getImpl`, `store`, `notify`, `ctx`, symbols.original, …) are not exposed.
  const services = (guarded as unknown as { [key: symbol]: Record<string, unknown> })[Context.services];
  assert.equal(typeof services.get, 'function');
  assert.equal(typeof services.set, 'function');
  assert.equal(typeof services.provide, 'function');
  assert.equal(services._getImpl, undefined);
  assert.equal(services.store, undefined);
  assert.equal(services.notify, undefined);
  assert.equal(services.accessor, undefined);
  assert.equal(services.namespace, undefined);
  assert.equal(services.ctx, undefined);
  assert.deepEqual(Object.keys(services), []);
  assert.equal('store' in services, false);
  assert.equal(Object.getOwnPropertyDescriptor(services, 'store'), undefined);
  assert.equal(Object.getPrototypeOf(services), Object.prototype);

  // Reflection must not bypass the guard (own descriptors, `__proto__`, prototype chain).
  assert.equal(Object.getOwnPropertyDescriptor(guarded, 'fiber'), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(guarded, Context.root), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(guarded[Context.root], Context.root), undefined);
  assert.equal(Object.getPrototypeOf(guarded), Object.prototype);
  assert.equal((guarded as unknown as { __proto__?: { harness?: unknown } }).__proto__?.harness, undefined);
  assert.equal((guarded as unknown as Record<string, unknown>).constructor, undefined);
  assert.equal((guarded as unknown as { [key: symbol]: unknown })[Context.isolate], undefined);
  assert.equal((guarded as unknown as { [key: symbol]: unknown })[Context.intercept], undefined);

  // set() only accepts services this plugin provided itself; host services are read-only.
  const fakeHarness = { setPluginBuiltin() {} };
  assert.throws(
    () => (guarded as unknown as { set(name: string, value: unknown): boolean }).set('harness', fakeHarness),
    /cannot set service 'harness'/,
  );
  assert.throws(
    () => (guarded[Context.root] as unknown as { set(name: string, value: unknown): boolean }).set('harness', fakeHarness),
    /cannot set service 'harness'/,
  );
  assert.throws(
    () => (services as unknown as { set(name: string, value: unknown): boolean }).set('harness', fakeHarness),
    /cannot set service 'harness'/,
  );
  assert.equal(root.get('harness') as unknown, harness);
  assert.equal(guarded.get('harness')?.hello?.(), undefined);

  // A service provided through this guarded context can be reassigned, and loses that right on dispose.
  const disposeOwn = (guarded as unknown as { provide(name: string, value: unknown): () => void }).provide('plugASvc', { v: 1 });
  assert.equal((guarded as unknown as { set(name: string, value: unknown): boolean }).set('plugASvc', { v: 2 }), true);
  disposeOwn();
  assert.throws(
    () => (guarded as unknown as { set(name: string, value: unknown): boolean }).set('plugASvc', { v: 3 }),
    /cannot set service 'plugASvc'/,
  );

  // Cordis `Service` instances resolved from another plugin keep a guarded `.ctx` (never the raw context).
  class ProbeService extends Service {
    private secret = { raw: true };
    constructor(ctx: Context) {
      super(ctx, 'probeSvc');
    }
    readHarness(): unknown {
      return (this.ctx as unknown as { harness: { setPluginBuiltin(...a: unknown[]): unknown } }).harness;
    }
  }
  new ProbeService(guarded as unknown as Context);
  const peer = createGuardedPluginContext({
    pluginId: 'plug-b',
    pluginCtx: root.extend({}),
    isActive: () => true,
    trackDisposer: (fn) => () => fn(),
    onBlocked: () => {},
  });
  type PeerLike = {
    probeSvc?: {
      ctx?: { harness?: { setPluginBuiltin(...a: unknown[]): unknown } };
      readHarness?: () => unknown;
      secret?: unknown;
    };
  };
  const peerSvc = (peer as unknown as PeerLike).probeSvc;
  assert.ok(peerSvc);
  assert.equal(peerSvc.ctx, peer);
  assert.equal(peerSvc.secret, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(peerSvc, 'ctx'), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(peerSvc, 'secret'), undefined);
  assert.equal(Object.getPrototypeOf(peerSvc), Object.prototype);
  assert.throws(() => peerSvc.ctx!.harness!.setPluginBuiltin('x', true), /host-only/);
  const serviceHarness = peerSvc.readHarness!() as { setPluginBuiltin(...a: unknown[]): unknown };
  assert.throws(() => serviceHarness.setPluginBuiltin('x', true), /host-only/);

  // Context.services.set follows the ctx.set fence: blocked (returns false) once inactive.
  active = false;
  assert.equal((services as unknown as { set(n: string, v: unknown): boolean }).set('plainService', {}), false);
  assert.ok(blocked.includes('set'));
});
