/**
 * #670 流式热路径的守卫：**`LiveStreamBubble` 自己订阅 store 的流式字段**。
 *
 * 为什么需要这一条：`ChatArea` 不再订阅整份 `live`（只按控制面订阅，`lib/liveBanner.ts` 的
 * `liveControlEqual`），流式正文下沉到叶子 `LiveStreamBubble` 用 `useSlice(selectLiveStream, shallowEqual)`
 * 订阅。这是整个优化**唯一的热路径**，但此前没有任何测试守着它 —— 把那个 selector 改成恒返回空对象，
 * 全量测试依然全绿，而线上的症状是「流式正文不显示了」。
 *
 * 测的是行为，不是「渲染出来了」：
 * 1. 直接挂载叶子，往**真 store** 里写正文 → 断言树上的文本跟着变（不 mock store，mock 掉就测不到）；
 * 2. 与 `ChatArea` 同一形状的父组件（`useSlice(..., liveControlEqual)`）把叶子当兄弟渲染 ——
 *    只改 `partial` 时父组件必须**一次都不重画**，叶子仍要换字。这正是「token 只重画气泡」在说的那件事。
 *
 * 负对照（实跑过，报告里贴了两次输出）：把 `selectLiveStream` 改成 `() => EMPTY_STREAM`，
 * 本文件两条用例立刻变红（叶子停在 FIRST）；改回来全绿。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, preloadMarkdownRuntime, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// markdown 库是按需加载的（`lib/markdownRuntime.ts`）：拿不到时 `MessageRenderer` 会挂起，流式正文一个字都画不出来。
await preloadMarkdownRuntime();

const { store, resetStore } = await importWeb<{
  store: { get: () => any; set: (recipe: (state: any) => any) => void };
  resetStore: () => void;
}>('store/state');
const { useSlice } = await importWeb<{
  useSlice: (select: (state: any) => any, eq?: (a: any, b: any) => boolean) => any;
}>('store/useStore');
const { liveControlEqual } = await importWeb<{ liveControlEqual: (a: any, b: any) => boolean }>('lib/liveBanner');
const { subscribeStreamContentChanged } = await importWeb<{
  subscribeStreamContentChanged: (cb: () => void) => () => void;
}>('lib/streamStick');
const { LiveStreamBubble } = await importWeb<{ LiveStreamBubble: any }>('features/chat/LiveStreamBubble');

const BOT = { id: 'bot-a', name: '豆见' };

/** 一轮正在跑的 live（只写渲染真的读到的字段）。 */
const liveOf = (partial: string, extra: Record<string, unknown> = {}) => ({
  conversationId: 'conv-1',
  running: true,
  partial,
  partialThinking: '',
  tools: [] as unknown[],
  turns: 1,
  maxTurns: 200,
  contextTokens: 1_000,
  contextWindow: 200_000,
  compactions: [] as unknown[],
  compactionFailure: null,
  ...extra,
});

/** 把 store 的 `threads.live` 换成新的一份（`partial` 变 = 一个 token 帧）。 */
const writeLive = (partial: string, extra: Record<string, unknown> = {}): void => {
  store.set((state) => ({
    ...state,
    threads: { ...state.threads, live: liveOf(partial, extra) },
  }));
};

/** 组件树上的可见文本（`react-test-renderer` 的 `toJSON()` 是宿主节点的树）。 */
function treeText(renderer: { toJSON: () => unknown }): string {
  const walk = (node: unknown): string => {
    if (node == null || node === false) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(walk).join('');
    if (typeof node === 'object' && node && 'children' in node) return walk((node as { children?: unknown }).children);
    return '';
  };
  return walk(renderer.toJSON());
}

/** 与 `ChatArea` 逐字同形的订阅：控制面没变就拿回上一帧的引用（token 帧里不重画）。 */
let hostRenders = 0;
function ChatAreaLikeHost() {
  hostRenders += 1;
  const liveState = useSlice((state: any) => state.threads.live, liveControlEqual);
  return h(LiveStreamBubble, {
    // 生产路径由 `App` 渲染，`liveState` prop 永远不传 —— 气泡自己订阅。
    running: Boolean(liveState?.running),
    waitingForUser: liveState?.waitingForUser,
    activeBot: BOT,
    allBots: [BOT],
    showThinking: true,
    showTools: false,
    hideHeader: false,
    onSelectBot: () => {},
  });
}

async function mount(element: any): Promise<{ toJSON: () => unknown; unmount: () => void }> {
  let renderer: any;
  await act(async () => {
    renderer = create(element);
  });
  return renderer;
}

test('store 里流式正文变化 → 气泡显示的文字跟着变（叶子真的订阅了 partial）', async () => {
  resetStore();
  writeLive('FIRST');
  let renderer: { toJSON: () => unknown; unmount: () => void } | undefined;
  try {
    renderer = await mount(
      h(LiveStreamBubble, {
        running: true,
        activeBot: BOT,
        allBots: [BOT],
        showThinking: true,
        showTools: false,
        onSelectBot: () => {},
      }),
    );
    const mountedText = treeText(renderer);
    assert.ok(mountedText.includes('FIRST'), `首帧应画出 store 里的正文，实际：${mountedText.slice(0, 400)}`);

    // 一个 token 帧：只有 `partial` 变，其余控制面字段不动。
    await act(async () => {
      writeLive('SECOND');
    });

    const updatedText = treeText(renderer);
    assert.ok(
      updatedText.includes('SECOND'),
      `store 写入新正文后气泡必须换字，实际仍停在旧内容。片段：${updatedText.slice(0, 400)}`,
    );
    assert.equal(updatedText.includes('FIRST'), false, '旧的 FIRST 不应继续留在气泡上');

    // 思考块走的是同一份订阅：`partialThinking` 变了也要画出来（气泡不只看 partial）。
    await act(async () => {
      writeLive('SECOND', { partialThinking: 'THINKING-TOKEN' });
    });
    const thinkingText = treeText(renderer);
    assert.ok(
      thinkingText.includes('THINKING-TOKEN') || thinkingText.includes('思考'),
      `partialThinking 变了，思考块要跟着出现，实际：${thinkingText.slice(0, 600)}`,
    );
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    resetStore();
  }
});

test('与 ChatArea 同形的父组件：一个 token 帧里父组件不重画，叶子仍换字', async () => {
  resetStore();
  hostRenders = 0;
  writeLive('FIRST');
  let renderer: { toJSON: () => unknown; unmount: () => void } | undefined;
  try {
    renderer = await mount(h(ChatAreaLikeHost));
    const mountedText = treeText(renderer);
    assert.ok(mountedText.includes('FIRST'), `首帧应画出 FIRST，实际：${mountedText.slice(0, 400)}`);
    const rendersAfterMount = hostRenders;

    await act(async () => {
      writeLive('SECOND');
    });

    assert.equal(
      hostRenders,
      rendersAfterMount,
      'partial 不是控制面：父组件必须一次都不重画（否则 #670 的性能收益就没了）',
    );
    const updatedText = treeText(renderer);
    assert.ok(
      updatedText.includes('SECOND'),
      `父组件没重画时，正文只能靠叶子的订阅更新；实际仍停在旧内容。片段：${updatedText.slice(0, 400)}`,
    );
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    resetStore();
  }
});

test('空闲状态（running=false）反复推送新 tools=[] 引用时，不再虚触贴底通知', async () => {
  resetStore();
  store.set((state) => ({
    ...state,
    threads: { ...state.threads, live: liveOf('', { running: false, tools: [] }) },
  }));
  let stickCount = 0;
  const unsub = subscribeStreamContentChanged(() => {
    stickCount += 1;
  });
  let renderer: { toJSON: () => unknown; unmount: () => void } | undefined;
  try {
    renderer = await mount(
      h(LiveStreamBubble, {
        running: false,
        activeBot: BOT,
        allBots: [BOT],
        showThinking: false,
        showTools: false,
        onSelectBot: () => {},
      }),
    );
    assert.equal(stickCount, 0);

    // 模拟空闲快照重造新的空 tools 数组引用（running 仍为 false）
    await act(async () => {
      store.set((state) => ({
        ...state,
        threads: { ...state.threads, live: liveOf('', { running: false, tools: [] }) },
      }));
    });
    assert.equal(stickCount, 0, '非运行态收到空快照不应虚触 notifyStreamContentChanged');
  } finally {
    unsub();
    if (renderer) await act(async () => renderer.unmount());
    resetStore();
  }
});
