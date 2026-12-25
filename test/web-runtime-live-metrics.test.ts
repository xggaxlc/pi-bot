/**
 * #676：工作台运行指标吃到 `liveControlEqual` 缓存的旧 live。
 *
 * `ChatArea` 按控制面订阅 `threads.live`（token 不重画整块聊天区）。比较函数判等时
 * `useSlice` 交回的是上一帧对象，`partial` / `partialThinking` / `tools` / `nestedTools` 停在旧值。
 * 这份额外传给 `RightTaskPanel` → `RuntimeSection`，`{{ live.partial }}` 就一直显示旧正文，
 * 直到某个控制面字段（比如 `contextTokens`）变化才换引用。
 *
 * 这里用**真实** store + 真实 `RightTaskPanel` / `RuntimeSection`：父组件的订阅与 `ChatArea` 相同
 * （`useSlice(..., liveControlEqual)`，再把结果当 `liveState` 传下去）。只改 `partial` 时父组件不重画，
 * 指标卡仍必须变成新正文。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { store, resetStore } = await importWeb<{
  store: { get: () => any; set: (fn: (state: any) => any) => void };
  resetStore: () => void;
}>('store/state');
const { useSlice } = await importWeb<{ useSlice: (select: (state: any) => any, eq?: (a: any, b: any) => boolean) => any }>(
  'store/useStore',
);
const { liveControlEqual } = await importWeb<{ liveControlEqual: (a: any, b: any) => boolean }>('lib/liveBanner');
const { RightTaskPanel } = await importWeb<{ RightTaskPanel: any }>('features/board/RightTaskPanel');
const { RuntimeSection } = await importWeb<{ RuntimeSection: any }>('features/inspector/RuntimeSection');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins');

const BOT = {
  id: 'bot-a',
  name: '指标 Bot',
  title: '指标',
  avatar: { color: '#123456', initials: 'M' },
};

const baseLive = {
  conversationId: 'conv-1',
  running: true,
  partial: 'FIRST',
  partialThinking: '',
  tools: [] as unknown[],
  nestedTools: undefined,
  turns: 2,
  maxTurns: 200,
  contextTokens: 40_000,
  contextWindow: 200_000,
  compactions: [] as unknown[],
  compactionFailure: null,
};

let hostRenders = 0;

/** 与 `ChatArea` 同一条订阅：控制面没变就复用旧 live 引用，再整份传给工作台。 */
function StaleLiveHost() {
  hostRenders += 1;
  const liveState = useSlice((state) => state.threads.live, liveControlEqual);
  return h(RightTaskPanel, {
    open: true,
    onClose: () => {},
    tasks: [],
    schedules: [],
    allBots: [BOT],
    activeBot: BOT,
    onSelectTask: () => {},
    liveState,
    developerMode: false,
  });
}

function installBrowserStubs(): () => void {
  const g = globalThis as {
    fetch: typeof fetch;
    document?: unknown;
    window?: unknown;
  };
  const previous = { fetch: g.fetch, document: g.document, window: g.window };
  g.fetch = (async () =>
    new Response(JSON.stringify({ error: 'stub' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  if (g.window === undefined) {
    g.window = {
      addEventListener() {},
      removeEventListener() {},
      matchMedia() {
        return { matches: false, addEventListener() {}, removeEventListener() {} };
      },
      innerWidth: 1280,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
  }
  if (g.document === undefined) {
    g.document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      getElementById() {
        return null;
      },
      documentElement: { style: {} },
      body: {},
    };
  }
  return () => {
    g.fetch = previous.fetch;
    if (previous.document === undefined) delete g.document;
    if (previous.window === undefined) delete g.window;
  };
}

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

test('只改 partial 时，工作台指标卡跟上新正文，且吃 liveControlEqual 的父组件不重画', async () => {
  const restore = installBrowserStubs();
  resetStore();
  hostRenders = 0;
  store.set((state) => ({
    ...state,
    threads: { ...state.threads, live: { ...baseLive, partial: 'FIRST' } },
  }));

  const offMetric = slotRegistry.registerList(
    'runtime.metrics',
    ({ liveState }: { liveState?: { partial?: string } }) => h('span', null, '流式正文', liveState?.partial ?? ''),
    { pluginId: 'stream-metric', meta: { hasContent: () => true } },
  );
  let renderer: { toJSON: () => unknown; unmount: () => void } | undefined;
  try {
    await act(async () => {
      renderer = create(h(TooltipProvider, null, h(StaleLiveHost)));
    });
    const mountedText = treeText(renderer!);
    assert.ok(mountedText.includes('FIRST'), `首帧应画出 FIRST，实际：${mountedText.slice(0, 500)}`);
    const rendersAfterMount = hostRenders;

    await act(async () => {
      store.set((state) => ({
        ...state,
        threads: {
          ...state.threads,
          live: { ...state.threads.live, partial: 'SECOND' },
        },
      }));
    });

    const updatedText = treeText(renderer!);
    assert.equal(
      hostRenders,
      rendersAfterMount,
      'partial 不是控制面：父组件必须保持不重画（liveControlEqual 还在）',
    );
    assert.ok(
      updatedText.includes('SECOND'),
      `指标卡应显示 SECOND，实际仍是旧正文。片段：${updatedText.includes('FIRST') ? 'FIRST' : updatedText.slice(0, 800)}`,
    );
    assert.equal(updatedText.includes('FIRST'), false, '旧的 FIRST 不应继续留在指标卡上');
  } finally {
    if (renderer) {
      await act(async () => {
        renderer.unmount();
      });
    }
    offMetric();
    resetStore();
    restore();
  }
});

test('renderUi 不灌 store 时，RuntimeSection 仍用传入的 liveState 快照', async () => {
  const offMetric = slotRegistry.registerList(
    'runtime.metrics',
    ({ liveState }: { liveState?: { partial?: string } }) => h('span', null, '流式正文', liveState?.partial ?? ''),
    { pluginId: 'stream-metric', meta: { hasContent: () => true } },
  );
  resetStore();
  try {
    const html = await renderUi(
      h(RuntimeSection, {
        liveState: { ...baseLive, partial: 'SNAPSHOT' },
        botId: BOT.id,
        developerMode: false,
      }),
    );
    assert.ok(html.includes('SNAPSHOT'), 'SSR / 组件测试的 liveState prop 必须继续生效');
    assert.equal(html.includes('FIRST'), false);
  } finally {
    offMetric();
    resetStore();
  }
});

test('ChatArea 的 liveControlEqual 还在，工作台仍从它那里接收 liveState', () => {
  const area = readWebSource('features/chat/ChatArea.tsx');
  assert.match(
    area,
    /useSlice\(\(state\) => state\.threads\.live, liveControlEqual\)/,
    '不能拿掉 ChatArea 的控制面订阅（#670 的性能核心）',
  );
  assert.match(area, /<RightTaskPanel[\s\S]*?liveState=\{liveState\}/, '工作台仍接收 ChatArea 的 live');
});
