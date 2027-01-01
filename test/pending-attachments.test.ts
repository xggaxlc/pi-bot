import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// 附件桶是纯数据规则（不碰 React、不碰 URL.createObjectURL），根测试运行器能直接 import：
// 文件里没有 DOM 类型的运行时依赖。与 test/drafts.test.ts 同一套做法。
const {
  EMPTY_ATTACHMENTS,
  NO_BOT_BUCKET,
  attachmentBucketKey,
  readAttachments,
  removeAttachment,
  takeAttachments,
  writeAttachments,
} = await importWeb('features/chat/lib/pendingAttachments');

interface Pending {
  id: string;
  file: { name: string };
  previewUrl?: string;
}

const item = (id: string, previewUrl?: string): Pending => ({
  id,
  file: { name: `${id}.txt` },
  previewUrl,
});

type Buckets = Map<string, Pending[]>;

const start = (): Buckets => new Map();

// ------------------------------------------------------------------ key

test('bucket key is the bot id, with a sentinel for "no active bot"', () => {
  assert.equal(attachmentBucketKey('bot-a'), 'bot-a');
  // 无 activeBot 时的兜底桶：不能是空串 / undefined 的字符串化，否则会和真 Bot 撞。
  assert.equal(attachmentBucketKey(undefined), NO_BOT_BUCKET);
  assert.equal(attachmentBucketKey(null), NO_BOT_BUCKET);
  assert.equal(attachmentBucketKey('   '), NO_BOT_BUCKET);
  assert.notEqual(NO_BOT_BUCKET, 'undefined');
});

// ------------------------------------------------------------------ 存取 / 切换

test('attachments of two bots stay in their own buckets', () => {
  let buckets = start();
  buckets = writeAttachments(buckets, 'bot-a', [item('a1')]);
  buckets = writeAttachments(buckets, 'bot-b', [item('b1'), item('b2')]);

  assert.deepEqual(readAttachments(buckets, 'bot-a').map((f) => f.id), ['a1']);
  assert.deepEqual(readAttachments(buckets, 'bot-b').map((f) => f.id), ['b1', 'b2']);
});

test('switching bots swaps the visible list, and switching back brings it back', () => {
  // 模拟「A 加附件 → 切 B 看不到 → 切回 A 还在」：每次渲染都按当前 botId 从桶里读。
  let buckets = start();
  buckets = writeAttachments(buckets, 'bot-a', [item('a1', 'blob:a1')]);

  const onA = readAttachments(buckets, 'bot-a');
  assert.equal(onA.length, 1);

  const onB = readAttachments(buckets, 'bot-b');
  assert.equal(onB.length, 0, 'bot B must not see what was added while bot A was active');
  assert.equal(onB, EMPTY_ATTACHMENTS, 'a bot without attachments reads the shared empty list');

  const backOnA = readAttachments(buckets, 'bot-a');
  assert.equal(backOnA.length, 1, 'switching away must not drop the attachments');
  assert.equal(backOnA[0].previewUrl, 'blob:a1', 'the preview URL is kept alive across switches');
});

test('writing a bot list does not mutate the previous map (React needs a new reference)', () => {
  const before = writeAttachments(start(), 'bot-a', [item('a1')]);
  const after = writeAttachments(before, 'bot-b', [item('b1')]);
  assert.notEqual(before, after);
  assert.equal(before.has('bot-b'), false, 'the old map is untouched');
  assert.equal(after.get('bot-a')?.length, 1);
});

// ------------------------------------------------------------------ 发送

test('sending clears only the bot it was sent from', () => {
  let buckets = start();
  buckets = writeAttachments(buckets, 'bot-a', [item('a1'), item('a2')]);
  buckets = writeAttachments(buckets, 'bot-b', [item('b1')]);

  // 按下发送：把 A 的列表整批摘出来（成功即回收 previewUrl，失败再放回）。
  const { buckets: cleared, taken } = takeAttachments(buckets, 'bot-a');
  buckets = cleared;
  assert.deepEqual(taken.map((f) => f.id), ['a1', 'a2'], 'the taken list is what gets sent');
  assert.equal(readAttachments(buckets, 'bot-a').length, 0);
  assert.deepEqual(readAttachments(buckets, 'bot-b').map((f) => f.id), ['b1'], 'bot B keeps its attachments');

  // 发送失败：原样放回同一个 Bot。
  buckets = writeAttachments(buckets, 'bot-a', taken);
  assert.deepEqual(readAttachments(buckets, 'bot-a').map((f) => f.id), ['a1', 'a2']);
});

test('taking from a bot that has no attachments changes nothing', () => {
  const buckets = writeAttachments(start(), 'bot-b', [item('b1')]);
  const { buckets: next, taken } = takeAttachments(buckets, 'bot-a');
  assert.deepEqual(taken, []);
  assert.equal(next, buckets, 'no-op returns the same map');
  assert.equal(readAttachments(next, 'bot-b').length, 1);
});

// ------------------------------------------------------------------ 移除单个

test('removing one attachment leaves the other bots and the rest of the list alone', () => {
  let buckets = start();
  buckets = writeAttachments(buckets, 'bot-a', [item('a1', 'blob:a1'), item('a2', 'blob:a2')]);
  buckets = writeAttachments(buckets, 'bot-b', [item('b1', 'blob:b1')]);

  const first = removeAttachment(buckets, 'bot-a', 'a1');
  buckets = first.buckets;

  assert.equal(first.removed?.id, 'a1', 'the removed item is handed back so the caller can revoke it');
  assert.equal(first.removed?.previewUrl, 'blob:a1');
  assert.deepEqual(readAttachments(buckets, 'bot-a').map((f) => f.id), ['a2']);
  assert.deepEqual(readAttachments(buckets, 'bot-b').map((f) => f.id), ['b1']);
});

test('removing an unknown id is a no-op and revokes nothing', () => {
  const buckets = writeAttachments(start(), 'bot-a', [item('a1', 'blob:a1')]);
  const { buckets: next, removed, items } = removeAttachment(buckets, 'bot-a', 'nope');
  assert.equal(removed, null);
  assert.equal(next, buckets);
  assert.equal(items.length, 1);
});

// ------------------------------------------------------------------ 空列表不残留

test('an emptied list removes the key instead of leaving an empty array behind', () => {
  let buckets = start();
  buckets = writeAttachments(buckets, 'bot-a', [item('a1'), item('a2')]);
  buckets = removeAttachment(buckets, 'bot-a', 'a1').buckets;
  assert.equal(buckets.has('bot-a'), true, 'still one attachment left');

  buckets = removeAttachment(buckets, 'bot-a', 'a2').buckets;
  assert.equal(buckets.has('bot-a'), false, 'no empty leftovers for bot A');
  assert.equal(buckets.size, 0);

  buckets = writeAttachments(buckets, 'bot-a', []);
  assert.equal(buckets.has('bot-a'), false, 'writing an empty list is a delete');
});

test('clearing many bots over and over does not accumulate empty keys', () => {
  let buckets = start();
  for (let round = 0; round < 3; round++) {
    for (const botId of ['bot-a', 'bot-b', 'bot-c']) {
      buckets = writeAttachments(buckets, botId, [item(`${botId}-${round}`)]);
      buckets = takeAttachments(buckets, botId).buckets;
    }
  }
  assert.equal(buckets.size, 0, 'the map must not grow with empty arrays');
});

// ------------------------------------------------------------------ 无 activeBot

test('no active bot still has somewhere to put attachments (fallback bucket)', () => {
  let buckets = writeAttachments(start(), undefined, [item('x1', 'blob:x1')]);
  assert.equal(buckets.has(NO_BOT_BUCKET), true);
  assert.deepEqual(readAttachments(buckets, undefined).map((f) => f.id), ['x1']);
  // 也不能影响任何真 Bot。
  assert.equal(readAttachments(buckets, 'bot-a').length, 0);

  buckets = takeAttachments(buckets, null).buckets;
  assert.equal(buckets.size, 0);
});
