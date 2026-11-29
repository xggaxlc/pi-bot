import assert from 'node:assert/strict';
import test from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { BOT_FILE_REMOVED_KIND } from '../src/media/outbound-files.js';
import { invalidateUploadsIndex } from '../src/media/uploads-gc.js';
import { createAttachmentTombstoneCache } from '../src/runtime/live-view-tombstones.js';

function tombstone(
  conversationId: number,
  targetEntryId: string,
  index: number,
): EntryRecord {
  return {
    id: `tombstone-${targetEntryId}-${index}`,
    conversationId,
    kind: BOT_FILE_REMOVED_KIND,
    data: { targetEntryId, index, name: `file-${index}.png`, storedName: `stored-${index}.png`, at: 1 },
  } as unknown as EntryRecord;
}

test('warmAttachmentTombstones + attachmentsFor 按原始下标隐藏，后一张不会顶到被删槽位', () => {
  const cache = createAttachmentTombstoneCache();
  const conversationId = '42';
  cache.warmAttachmentTombstones([tombstone(42, 'entry-a', 1)]);
  const kept = cache.attachmentsFor(conversationId, 'entry-a', [
    { name: 'a0.png', kind: 'image', url: 'https://example.test/a0.png' },
    { name: 'a1.png', kind: 'image', url: 'https://example.test/a1.png' },
    { name: 'a2.png', kind: 'image', url: 'https://example.test/a2.png' },
  ]);
  assert.deepEqual(
    kept?.map((item) => item.name),
    ['a0.png', 'a2.png'],
    'index 1 被墓碑隐藏后，index 2 必须仍按原下标保留，不能滑进被删槽',
  );
  assert.equal(cache.isAttachmentHidden(conversationId, 'entry-a', 1), true);
  assert.equal(cache.isAttachmentHidden(conversationId, 'entry-a', 0), false);
});

test('未 gravestone 的外链 / blob URL 不得被当成“文件已不在磁盘”丢掉', () => {
  const cache = createAttachmentTombstoneCache();
  const raw = [
    { name: 'remote.png', kind: 'image' as const, url: 'https://cdn.example.test/remote.png' },
    { name: 'preview.png', kind: 'image' as const, url: 'blob:http://localhost/preview' },
  ];
  const kept = cache.attachmentsFor('cid-1', 'entry-b', raw);
  assert.deepEqual(kept, raw);
});

test('畸形墓碑被忽略；磁盘上已不存在的本站 uploads 会被 attachmentsFor 丢掉', () => {
  invalidateUploadsIndex();
  const cache = createAttachmentTombstoneCache();
  cache.warmAttachmentTombstones([
    { id: 'bad', conversationId: 7, kind: BOT_FILE_REMOVED_KIND, data: { index: 0 } } as unknown as EntryRecord,
    { id: 'ok', conversationId: 7, kind: 'app.chat', data: { targetEntryId: 'e7', index: 0 } } as unknown as EntryRecord,
  ]);
  assert.equal(cache.isAttachmentHidden('7', 'e7', 0), false, '畸形或缺 kind 的记录不得写入隐藏缓存');

  const missing = cache.attachmentsFor('7', 'e7', [
    { name: 'gone.png', kind: 'image', url: '/api/bots/tombstone-probe-bot/uploads/definitely-missing-xyz.png' },
    { name: 'kept-remote.png', kind: 'image', url: 'https://cdn.example.test/kept.png' },
  ]);
  assert.deepEqual(keptNames(missing), ['kept-remote.png']);
});

function keptNames(items: Array<{ name: string }> | undefined): string[] {
  return (items ?? []).map((item) => item.name);
}

test('markAttachmentHidden 忽略非法下标，attachmentsFor 在全部隐藏后返回 undefined', () => {
  const cache = createAttachmentTombstoneCache();
  cache.markAttachmentHidden('c', 'e', -1);
  cache.markAttachmentHidden('c', 'e', 0.5);
  cache.markAttachmentHidden('', 'e', 0);
  assert.equal(cache.isAttachmentHidden('c', 'e', 0), false);
  cache.markAttachmentHidden('c', 'e', 0);
  assert.equal(
    cache.attachmentsFor('c', 'e', [{ name: 'only.png', kind: 'image', url: 'https://example.test/only.png' }]),
    undefined,
  );
});
