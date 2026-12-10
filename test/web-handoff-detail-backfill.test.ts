/**
 * #547 详情补查的**行为**覆盖（review B1）。
 *
 * 背景：`useBotHandoff` 里那段「终态详情缺 `result` 就向单条详情接口补查一次」的 effect，
 * 把它整个删掉，5 个相关测试文件全绿 —— 手验是通的，但没有任何回归保护。本文件把那四条行为钉在
 * **hook 层**（真渲染、真跑 effect、真打请求），删掉 effect 或用例覆盖的任一分支都必须变红。
 *
 * 为什么要一个渲染器：这个仓库原来的前端测试是「SSR 静态渲染 + 纯函数」（`helpers/web.ts` 的
 * `renderToStaticMarkup`），不跑 effect —— 而这里要测的恰好是 effect 的接线。所以用
 * `react-test-renderer`（纯 JS、不需要 DOM/jsdom，装在 `web/` 里保证与 `web/src/**` 用同一份 React）。
 *
 * 请求怎么打：`lib/api` 走全局 `fetch`，所以直接把 `globalThis.fetch` 换成可控桩即可，
 * 不动被测代码、也不加模块 mock。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
// React 18 的 act 需要这个全局标记，否则每条用例都会打一条「not wrapped in act」警告。
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface HandoffState {
  resultLoading: boolean;
  resultError: boolean;
  retryResult: () => void;
  current: { id: string; status: string; result?: string } | null;
  loading: boolean;
  entries: unknown[];
}

const { useBotHandoff } = await importWeb<{
  useBotHandoff: (open: boolean, task: any) => HandoffState;
}>('features/chat/handoff/useBotHandoff');

// ------------------------------------------------------------------ 桩：fetch + 渲染

type Route = (url: string) => Promise<unknown> | unknown;

const calls: string[] = [];

function installFetch(route: Route, options: { resetCalls?: boolean } = {}): () => void {
  const original = globalThis.fetch;
  if (options.resetCalls !== false) calls.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
    const body = await route(url);
    const text = JSON.stringify(body ?? {});
    return {
      ok: true,
      status: 200,
      json: async () => body ?? {},
      text: async () => text,
    };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

/** 返回一个 500：`api()` 会读 error 字段并抛出。 */
function installFailingFetch(message: string): () => void {
  const original = globalThis.fetch;
  calls.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
    return {
      ok: false,
      status: 500,
      json: async () => ({ error: message }),
      text: async () => JSON.stringify({ error: message }),
    };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** 把「渲染 + 等 effect 落地」收成一步（外面必须包在 act 里）。 */
async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await tick(ms);
  });
}

interface Harness {
  render: (open: boolean, task: any) => Promise<void>;
  states: HandoffState[];
  update: (open: boolean, task: any) => Promise<void>;
  unmount: () => void;
  latest: () => HandoffState;
}

/** 一个只跑 hook、不渲染任何 DOM 的组件：状态在这里被记下来供断言。 */
async function mountHook(open: boolean, task: any): Promise<Harness> {
  const states: HandoffState[] = [];
  const Harness = ({ open: isOpen, task: current }: { open: boolean; task: any }) => {
    states.push(useBotHandoff(isOpen, current));
    return null;
  };
  let tree: any;
  await act(async () => {
    tree = create(h(Harness, { open, task }));
  });
  const latest = () => states[states.length - 1]!;
  return {
    states,
    latest,
    async render(nextOpen, nextTask) {
      await act(async () => {
        tree.update(h(Harness, { open: nextOpen, task: nextTask }));
      });
    },
    async update(nextOpen, nextTask) {
      await act(async () => {
        tree.update(h(Harness, { open: nextOpen, task: nextTask }));
      });
    },
    unmount() {
      act(() => {
        tree.unmount();
      });
    },
  };
}

/** 一张「终态、有 resultChars 但没有 result」的卡：精简列表 / 时间线卡片就是长这样。 */
function terminalCard(patch: Record<string, unknown> = {}) {
  return {
    id: 'task-a',
    title: '把封面开关修好',
    priority: 'normal',
    status: 'completed',
    // 有模型与上下文快照 ⇒ `needsRuntimeMeta` 为假：本用例只让 **`needsDeferredResult`** 触发补查。
    model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
    contextTokens: 0,
    contextWindow: 128_000,
    result: '',
    resultChars: 120,
    ...patch,
  };
}

const detailCalls = () => calls.filter((url) => url.includes('/api/tasks/') || url.includes('/api/subagents/'));

// ------------------------------------------------------------------ 用例

test('B1-1: 终态卡缺 result 时补查**一次**，补查回来前是加载态、回来后正文落地', async () => {
  let release: (() => void) | null = null;
  const restore = installFetch(() => {
    return new Promise((resolve) => {
      release = () => resolve({ ...terminalCard(), result: '修好了：开关默认值改成 false，并补了回归用例。' });
    });
  });
  try {
    const harness = await mountHook(true, terminalCard());
    await settle();

    assert.equal(detailCalls().length, 1, `终态详情必须补查一次（实际请求：${JSON.stringify(calls)}）`);
    assert.equal(harness.latest().resultLoading, true, '补查在途时要有加载态（弹窗里那 240ms 的「正在读取」）');
    assert.equal(harness.latest().current?.result, '', '补查回来之前正文是空的');

    if (!release) throw new Error('补查请求没发出去');
    await act(async () => {
      release!();
      await tick(10);
    });

    assert.equal(harness.latest().current?.result, '修好了：开关默认值改成 false，并补了回归用例。');
    assert.equal(harness.latest().resultLoading, false, '落地后加载态必须消失');
    assert.equal(harness.latest().resultError, false);
    assert.equal(detailCalls().length, 1, '同一条详情只补查一次，不重复打请求');

    await settle(60);
    assert.equal(detailCalls().length, 1, '轮询 / 重渲染都不许把补查再来一遍');
    harness.unmount();
  } finally {
    restore();
  }
});

test('B1-2: 运行中的详情**不补查**（只走那一次状态轮询）', async () => {
  // 轮询的请求挂着不 resolve：这样「补查多发了一次」会清楚地变成第 2 条请求。
  const restore = installFetch(() => new Promise(() => {}));
  try {
    const harness = await mountHook(
      true,
      terminalCard({ id: 'run-1', status: 'running', result: '', resultChars: 900 }),
    );
    await settle(40);

    assert.equal(calls.length, 1, `运行中只该有轮询那一次请求（实际：${JSON.stringify(calls)}）`);
    assert.equal(harness.latest().resultLoading, false, '运行中没有「读取结论」这回事');
    assert.equal(harness.latest().current?.result, '', '运行中本来就没有结论，别去翻旧快照');
    harness.unmount();
  } finally {
    restore();
  }
});

test('B1-3: 补查失败要暴露失败态，`retryResult()` 能重来一次并成功', async () => {
  const restoreFail = installFailingFetch('boom');
  try {
    const harness = await mountHook(true, terminalCard());
    await settle(30);

    assert.equal(harness.latest().resultError, true, '失败必须能被界面看见（弹窗里那条「读取失败，重试」）');
    assert.equal(harness.latest().resultLoading, false, '失败后不能一直转圈');
    assert.equal(detailCalls().length, 1);

    // 解除失败桩 → 点「重试」→ 再补查一次并成功。
    restoreFail();
    // 不清 `calls`：要数的是「重试有没有真的再打一次」，不是「新桩之后打了几次」。
    const restoreOk = installFetch(() => ({ ...terminalCard(), result: '第二次成功了。' }), { resetCalls: false });
    try {
      await act(async () => {
        harness.latest().retryResult();
      });
      await settle(30);
      assert.equal(detailCalls().length, 2, `重试要真的再打一次请求（实际：${JSON.stringify(calls)}）`);
      assert.equal(harness.latest().resultError, false, '重试成功后失败态必须清掉');
      assert.equal(harness.latest().current?.result, '第二次成功了。');
    } finally {
      restoreOk();
    }
    harness.unmount();
  } finally {
    // 两个桩都已经 restore 过：这里不重复恢复，避免把真实 fetch 换成「桩的父版本」。
  }
});

test('B1-4: 150ms 内连切两张卡 → 最终显示后一张，不残留前一张的结论', async () => {
  const restore = installFetch(async (url) => {
    if (url.includes('task-a')) {
      // 前一张慢 80ms 才回来：切走之后它必须被丢掉（否则就会「串」到后一张卡上）。
      await tick(80);
      return { ...terminalCard({ id: 'task-a' }), result: 'A 的结论' };
    }
    await tick(5);
    return { ...terminalCard({ id: 'task-b', title: '另一件事' }), result: 'B 的结论' };
  });
  try {
    const harness = await mountHook(true, terminalCard({ id: 'task-a' }));
    await settle(25);
    await harness.update(true, terminalCard({ id: 'task-b', title: '另一件事' }));
    await settle(150);

    assert.equal(harness.latest().current?.id, 'task-b', '显示的是后一张卡');
    assert.equal(harness.latest().current?.result, 'B 的结论', '正文是后一张的');
    assert.equal(harness.latest().resultLoading, false, '后一张已经读完，不该还在转圈');
    assert.equal(harness.latest().resultError, false);
    assert.ok(
      !String(harness.latest().current?.result ?? '').includes('A 的结论'),
      '前一张迟到的补查不许写回来（这是「连切两个不串」的那条回归）',
    );
    harness.unmount();
  } finally {
    restore();
  }
});

test('B1-5: 关掉再看同一张卡 → 重新补查（fetchedDetailKeys 只在一次打开期间生效）', async () => {
  const restore = installFetch(() => ({ ...terminalCard(), result: '结论' }));
  try {
    const harness = await mountHook(true, terminalCard());
    await settle(20);
    assert.equal(detailCalls().length, 1);

    await harness.update(false, null);
    await settle(10);
    await harness.update(true, terminalCard());
    await settle(20);
    assert.equal(detailCalls().length, 2, '重新打开要能再查一次，不能被上一次的「已查过」挡住');
    assert.equal(harness.latest().current?.result, '结论');
    harness.unmount();
  } finally {
    restore();
  }
});
