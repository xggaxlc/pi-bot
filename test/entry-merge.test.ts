import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// The chat window's ordering + merge helpers are pure functions in `web/src/lib/entryOrder.ts`; the root test
// runner can import them directly (type-only imports are erased, so no bundler is involved).
const { entryOrder, mergeEntries, orderEntries } = await importWeb('lib/entryOrder');

type Entry = {
  id: string;
  conversationId: string;
  kind: string;
  role: string;
  text: string;
  ts: number;
  seq: number;
  anchorSeq?: number;
};

const chat = (seq: number): Entry => ({
  id: String(seq),
  conversationId: 'c1',
  kind: 'app.chat',
  role: 'user',
  text: `m${seq}`,
  ts: 0,
  seq,
});
const compaction = (seq: number, anchorSeq: number | undefined): Entry => ({
  id: String(seq),
  conversationId: 'c1',
  kind: 'app.compaction',
  role: 'divider',
  text: `summary@${anchorSeq}`,
  ts: 0,
  seq,
  anchorSeq,
});

test('a compaction divider sorts in front of the entry it kept', () => {
  const ordered = orderEntries([chat(1), chat(2), chat(3), compaction(4, 3)]);
  assert.deepEqual(ordered.map((entry) => entry.id), ['1', '2', '4', '3'], 'the divider moves above seq 3');
  assert.equal(ordered.findIndex((entry) => entry.kind === 'app.compaction'), 2);

  // Without an anchor (old data) it keeps its own place: no throw, no reordering.
  const legacy = orderEntries([chat(1), chat(2), compaction(3, undefined)]);
  assert.deepEqual(legacy.map((entry) => entry.id), ['1', '2', '3']);
});

test('the divider keeps the same index when a live entry arrives', () => {
  const snapshot = orderEntries([chat(1), chat(2), chat(3), chat(4), compaction(5, 3)]);
  const before = snapshot.findIndex((entry) => entry.kind === 'app.compaction');
  assert.equal(before, 2, 'the snapshot already draws the line above seq 3');

  let live = snapshot as Entry[];
  for (const seq of [6, 7, 8]) {
    live = mergeEntries(live, [chat(seq)]);
    assert.equal(
      live.findIndex((entry) => entry.kind === 'app.compaction'),
      before,
      `after seq ${seq} arrives the divider must not move`,
    );
  }
  assert.deepEqual(
    live.map((entry) => entry.id),
    ['1', '2', '5', '3', '4', '6', '7', '8'],
    'new entries are appended, the divider stays at its boundary',
  );
});

test('merging the same batch twice changes nothing', () => {
  const snapshot = orderEntries([chat(1), chat(2), compaction(3, 1)]);
  const once = mergeEntries(snapshot, [chat(4)]);
  const twice = mergeEntries(once, [chat(4)]);
  assert.deepEqual(twice.map((entry) => entry.id), once.map((entry) => entry.id));
  // A repeated snapshot is idempotent too.
  assert.deepEqual(mergeEntries(once, snapshot).map((entry) => entry.id), once.map((entry) => entry.id));
});

test('two compactions keep their own anchors', () => {
  const ordered = orderEntries([chat(1), chat(2), chat(3), chat(4), compaction(5, 2), compaction(6, 4)]);
  assert.deepEqual(
    ordered.map((entry) => (entry.kind === 'app.compaction' ? `d${entry.anchorSeq}` : entry.id)),
    ['1', 'd2', '2', '3', 'd4', '4'],
    'each line sits above its own first kept entry',
  );

  const grown = mergeEntries(ordered, [chat(7)]);
  assert.deepEqual(
    grown.map((entry) => (entry.kind === 'app.compaction' ? `d${entry.anchorSeq}` : entry.id)),
    ['1', 'd2', '2', '3', 'd4', '4', '7'],
  );
});

test('ordering is stable for equal keys and never mutates its input', () => {
  const input = [chat(2), chat(1)];
  const ordered = orderEntries(input);
  assert.deepEqual(input.map((entry) => entry.id), ['2', '1'], 'the input array is untouched');
  assert.deepEqual(ordered.map((entry) => entry.id), ['1', '2']);
  assert.equal(entryOrder(chat(3), chat(3)), 1 - 1, 'equal keys compare equal for identical entries');
});
