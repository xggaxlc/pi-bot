/**
 * 工作台「记忆与能力」卡片：记忆写入后自动重取用量（事件驱动，不轮询、不用关侧栏）。
 *
 * 三件事分开钉：
 * 1. **事件 → 计数器**是纯函数（`memoryRevKeyOf` / `reduceMemoryRev` / `memoryRevFor`，`web/src/store/reducers.ts`）；
 * 2. `CapabilitiesSection` 收到计数器变化后**又发了一次** `/api/memory/bot?conversationId=…`，
 *    同一波连续写入合并成一次（200ms 防抖），面板卸载后不再发；
 * 3. 接线在 `useAppEvents` 里：`memory` 帧进 `noteMemoryWrite`（源码断言，因为整条 SSE hook 要 DOM）。
 *
 * 负对照（已手工跑过 mutation）：把 `useAppEvents` 里的 `memory` 监听删掉，或把 `memoryRev` 从
 * `CapabilitiesSection` 的取数 effect 依赖里拿掉，第 2 组用例会红。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, webRoot } from './helpers/web.js';
import type { AppState } from '../web/src/store/state.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const reducers = await importWeb<typeof import('../web/src/store/reducers.js')>('store/reducers');
const { MEMORY_REV_GLOBAL_KEY, memoryRevFor, memoryRevKeyOf, parseMemoryEventData, reduceMemoryRev } = reducers;

const stateModule = await importWeb<typeof import('../web/src/store/state.js')>('store/state');
const { INITIAL_STATE, resetStore, store } = stateModule;
const { noteMemoryWrite } = await importWeb<typeof import('../web/src/app/appStore.js')>('app/appStore');
const { MEMORY_REFRESH_DEBOUNCE_MS, CapabilitiesSection } = await importWeb<
  typeof import('../web/src/features/inspector/CapabilitiesSection.js')
>('features/inspector/CapabilitiesSection');

const BOT = {
  id: 'bot-memo',
  name: 'MEMO',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

// ---------------------------------------------------------------- 1. 纯函数

test('memoryRevKeyOf：bot scope 用 botId，user scope 用全局键，坏事件返回 null', () => {
  assert.equal(memoryRevKeyOf({ scope: 'bot', botId: 'bot-a' }), 'bot-a');
  assert.equal(memoryRevKeyOf({ scope: 'user' }), MEMORY_REV_GLOBAL_KEY);
  assert.equal(memoryRevKeyOf({ scope: 'user', botId: 'bot-a' }), MEMORY_REV_GLOBAL_KEY, 'user 事件带了 botId 也当共享记忆');
  assert.equal(memoryRevKeyOf({ scope: 'bot' }), null, 'bot scope 没 botId 是坏事件');
  assert.equal(memoryRevKeyOf({ scope: 'bot', botId: '' }), null);
  assert.equal(memoryRevKeyOf({ scope: 'nope' }), null);
  assert.equal(memoryRevKeyOf(null), null);
  assert.equal(memoryRevKeyOf('not-json'), null);
});

test('reduceMemoryRev：一个键 +1，其它键不动；坏事件返回同一个引用（订阅者一次都不被通知）', () => {
  const first = reduceMemoryRev({}, { scope: 'bot', botId: 'bot-a' });
  assert.deepEqual(first, { 'bot-a': 1 });

  const second = reduceMemoryRev(first, { scope: 'bot', botId: 'bot-a' });
  assert.deepEqual(second, { 'bot-a': 2 });
  assert.notEqual(second, first, '真变化要换引用');

  const shared = reduceMemoryRev(second, { scope: 'user' });
  assert.deepEqual(shared, { 'bot-a': 2, [MEMORY_REV_GLOBAL_KEY]: 1 });

  assert.equal(reduceMemoryRev(shared, { scope: 'bot' }), shared, '坏事件不换引用');
  assert.equal(reduceMemoryRev(shared, null), shared);
});

test('memoryRevFor：Bot 自己的版本号与共享记忆的版本号相加，两个都是标量', () => {
  const rev = { 'bot-a': 3, 'bot-b': 7, [MEMORY_REV_GLOBAL_KEY]: 2 };
  assert.equal(memoryRevFor(rev, 'bot-a'), 5);
  assert.equal(memoryRevFor(rev, 'bot-b'), 9);
  assert.equal(memoryRevFor(rev, 'bot-unknown'), 2, '只写共享记忆也要让所有 Bot 刷新');
  assert.equal(memoryRevFor(rev, null), 2);
  assert.equal(memoryRevFor({}, 'bot-a'), 0);
});

test('parseMemoryEventData：JSON 字符串解析，已是对象原样返回，坏 JSON 返回 null', () => {
  assert.deepEqual(parseMemoryEventData('{"scope":"bot","botId":"b"}'), { scope: 'bot', botId: 'b' });
  assert.deepEqual(parseMemoryEventData({ scope: 'user' }), { scope: 'user' });
  assert.equal(parseMemoryEventData('{oops'), null);
  assert.equal(parseMemoryEventData(undefined), null);
});

// ------------------------------------------------------------- 2. 组件重取

const calls: string[] = [];

/** `/api/memory/bot` 的桩：`memoryState` 是下一次返回的用量（测试可以中途改）。技能列表返回空目录。 */
const memoryState = { used: 100, limit: 4500, entries: ['a'], topics: [] as string[] };
const EMPTY_SKILLS = {
  counts: { private: 0, shared: 0, indexVisible: 0 },
  private: [],
  shared: [],
};

function installFetch(): () => void {
  const original = globalThis.fetch;
  calls.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
    const body = url.includes('/api/memory/bot')
      ? { used: memoryState.used, limit: memoryState.limit, entries: memoryState.entries, topics: memoryState.topics }
      : EMPTY_SKILLS;
    const text = JSON.stringify(body);
    return { ok: true, status: 200, json: async () => body, text: async () => text };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

const memoryCalls = () => calls.filter((url) => url.includes('/api/memory/bot'));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function freshStore(): void {
  // 每个用例从一份干净状态开始（`session.memoryRev` 是模块级 store 的一部分）
  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, activeBotId: BOT.id, memoryRev: {} },
  } as AppState);
}

test('CapabilitiesSection：挂载取一次；记忆写入事件到达后（防抖）又取一次', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
    });
    await act(async () => {
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1, '挂载只取一次（没有轮询）');
    assert.match(memoryCalls()[0]!, /\/api\/memory\/bot\?conversationId=conv-memo/);

    // 模型用 `memory` 工具写了一条：SSE 的 `memory` 帧 → 计数器 +1
    // （两次 act：第一次落事件让 effect 装上防抖定时器，第二次等定时器与请求 settle —— 同一个 act 里
    //  effect 要等回调结束才刷，定时器会晚于 wait 建出来）
    memoryState.used = 260;
    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
    });
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 2, '事件到达后必须再取一次（否则百分比不动）');
    assert.ok(
      renderer.root.findAll((node: any) => typeof node.type === 'string' && node.children.join('') === '260').length > 0,
      '渲染出来的是新用量',
    );

    // 整理记忆：同一波连续 3 次写入只摊成 1 次请求
    memoryState.used = 300;
    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
    });
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 3, '一波写入合并成一次请求（不是一条事件一个请求）');
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});

test('CapabilitiesSection：别的 Bot 的写入不会让这块重取', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1);

    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: 'bot-somebody-else' });
    });
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 1, 'SSE 已经把别人的事件过滤掉了，这里也不该动');
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});

test('CapabilitiesSection：共享记忆（user scope）的写入会让每个 Bot 的卡片重取', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1);

    await act(async () => {
      noteMemoryWrite({ scope: 'user' });
    });
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 2, 'user scope 的事件不带 botId，所有人刷新');
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});

test('CapabilitiesSection：面板卸载后事件不再触发请求', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1);

    await act(async () => {
      renderer.unmount();
    });
    const afterUnmount = memoryCalls().length;
    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
    });
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, afterUnmount, '关掉面板就一个请求都不该有');
  } finally {
    restore();
  }
});

test('store 接线：noteMemoryWrite 只改 session.memoryRev，不动别的片', () => {
  freshStore();
  const before = store.get();
  noteMemoryWrite({ scope: 'bot', botId: 'bot-z' });
  const after = store.get();
  assert.equal(after.session.memoryRev['bot-z'], 1);
  assert.equal(after.session.bots, before.session.bots, '其它字段保持原引用');
  assert.equal(after.threads, before.threads, '其它片保持原引用');

  const unchanged = store.get();
  noteMemoryWrite({ scope: 'bot' });
  assert.equal(store.get(), unchanged, '坏事件连 state 都不换');
});

// ------------------------------------------------------- 3. SSE 接线（源码）

test('useAppEvents 把 `memory` 帧接到 noteMemoryWrite 上', () => {
  const eventsSource = readWebSource('app/useAppEvents.ts');
  assert.match(eventsSource, /es\.addEventListener\('memory',[\s\S]{0,240}?noteMemoryWrite\(/, 'memory 事件必须进计数器');
  assert.match(eventsSource, /import \{ parseMemoryEventData \} from '\.\.\/store\/reducers';/, '解析走纯函数');

  const sectionSource = readWebSource('features/inspector/CapabilitiesSection.tsx');
  assert.match(
    sectionSource,
    /const memoryRev = useSlice\(\(state\) => memoryRevFor\(state\.session\.memoryRev, activeBot\?\.id\)\)/,
    '卡片订阅的是标量（useSlice 不允许返回新对象）',
  );
  assert.match(sectionSource, /\}, \[identity, memoryRev, reloadMemory\]\);/, 'memoryRev 必须在取数 effect 的依赖里');
  assert.equal(
    /setInterval|setTimeout\([^)]*refreshMemory/.test(sectionSource),
    false,
    '不许加回轮询',
  );
});
