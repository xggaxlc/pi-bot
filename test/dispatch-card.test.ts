import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// The rendering predicate is a pure function in `web/src/lib/dispatchCollapse.ts`; the chat window calls it as
// `if (isTaskDispatch && collapsesIntoDispatchCard(entry, prev)) return null;`. The root test runner imports it
// directly (type-only imports are erased), so this is the real condition, not a copy of it.
const { collapsesIntoDispatchCard, isDispatchToolEntry } = await importWeb('lib/dispatchCollapse');

type Entry = {
  id: string;
  conversationId: string;
  kind: string;
  role: string;
  text: string;
  ts: number;
  seq: number;
  toolName?: string;
  /** Server-decided (W-w): true for a hand-off tool result. The UI must not look at `toolName` for this. */
  isDispatch?: boolean;
  taskId?: string;
};

let nextSeq = 1;
const base = (role: string, extra: Partial<Entry> = {}): Entry => {
  const seq = nextSeq++;
  return { id: String(seq), conversationId: 'c1', kind: 'app.chat', role, text: `e${seq}`, ts: 0, seq, ...extra };
};
const dispatchTool = (taskId: string) =>
  base('tool', { kind: 'pi.tool-result', toolName: 'assign_task', isDispatch: true, taskId, text: `已发消息给 Worker` });
const note = (text = '[任务 #t1] 已派给 Worker') => base('note', { kind: 'app.note', text });

/** What the chat window actually draws: an entry is dropped only when the predicate says it is the duplicate half. */
const rendered = (entries: Entry[]): Entry[] =>
  entries.filter((entry, index) => !collapsesIntoDispatchCard(entry as never, entries[index - 1] as never));

test('two parallel dispatch tool results both keep their banner', () => {
  const entries = [dispatchTool('t1'), dispatchTool('t2')];
  assert.deepEqual(rendered(entries).map((entry) => entry.taskId), ['t1', 't2'], 'the second hand-off must not vanish');
  assert.equal(rendered(entries).length, 2);
});

test('a note right after its dispatch tool collapses into one card', () => {
  const entries = [dispatchTool('t1'), note()];
  assert.equal(rendered(entries).length, 1, 'one dispatch = one card');
  assert.equal(collapsesIntoDispatchCard(entries[1] as never, entries[0] as never), true);
});

test('dispatch, its note, then another dispatch: the second banner still appears', () => {
  const entries = [dispatchTool('t1'), note(), dispatchTool('t2')];
  const shown = rendered(entries);
  assert.equal(shown.length, 2, 'one card for the first hand-off, one for the second');
  assert.deepEqual(shown.map((entry) => entry.taskId ?? entry.role), ['t1', 't2']);
});

test('only a note collapses, and only behind a dispatch tool', () => {
  const tool = dispatchTool('t1');
  assert.equal(collapsesIntoDispatchCard(note() as never, tool as never), true);
  // A tool result is never a duplicate, whatever precedes it (this is the bug that swallowed card #2).
  assert.equal(collapsesIntoDispatchCard(dispatchTool('t2') as never, tool as never), false);
  // A note behind a plain tool result or behind another note keeps its own row.
  assert.equal(collapsesIntoDispatchCard(note() as never, base('tool', { toolName: 'bash' }) as never), false);
  assert.equal(collapsesIntoDispatchCard(note() as never, note() as never), false);
  // First entry, or a non-dispatch tool: no collapse.
  assert.equal(collapsesIntoDispatchCard(note() as never, undefined), false);
  assert.equal(isDispatchToolEntry(base('tool', { isDispatch: true }) as never), true);
  assert.equal(isDispatchToolEntry(base('note') as never), false);
});

test('派单只认服务端写好的 isDispatch，不认工具名（W-w）', () => {
  // 正文里写一个像指令的串 / 工具名恰好叫 assign_task，都不能自己把一张卡折没。
  assert.equal(
    isDispatchToolEntry(base('tool', { toolName: 'assign_task', isDispatch: true }) as never),
    true,
    'isDispatch 为真就折（工具名是什么不重要）',
  );
  assert.equal(
    isDispatchToolEntry(base('tool', { toolName: 'assign_task' }) as never),
    false,
    '只有工具名、缺 isDispatch（旧 payload）→ 不折，多一张卡也比折错强',
  );
  assert.equal(
    isDispatchToolEntry(
      base('tool', { toolName: 'whatever', isDispatch: true, text: '[任务 #t1] 已派给 X' }) as never,
    ),
    true,
    '工具改名字也不会让折叠失效',
  );
  assert.equal(
    isDispatchToolEntry(base('tool', { toolName: 'bash', text: 'assign_task 派单成功' }) as never),
    false,
    '工具输出正文里出现 assign_task 不算派单',
  );
});

test('a plain user message is never collapsed', () => {
  const entries = [dispatchTool('t1'), base('user')];
  assert.equal(rendered(entries).length, 2);
});
