/**
 * issue #646 的另一半：`CapabilitiesSection`（「记忆与能力」卡片）在 **SSE 重连后**必须补拉一次用量。
 *
 * 病根：卡片只订阅 `session.memoryRev`（SSE `memory` 帧 → +1）。但断线期间写下的记忆根本没有帧可收；
 * 重连只让 `useAppEvents` 去 `bumpSseReconnectSeq()`，卡片原先没监听它，于是那次写入谁也不补 ——
 * 用量停在旧值，直到下一次不相关的记忆写入或用户手点。
 *
 * 修法：把 `session.sseReconnectSeq` 也放进取数 effect 的依赖，序号一变大就**立刻**补拉（不防抖：
 * 这不是「同一波写入的合并」，而是补一次我们本来没收到通知的漏账）。
 *
 * 三条断言，分别对应三种错法：
 * 1. 重连 → 立刻多一次 `/api/memory/bot`（不监听 → 红）；
 * 2. 重连补拉**不防抖**：`bumpSseReconnectSeq()` 之后的同一个 `act` 里请求就已经发出（改成走防抖 → 红）；
 * 3. 首次挂载仍然只取一次（把「有没有重连」判断写错成挂载即重连 → 红）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';
import type { AppState } from '../web/src/store/state.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const stateModule = await importWeb<typeof import('../web/src/store/state.js')>('store/state');
const { INITIAL_STATE, resetStore } = stateModule;
const { bumpSseReconnectSeq, noteMemoryWrite } = await importWeb<typeof import('../web/src/app/appStore.js')>(
  'app/appStore',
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

const calls: string[] = [];
const memoryState = { used: 100, limit: 4500 };
const EMPTY_SKILLS = { counts: { private: 0, shared: 0, indexVisible: 0 }, private: [], shared: [] };

function installFetch(): () => void {
  const original = globalThis.fetch;
  calls.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
    const body = url.includes('/api/memory/bot')
      ? { used: memoryState.used, limit: memoryState.limit, entries: ['a'], topics: [] }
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
  resetStore({
    ...INITIAL_STATE,
    session: { ...INITIAL_STATE.session, activeBotId: BOT.id, memoryRev: {}, sseReconnectSeq: 0 },
  } as AppState);
}

test('CapabilitiesSection：SSE 重连后立刻补拉一次用量（断线期间的写入没有事件可收）', async () => {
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
    assert.equal(memoryCalls().length, 1, '挂载只取一次');

    // 断线期间模型写了一条记忆：一个 `memory` 帧都收不到 → `memoryRev` 不动
    memoryState.used = 320;
    await act(async () => {
      bumpSseReconnectSeq();
    });
    // 同一个 act 里请求就已经发出：重连补拉是**立即**的，不是防抖（防抖要等 200ms 定时器）
    assert.equal(memoryCalls().length, 2, '重连必须立刻补拉一次（不监听 sseReconnectSeq 的话这里是 1）');
    assert.match(memoryCalls()[1]!, /\/api\/memory\/bot\?conversationId=conv-memo/);
    assert.ok(
      renderer.root.findAll((node: any) => typeof node.type === 'string' && node.children.join('') === '320').length >
        0,
      '渲染出来的是补拉后的新用量',
    );

    // 防抖那条路不该被这次补拉顺手激活：等过一个防抖窗口，仍然是 2 次
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 2, '补拉只发一次请求，不会拖出第二次');

    // 再重连一次 → 再补一次
    await act(async () => {
      bumpSseReconnectSeq();
    });
    assert.equal(memoryCalls().length, 3, '每次重连都补一次');
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});

test('CapabilitiesSection：只写记忆不重连（有事件）时仍然走防抖，不因新逻辑变成两次请求', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1);

    memoryState.used = 150;
    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
    });
    assert.equal(memoryCalls().length, 1, '防抖窗口内一条都不发');
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 2, '一波写入摊成一次请求（重连逻辑没有插进来多打一次）');
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});

test('CapabilitiesSection：重连 + 同批记忆事件只补拉一次（重连分支先接管，不叠加）', async () => {
  const restore = installFetch();
  freshStore();
  let renderer: any;
  try {
    await act(async () => {
      renderer = create(h(CapabilitiesSection, { activeBot: BOT, conversationId: 'conv-memo', defaultOpen: true }));
      await wait(10);
    });
    assert.equal(memoryCalls().length, 1);

    memoryState.used = 210;
    await act(async () => {
      noteMemoryWrite({ scope: 'bot', botId: BOT.id });
      bumpSseReconnectSeq();
    });
    assert.equal(memoryCalls().length, 2, '重连分支已经立刻取到最新用量，事件那条防抖不该再补一次');
    await act(async () => {
      await wait(MEMORY_REFRESH_DEBOUNCE_MS + 80);
    });
    assert.equal(memoryCalls().length, 2);
  } finally {
    await act(async () => {
      renderer?.unmount();
    });
    restore();
  }
});
