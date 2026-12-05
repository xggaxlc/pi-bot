/**
 * 工作台「记忆与能力」卡片：记忆写入后自动重取用量（事件驱动，不轮询、不用关侧栏）。
 *
 * 三件事分开钉：
 * 1. **事件 → 计数器**是纯函数（`memoryRevKeyOf` / `reduceMemoryRev` / `memoryRevFor`，`web/src/store/reducers.ts`）；
 * 2. `CapabilitiesSection` 收到计数器变化后**又发了一次** `/api/memory/bot?conversationId=…`，
 *    同一波连续写入合并成一次（200ms 防抖），面板卸载后不再发；
 * 3. 帧 → 计数器是 `applyMemoryEvent`（`web/src/app/appEventHelpers.ts`）这条**行为**：真事件体 +1、
 *    坏帧一个字节都不写。`useAppEvents` 里只剩一行 `applyMemoryEvent(e.data)`，另有一条源码断言兜底
 *    （它只证明「有监听」，证明不了数据没被丢 —— 那是第 3 组的事）。
 *
 * 负对照（已手工跑过 mutation）：① 把 `applyMemoryEvent` 里的 `parseMemoryEventData(payload)` 换成
 * `parseMemoryEventData(null)`（= review 抓到的那个变异：事件体被丢掉、功能彻底失效）→ 新的行为断言红；
 * ② 把 `memoryRev` 从 `CapabilitiesSection` 的取数 effect 依赖里拿掉 → 第 2 组用例红；③ 删掉
 * `useAppEvents` 的监听 → 源码兜底断言红。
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
const { applyMemoryEvent } = await importWeb<typeof import('../web/src/app/appEventHelpers.js')>(
  'app/appEventHelpers',
);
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

// ------------------------------------------- 3. SSE 接线（行为，不是源码 grep）

/**
 * 这条是 review 抓出来的盲区：原来这里只做源码 grep（`memory` 与 `noteMemoryWrite` 同一段文本里就绿），
 * 把监听里的 `e.data` 换成 `null`（功能彻底失效：事件体被丢掉、计数器永远不动）也能过。
 *
 * 现在断言的是 `applyMemoryEvent(e.data)` 这个**真实入口**的行为：
 * 真事件体 → 计数器 +1；坏帧 → 一个字节都不写且返回 false。监听本身是否接上另有一条源码断言兜着
 * （它只能证明「有监听」，数据没被丢由上面那组行为断言证明）。
 */
const revOf = (botId: string | null | undefined) => memoryRevFor(store.get().session.memoryRev, botId);

test('applyMemoryEvent：真 bot 事件体让那个 Bot 的版本号 +1', () => {
  freshStore();
  assert.equal(revOf('bot-memo'), 0);
  assert.equal(applyMemoryEvent({ scope: 'bot', botId: 'bot-memo' }), true, '有效帧必须报告记了一笔');
  assert.equal(revOf('bot-memo'), 1);
  assert.equal(revOf('bot-other'), 0, '只有被写的那只 Bot 变');
});

test('applyMemoryEvent：真 JSON 字符串（真 SSE 的 e.data 形状）同样 +1', () => {
  freshStore();
  assert.equal(applyMemoryEvent('{"scope":"bot","botId":"bot-memo"}'), true);
  assert.equal(revOf('bot-memo'), 1);
});

test('applyMemoryEvent：user scope 让所有 Bot 的版本号都 +1', () => {
  freshStore();
  assert.equal(applyMemoryEvent({ scope: 'user' }), true);
  assert.equal(revOf('bot-memo'), 1, '共享记忆写完，正在看的这只 Bot 要重取');
  assert.equal(revOf('bot-other'), 1, '别的 Bot 也要重取（共享记忆所有人都看得到）');
  assert.equal(revOf(null), 1);
});

test('applyMemoryEvent：坏帧返回 false，计数器一个字节都不变', () => {
  freshStore();
  // 先垫一条有效记录，坏帧不能再动它（也验证「不是把所有键清零」这种误伤）
  assert.equal(applyMemoryEvent({ scope: 'bot', botId: 'bot-memo' }), true);
  const seeded = store.get();
  assert.equal(revOf('bot-memo'), 1);

  for (const bad of [null, undefined, 'not-json', '{}', {}, { scope: 'bot' }, { scope: 'bot', botId: '' }, { scope: 'nope' }, 42, []]) {
    assert.equal(applyMemoryEvent(bad), false, `坏帧必须报告没记：${JSON.stringify(bad) ?? String(bad)}`);
    assert.equal(store.get(), seeded, `坏帧连 state 都不该换：${JSON.stringify(bad) ?? String(bad)}`);
    assert.equal(revOf('bot-memo'), 1, `坏帧不能改动已有计数：${JSON.stringify(bad) ?? String(bad)}`);
  }
});

test('applyMemoryEvent 连喂两次同一只 Bot：版本号累加（防抖合并发生在订阅侧）', () => {
  freshStore();
  applyMemoryEvent({ scope: 'bot', botId: 'bot-memo' });
  applyMemoryEvent({ scope: 'bot', botId: 'bot-memo' });
  assert.equal(revOf('bot-memo'), 2, '两次写入 = 两次 +1（订阅侧自己合并请求）');
});

test('useAppEvents 的 `memory` 监听接的就是 applyMemoryEvent（源码兜底，只证明「有监听」）', () => {
  const eventsSource = readWebSource('app/useAppEvents.ts');
  const handlerSource = readWebSource('app/events/systemHandlers.ts');
  assert.match(
    eventsSource,
    /es\.addEventListener\('memory', \(event: MessageEvent\) => \{\s*handleMemory\(event, ctx, scope\);\s*\}/,
    'memory 监听必须把事件原样交给 handleMemory',
  );
  assert.match(
    handlerSource,
    /applyMemoryEvent\(e\.data\)/,
    '帧的 data 必须原样交给 applyMemoryEvent —— 换个 null 进去功能就没了（行为断言在上一组）',
  );
  assert.equal(
    /noteMemoryWrite\(parseMemoryEventData\(/.test(eventsSource + handlerSource),
    false,
    '判断逻辑不该再埋在监听闭包里（那样只能靠 grep 测）',
  );
});

test('CapabilitiesSection 订阅标量并把 memoryRev / sseReconnectSeq 放进取数依赖', () => {
  const sectionSource = readWebSource('features/inspector/CapabilitiesSection.tsx');
  assert.match(
    sectionSource,
    /const memoryRev = useSlice\(\(state\) => memoryRevFor\(state\.session\.memoryRev, activeBot\?\.id\)\)/,
    '卡片订阅的是标量（useSlice 不允许返回新对象）',
  );
  assert.match(
    sectionSource,
    /\}, \[identity, memoryRev, sseReconnectSeq, reloadMemory\]\);/,
    'memoryRev 与 sseReconnectSeq 都必须在取数 effect 的依赖里',
  );
  assert.match(
    sectionSource,
    /const sseReconnectSeq = useSlice\(\(state\) => state\.session\.sseReconnectSeq\)/,
    'sseReconnectSeq（SSE 重连次数）也必须在依赖里：断线期间的写入没有事件可收（#646）',
  );
  assert.equal(
    /setInterval|setTimeout\([^)]*refreshMemory/.test(sectionSource),
    false,
    '不许加回轮询',
  );
});
