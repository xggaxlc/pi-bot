import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

/**
 * 执行控制台的长执行读取：**Spec 与窗口解耦** + **更早的步骤按页加载且不被刷新冲掉**。
 *
 * 现场（`#samwroicxzoqhp`，265 条记录的分身会话）：弹窗读「最新 200 条」，于是它收到的首条指令被挤出窗口，
 * Spec 卡跑到一半变空；同理，前 65 步执行也再回不去看。这里钉住两件事：
 *
 * 1. 后端单独查来的 `specEntry` 优先，且按 **id** 排重，不会在轨迹里再出现一次；
 * 2. 轮询 / 首屏拿回的最新一页是**并集**落地，绝不替换已经翻到的更早记录。
 */
const { selectExecutionTimeline } = await importWeb<{
  selectExecutionTimeline: (
    entries: Entry[] | null | undefined,
    options?: { showThinking?: boolean; showTools?: boolean },
    specEntry?: Entry | null,
  ) => {
    rows: Array<{ entry: Entry; roundStart: boolean }>;
    spec: string;
    roundStartId: string | null;
    openerOffWindow: boolean;
  };
}>('lib/taskExecutionView');

const ids = (view: { rows: Array<{ entry: Entry }> }): string[] => view.rows.map((row) => row.entry.id);

const { applyExecutionWindow, applyEarlierPage, applyExecutionPoll } = await importWeb<{
  applyExecutionWindow: (loaded: Entry[], incoming: Entry[]) => Entry[];
  applyEarlierPage: (
    state: { entries: Entry[]; olderCursor: string | null },
    page: { entries?: Entry[]; nextCursor?: string | null },
  ) => { entries: Entry[]; olderCursor: string | null };
  applyExecutionPoll: (
    state: { entries: Entry[]; olderCursor: string | null; specEntry?: Entry | null },
    poll: { entries?: Entry[]; entriesCursor?: string | null; specEntry?: Entry | null },
  ) => { entries: Entry[]; olderCursor: string | null; specEntry: Entry | null };
}>('features/chat/handoff/useBotHandoff');

interface Entry {
  id: string;
  seq: number;
  role: string;
  kind?: string;
  text: string;
  ts: number;
  direction?: 'request' | 'reply';
}

const entry = (patch: Partial<Entry> & { id: string; role: string }): Entry => ({
  seq: Number(patch.id.replace(/\D/g, '')) || 1,
  text: '',
  ts: 1_700_000_000_000,
  ...patch,
});

/** 这条执行收到的首条指令 —— 长执行里它早就不在窗口内了。 */
const SPEC = entry({ id: 'spec', seq: 0, role: 'bot-message', direction: 'request', text: '【指令】把封面开关修好' });

/** 窗口里剩下的只是尾巴上的步骤（没有任何 instruction）。 */
const windowTail = (): Entry[] => [
  entry({ id: 's501', role: 'assistant', text: '步骤 500' }),
  entry({ id: 's502', role: 'assistant', text: '步骤 501' }),
  entry({ id: 's503', role: 'assistant', text: '步骤 502' }),
];

test('specEntry still identifies the round opener when the window has no instruction at all', () => {
  const view = selectExecutionTimeline(windowTail(), {}, SPEC);
  assert.equal(view.spec, SPEC.text, 'Spec 不依赖窗口里有没有那条指令');
  assert.equal(view.roundStartId, 'spec');
  assert.equal(view.openerOffWindow, true, 'opener 不在窗口里：控制台在时间线顶端补一条带「本轮开始」标记的委派方消息');
  assert.deepEqual(ids(view), ['s501', 's502', 's503'], '时间线就是窗口里的步骤，不会被塞进 Spec 那条');
});

test('specEntry that is also inside the window is drawn once, in place, with the marker', () => {
  // 同一条记录在窗口里是另一个对象：按引用认不出来，按 id 才认得。
  const inWindow = { ...SPEC };
  const view = selectExecutionTimeline([inWindow, ...windowTail()], {}, SPEC);
  assert.equal(view.spec, SPEC.text);
  assert.equal(view.openerOffWindow, false, 'opener 已经在窗口里，顶端不许再补一条（否则 Spec 出现两次）');
  assert.deepEqual(ids(view), ['spec', 's501', 's502', 's503']);
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['spec'],
  );
});

test('the real round opener wins over a later instruction that happens to be in the window', () => {
  // 窗口里只有中途纠偏：旧逻辑会把它当 Spec（因为窗口里找不到首条），新逻辑认后端给的那条 opener。
  const addendum = entry({ id: 's504', role: 'user', text: '顺带把测试补上。' });
  const view = selectExecutionTimeline([...windowTail(), addendum], {}, SPEC);
  assert.equal(view.spec, SPEC.text, 'Spec 是本轮的 opener，不是窗口里遇到的第一条指令');
  assert.equal(view.roundStartId, 'spec');
  assert.deepEqual(ids(view), ['s501', 's502', 's503', 's504'], '窗口里的纠偏仍在时间线上（委派方消息）');
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart),
    [],
    'opener 不在窗口里时，没有任何一条窗口内的指令被错标成本轮开始',
  );
});

test('omitted specEntry (undefined): fall back to the window (unchanged behaviour for legacy callers)', () => {
  const withInstruction = [SPEC, ...windowTail()];
  const view = selectExecutionTimeline(withInstruction, {});
  assert.equal(view.spec, SPEC.text);
  assert.equal(view.roundStartId, 'spec');
  assert.deepEqual(ids(view), ['spec', 's501', 's502', 's503']);
});

test('explicit null specEntry: keep Spec missing and preserve instructions inside the trace (#471)', () => {
  const otherTaskInstruction = entry({
    id: 'other-req',
    seq: 1,
    role: 'bot-message',
    direction: 'request',
    text: '【别的工单】不属于当前任务的派活指令',
  });
  const midRunAddendum = entry({ id: 's504', seq: 504, role: 'user', text: '中途追加的一句提示' });
  const withInstructions = [otherTaskInstruction, ...windowTail(), midRunAddendum];

  const view = selectExecutionTimeline(withInstructions, {}, null);
  assert.equal(view.spec, '', '后端明确返回 specEntry: null 时，不能从窗口里借一条指令冒充执行目标');
  assert.equal(view.roundStartId, null);
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart),
    [],
    '没有「本轮开始」标记',
  );
  assert.deepEqual(
    ids(view),
    ['other-req', 's501', 's502', 's503', 's504'],
    '未被认作 opener 的原始指令必须保留在时间线里，不能被静默吞掉',
  );
});

test('a refresh merges the newest page into what is already loaded', () => {
  const loaded = [
    entry({ id: 's1', role: 'assistant', text: '步骤 0' }),
    entry({ id: 's2', role: 'assistant', text: '步骤 1' }),
  ];
  const newest = [entry({ id: 's2', role: 'assistant', text: '步骤 1' }), entry({ id: 's3', role: 'assistant', text: '步骤 2' })];
  const merged = applyExecutionWindow(loaded, newest);
  assert.deepEqual(
    merged.map((e) => e.id),
    ['s1', 's2', 's3'],
    '已翻到的更早记录不能在轮询里消失（替换式写法会只剩 s2 / s3）',
  );
  // 幂等：同一页再来一次不长出重复条目。
  assert.deepEqual(
    applyExecutionWindow(merged, newest).map((e) => e.id),
    ['s1', 's2', 's3'],
  );
});

test('load-earlier pages chain on the server cursor and stop at the first record', () => {
  // 模拟服务端：从最新往更早，每页 2 条，翻完给 null。
  const all = [SPEC, ...Array.from({ length: 5 }, (_, i) => entry({ id: `s${i + 1}`, role: 'assistant', text: `步骤 ${i}` }))];
  let served = all.length;
  let servedPage = 0;
  const server = (cursor: string | null): { entries: Entry[]; nextCursor: string | null } => {
    assert.notEqual(cursor, null, '翻到底之后不该再请求');
    const size = 2;
    const end = Math.max(0, all.length - servedPage * size);
    const start = Math.max(0, end - size);
    servedPage += 1;
    served -= end - start;
    return { entries: all.slice(start, end), nextCursor: start === 0 ? null : `c${start}` };
  };

  let state = { entries: all.slice(-2), olderCursor: 'c5' as string | null };
  let guard = 0;
  while (state.olderCursor) {
    assert.ok((guard += 1) < 10, '游标没有收敛');
    state = applyEarlierPage(state, server(state.olderCursor));
  }
  assert.deepEqual(
    state.entries.map((e) => e.id),
    all.map((e) => e.id),
    '一直翻到第一条记录，顺序仍是时间顺序且没有重复',
  );
  assert.equal(state.olderCursor, null, '末页 nextCursor 为 null');
});

test('a page that brings nothing (all records filtered out) leaves the loaded list untouched', () => {
  const loaded = [entry({ id: 's9', role: 'assistant', text: '步骤 8' })];
  const next = applyEarlierPage({ entries: loaded, olderCursor: 'c1' }, { entries: [], nextCursor: null });
  assert.deepEqual(next.entries.map((e) => e.id), ['s9']);
  assert.equal(next.olderCursor, null, '游标只认服务端给的那个：null 就是翻到头了');
});

test('an empty first screen with a server cursor can still load earlier visible steps (#473)', () => {
  const emptyFirstScreen = { entries: [] as Entry[], olderCursor: 'cursor-after-10000' as string | null };
  const afterOnePage = applyEarlierPage(emptyFirstScreen, {
    entries: [
      entry({ id: 's1', role: 'assistant', text: '早期可见步骤 1' }),
      entry({ id: 's2', role: 'assistant', text: '早期可见步骤 2' }),
    ],
    nextCursor: null,
  });
  assert.deepEqual(
    afterOnePage.entries.map((e) => e.text),
    ['早期可见步骤 1', '早期可见步骤 2'],
    '空首屏带游标时，点「加载更早的步骤」能把更早页合并进来',
  );
  assert.equal(afterOnePage.olderCursor, null);
});

test('the poll path clears the Spec card when the server has no instruction', () => {
  // 首屏写 `res?.specEntry ?? null`，轮询那条读口原先只在有值时才写：服务端说「没有」（会话重置、切 target 之后）
  // 时旧任务的指令会留在卡上。两条读口必须同口径。
  const source = readFileSync(new URL('../web/src/features/chat/handoff/use-bot-handoff/hook.ts', import.meta.url), 'utf8');
  const writes = [...source.matchAll(/setSpecEntry\(([^;]*?)\);/g)].map((match) => match[1]);
  assert.ok(writes.length >= 3, `写 Spec 的地方应当有三处以上，实际 ${writes.length} 处`);
  const fromServer = writes.filter((text) => text.includes('specEntry'));
  assert.ok(fromServer.length >= 2, '首屏与轮询两条读口都得写 Spec');
  for (const text of fromServer) {
    assert.match(text, /\?\?\s*null$/, `服务端给 null 时必须落成 null：${text}`);
  }
});

test('switching to a new topic while the console is open drops old-topic trace, cursor, and late pages (#472)', () => {
  const oldTopicLoaded = [
    entry({ id: 's10', seq: 10, role: 'bot-message', direction: 'request', text: '【旧话题】派活指令' }),
    entry({ id: 's11', seq: 11, role: 'assistant', text: '旧话题步骤 1' }),
    entry({ id: 's12', seq: 12, role: 'assistant', text: '旧话题步骤 2' }),
  ];

  const resetDivider = entry({ id: 's20', seq: 20, role: 'divider', kind: 'pi.reset', text: '' });
  const newTopicStep = entry({ id: 's21', seq: 21, role: 'assistant', text: '新话题步骤 1' });

  // 1. 控制台开着时轮询收到带新 `pi.reset` 的窗口：旧话题轨迹与旧分页游标一并清理，不混展两个话题。
  const polled = applyExecutionPoll(
    {
      entries: oldTopicLoaded,
      olderCursor: 'cursor-from-old-topic',
      specEntry: oldTopicLoaded[0],
    },
    {
      entries: [resetDivider, newTopicStep],
      entriesCursor: null,
      specEntry: null,
    },
  );
  assert.deepEqual(
    polled.entries.map((e) => e.id),
    ['s20', 's21'],
    '切到新话题后，旧话题的 s10..s12 不能残留在当前轨迹中',
  );
  assert.equal(polled.olderCursor, null, '旧话题的分页游标必须失效');
  assert.equal(polled.specEntry, null, '旧话题的 Spec 必须按新话题结果清空');

  // 2. 即便在切话题前已发出的「加载更早」旧请求迟到返回，也不会把旧话题记录拼回新话题或恢复旧游标。
  const afterLatePage = applyEarlierPage(
    { entries: polled.entries, olderCursor: polled.olderCursor },
    {
      entries: [entry({ id: 's1', seq: 1, role: 'assistant', text: '旧话题更早步骤' })],
      nextCursor: 'stale-older-cursor',
    },
  );
  assert.deepEqual(afterLatePage.entries.map((e) => e.id), ['s20', 's21']);
  assert.equal(afterLatePage.olderCursor, null);
});

