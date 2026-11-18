import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// In-process server + throwaway data dir; no listener, no network, no model call. `src/config.ts` reads the
// data dir when it is first imported, so both knobs are set before the dynamic import below.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-uploads-delete-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botUploadsDir } = await import('../src/config.js');
const { parseUploadUrl, invalidateUploadsIndex } = await import('../src/media/uploads-gc.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const owner = platform.store.createBot({ name: 'UploadsOwner' });
const other = platform.store.createBot({ name: 'UploadsOther' });
const dm = await platform.ensureDmThread(owner.id);
const conversationId = String(dm.id);

/** A real PNG inside the bot's workspace, so `send_file` accepts it. */
function sourceFile(name: string): string {
  const root = platform.ensureHome(owner.id);
  const file = path.join(root, name);
  fs.writeFileSync(file, PNG);
  return file;
}

/** Deliver one file through the real `send_file` path; returns the entry id and the stored name. */
async function deliver(name: string): Promise<{ entryId: string; storedName: string; url: string }> {
  const result = await platform.sendFile({
    botId: owner.id,
    conversationId,
    rawPath: sourceFile(name),
    caption: '',
  });
  assert.equal(result.ok, true, `send_file failed: ${result.message}`);
  const entries = (await platform.transcriptWindow(conversationId, 200)).entries;
  const entry = [...entries].reverse().find((candidate) => candidate.role === 'bot-file');
  assert.ok(entry, 'a bot-file entry was written');
  const attachment = entry!.attachments?.[0];
  assert.ok(attachment, 'the delivery carries one attachment');
  const parsed = parseUploadUrl(attachment!.url);
  assert.ok(parsed, `unexpected attachment url ${attachment!.url}`);
  return { entryId: entry!.id, storedName: parsed!.storedName, url: attachment!.url };
}

const deleteAttachment = (conversation: string, entryId: string, index: number | string) =>
  app.request(`/api/threads/${conversation}/entries/${entryId}/attachments/${index}`, { method: 'DELETE' });

const fileExists = (botId: string, storedName: string): boolean =>
  fs.existsSync(path.join(botUploadsDir(botId), storedName));

/** The attachment list the transcript hands the UI for one entry. */
async function attachmentsOf(entryId: string): Promise<Array<{ name: string; url: string }> | undefined> {
  const entries = (await platform.transcriptWindow(conversationId, 200)).entries;
  return entries.find((entry) => entry.id === entryId)?.attachments;
}

/** Drop the in-memory "this attachment was deleted" index — what a process restart leaves behind (D115). */
function forgetAttachmentIndexCache(): void {
  const live = (platform as unknown as { live: { hiddenAttachments: Map<string, Map<string, Set<number>>> } }).live;
  live.hiddenAttachments.clear();
}

test('删除单个附件：消息里不再显示，磁盘文件一并删除', async () => {
  const delivery = await deliver('single.png');
  assert.equal(fileExists(owner.id, delivery.storedName), true, 'the copy exists before the delete');
  assert.equal((await attachmentsOf(delivery.entryId))?.length, 1);

  const response = await deleteAttachment(conversationId, delivery.entryId, 0);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; fileDeleted: boolean; otherReferences: number };
  assert.equal(body.ok, true);
  assert.equal(body.fileDeleted, true, 'nothing else referenced it, so the file goes');
  assert.equal(body.otherReferences, 0);
  assert.equal(fileExists(owner.id, delivery.storedName), false, 'the stored copy is gone');

  // The delivery carried no caption, so the whole bubble stops rendering rather than leaving an empty card.
  assert.equal(await attachmentsOf(delivery.entryId), undefined);
});

test('被转发时只移除这条引用，磁盘文件保留（另一条消息还引用它）', async () => {
  const delivery = await deliver('forwarded.png');

  // A forwarded message keeps the same URL: append a second delivery entry that points at the same stored file.
  let forwardedId = '';
  await platform.harnessInstance.commit(async (tx) => {
    const appended = await tx.appendEntry(
      Number(conversationId) as never,
      {
        kind: 'app.bot-file',
        data: { attachments: [{ name: 'forwarded.png', kind: 'image', url: delivery.url, bytes: PNG.length }], at: Date.now() },
      } as never,
    );
    forwardedId = String(appended?.id ?? '');
  }, BACKGROUND_CONTEXT);
  assert.ok(forwardedId, 'the forwarded entry has an id');
  assert.equal(fileExists(owner.id, delivery.storedName), true);

  const response = await deleteAttachment(conversationId, delivery.entryId, 0);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; fileDeleted: boolean; otherReferences: number };
  assert.equal(body.fileDeleted, false, 'a shared file must not be unlinked');
  assert.ok(body.otherReferences >= 1, `expected the other reference to be seen, got ${body.otherReferences}`);
  assert.equal(fileExists(owner.id, delivery.storedName), true, 'the other message can still download it');

  assert.equal(await attachmentsOf(delivery.entryId), undefined, 'the deleted one stops rendering');
  assert.equal((await attachmentsOf(forwardedId))?.length, 1, 'the forwarded one keeps showing');
});

test('重启后的第一次读也不显示已删除的附件（文件还在，只靠墓碑判定）', async () => {
  const delivery = await deliver('restart.png');
  // Second reference keeps the file on disk, so presence alone cannot hide the deleted slot: only the tombstone can.
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(
      Number(conversationId) as never,
      {
        kind: 'app.bot-file',
        data: { attachments: [{ name: 'restart.png', kind: 'image', url: delivery.url, bytes: PNG.length }], at: Date.now() },
      } as never,
    );
  }, BACKGROUND_CONTEXT);
  assert.equal((await deleteAttachment(conversationId, delivery.entryId, 0)).status, 200);
  assert.equal(fileExists(owner.id, delivery.storedName), true);

  // A fresh process has never read this conversation: the deletion index starts empty. The tombstone sits *after*
  // the entry it removes, so the very first read must already hide it — otherwise a restart resurrects the file.
  forgetAttachmentIndexCache();
  assert.equal(await attachmentsOf(delivery.entryId), undefined, 'the first read after a restart must hide it');
  assert.equal(await attachmentsOf(delivery.entryId), undefined, 'and every later read too');
});

test('重复删除同一个附件：幂等成功，不 500，不重复写记录', async () => {
  const delivery = await deliver('twice.png');
  const first = await deleteAttachment(conversationId, delivery.entryId, 0);
  assert.equal(first.status, 200);

  const second = await deleteAttachment(conversationId, delivery.entryId, 0);
  assert.equal(second.status, 200, 'a repeat delete is not an error');
  const body = (await second.json()) as { ok: boolean; alreadyRemoved?: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.alreadyRemoved, true);

  // Two DELETE calls, one tombstone: count the removal records in the raw history.
  const conversation = await platform.harnessInstance.conversation(Number(conversationId) as never, BACKGROUND_CONTEXT);
  const page = await conversation!.entries({ order: 'descending' }, 200, undefined, BACKGROUND_CONTEXT);
  const tombstones = page.items.filter(
    (record) =>
      record.kind === 'app.bot-file-removed' &&
      String((record.data as { targetEntryId?: unknown } | undefined)?.targetEntryId) === delivery.entryId,
  );
  assert.equal(tombstones.length, 1, 'a repeat delete writes no second removal record');
  assert.equal(await attachmentsOf(delivery.entryId), undefined, 'and still nothing renders');
});

test('序号越界 / 条目不存在 / 不是 bot-file：明确的 4xx + 中文 message', async () => {
  const delivery = await deliver('bounds.png');

  const outOfRange = await deleteAttachment(conversationId, delivery.entryId, 9);
  assert.equal(outOfRange.status, 400);
  const outOfRangeBody = (await outOfRange.json()) as { error: string; code: string };
  assert.equal(outOfRangeBody.code, 'index_out_of_range');
  assert.match(outOfRangeBody.error, /越界/);

  const negative = await deleteAttachment(conversationId, delivery.entryId, -1);
  assert.equal(negative.status, 400);

  const missing = await deleteAttachment(conversationId, '999999', 0);
  assert.equal(missing.status, 404);
  assert.match(((await missing.json()) as { error: string }).error, /条目不存在/);

  // A plain chat entry has no attachments at all: the same route must refuse it, not delete anything.
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(
      Number(conversationId) as never,
      {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text: 'not a file' }] }],
        data: { text: 'not a file', author: 'assistant' },
      } as never,
    );
  }, BACKGROUND_CONTEXT);
  const chatEntry = (await platform.transcriptWindow(conversationId, 200)).entries.at(-1);
  assert.ok(chatEntry);
  const notAFile = await deleteAttachment(conversationId, chatEntry!.id, 0);
  assert.equal(notAFile.status, 400);
  assert.equal(((await notAFile.json()) as { code: string }).code, 'not_a_bot_file');

  const badConversation = await deleteAttachment('abc', delivery.entryId, 0);
  assert.equal(badConversation.status, 400);
  const unknownConversation = await deleteAttachment('999999', delivery.entryId, 0);
  assert.equal(unknownConversation.status, 404);
});

test('别的 Bot 的附件：403，且文件保留', async () => {
  const delivery = await deliver('foreign.png');
  // A real file in the *other* bot's uploads dir, referenced from this conversation's entry.
  const foreignDir = botUploadsDir(other.id);
  fs.mkdirSync(foreignDir, { recursive: true });
  const foreignName = 'f'.repeat(32) + '.png';
  fs.writeFileSync(path.join(foreignDir, foreignName), PNG);
  invalidateUploadsIndex(other.id);

  let foreignEntryId = '';
  await platform.harnessInstance.commit(async (tx) => {
    const appended = await tx.appendEntry(
      Number(conversationId) as never,
      {
        kind: 'app.bot-file',
        data: {
          attachments: [
            { name: 'foreign.png', kind: 'image', url: `/api/bots/${other.id}/uploads/${foreignName}`, bytes: PNG.length },
          ],
          at: Date.now(),
        },
      } as never,
    );
    foreignEntryId = String(appended?.id ?? '');
  }, BACKGROUND_CONTEXT);

  const response = await deleteAttachment(conversationId, foreignEntryId, 0);
  assert.equal(response.status, 403, 'a conversation may only delete its own bot\'s attachments');
  assert.match(((await response.json()) as { error: string }).error, /不属于当前 Bot/);
  assert.equal(fileExists(other.id, foreignName), true, 'the other bot\'s file is untouched');

  // The legitimate delivery of this bot is still deletable, proving the check is about ownership, not a blanket拒.
  const own = await deleteAttachment(conversationId, delivery.entryId, 0);
  assert.equal(own.status, 200);
});
