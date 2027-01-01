/**
 * #568 review P2：`BotSkillsModal` 的自动补拉**不许自激**。
 *
 * 病根：`reload` 曾是 `useCallback(…, [activeBot.id, onCatalogLoaded])`，而父组件（`CapabilitiesSection`）
 * 传的是内联箭头函数 —— 父组件每重渲染一次回调就换一个身份，自动补拉的 effect 跟着重跑，
 * 一次开合能把 `/api/skills/:id` 打十几次（父组件拿不到目录、或请求失败时尤其明显：`setSkills` 永远不发生，
 * 于是每次重渲染都再打一次）。
 *
 * 怎么测：规则搬进 `lib/skillsCatalogGate.ts`（纯函数）与 `features/dialogs/useSkillsCatalog.ts`（hook），
 * 这里用 `react-test-renderer` 真渲染这个 hook（真跑 effect、真打请求），`globalThis.fetch` 换成计数桩
 * —— 与 `web-process-detail-fetch.test.ts` 同一套路。不挂整个弹窗是因为 Radix 的 `Dialog.Content` 要 DOM。
 *
 * 负对照：把 hook 里的守门去掉（自动补拉改成每次都 `load('manual')`，或把 `onCatalogLoaded` 放回 effect
 * 依赖），「父组件重渲染 4 次只请求 1 次」与「关掉再开才第二次补拉」两条都会红（已手工跑过 mutation）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { createSkillsCatalogGate } = await importWeb<{
  createSkillsCatalogGate: <T>() => {
    readonly pending: boolean;
    load: (
      mode: 'auto' | 'manual',
      fetcher: () => Promise<T>,
    ) => { started: boolean; outcome: Promise<{ status: string; value?: T; error?: unknown }> };
    reset: () => void;
  };
}>('features/dialogs/lib/skillsCatalogGate');

const { useSkillsCatalog } = await importWeb<{
  useSkillsCatalog: (params: {
    open: boolean;
    botId: string;
    initialCatalog?: any;
    onCatalogLoaded?: (catalog: any) => void;
  }) => { catalog: any; loading: boolean; error: string; reload: () => void };
}>('features/dialogs/useSkillsCatalog');

// ------------------------------------------------------------------ 桩：fetch

const calls: string[] = [];
/** 同一个 URL 返回同一个对象：否则「每渲染一次就重新 setCatalog」会自己转成死循环，负对照只能靠超时暴露。 */
const bodies = new Map<string, unknown>();

/**
 * 请求风暴的安全网：被修的病就是「一次开合打十几次」。真回归时不要挂住整个测试进程，
 * 打到第 13 次就返回一个永不 resolve 的 promise，让 `calls.length` 的断言直接把数字报出来。
 */
const STORM_LIMIT = 12;

function installFetch(responder: (url: string, round: number) => unknown): () => void {
  const original = globalThis.fetch;
  calls.length = 0;
  bodies.clear();
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
    if (calls.length > STORM_LIMIT) return new Promise(() => {});
    const body = responder(url, calls.length);
    if (body === undefined) return new Promise(() => {});
    if (body instanceof Error) {
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: body.message }),
        text: async () => JSON.stringify({ error: body.message }),
      };
    }
    const stable = bodies.has(url) ? bodies.get(url) : body;
    bodies.set(url, stable);
    const text = JSON.stringify(stable ?? {});
    return { ok: true, status: 200, json: async () => stable ?? {}, text: async () => text };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

async function settle(ms = 10): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const catalogOf = (botId: string, privateCount = 1) => ({
  botId,
  private: Array.from({ length: privateCount }, (_, idx) => ({
    name: `p-${idx}`,
    description: '私有',
    source: 'bot',
    hidden: false,
    dir: `/tmp/${botId}/skills/p-${idx}`,
  })),
  shared: [],
  counts: { private: privateCount, shared: 0, indexVisible: privateCount },
  roots: { private: '/tmp/p', shared: '/tmp/s', agents: '/tmp/a', builtin: '/tmp/b' },
});

// ------------------------------------------------------------------ 纯函数：守门规则

test('gate：一个周期内 auto 只发一次，在途请求复用不叠加', async () => {
  const gate = createSkillsCatalogGate<{ ok: number }>();
  let fetches = 0;
  let release!: (value: { ok: number }) => void;
  const fetcher = () => {
    fetches += 1;
    return new Promise<{ ok: number }>((resolve) => {
      release = resolve;
    });
  };

  const first = gate.load('auto', fetcher);
  const concurrent = gate.load('auto', fetcher);
  assert.equal(first.started, true);
  assert.equal(concurrent.started, false, '在途请求应被复用，不该再发一条');
  assert.equal(fetches, 1);
  assert.equal(gate.pending, true);

  release({ ok: 1 });
  const [a, b] = await Promise.all([first.outcome, concurrent.outcome]);
  assert.deepEqual(a, { status: 'loaded', value: { ok: 1 } });
  assert.deepEqual(b, a, '复用方拿到的应是同一份结果');
  assert.equal(gate.pending, false);

  // 同一周期内再来一次 auto：跳过，不发请求
  const again = gate.load('auto', fetcher);
  assert.equal(again.started, false);
  assert.deepEqual(await again.outcome, { status: 'skipped' });
  assert.equal(fetches, 1);

  // 刷新按钮（manual）：本周期内仍然重拉
  const manual = gate.load('manual', fetcher);
  assert.equal(manual.started, true);
  assert.equal(fetches, 2);
  release({ ok: 2 });
  assert.deepEqual(await manual.outcome, { status: 'loaded', value: { ok: 2 } });
});

test('gate：失败落成 outcome 不抛；本周期不再自动重试，reset 后可以再来', async () => {
  const gate = createSkillsCatalogGate<{ ok: number }>();
  let fetches = 0;
  const failing = async () => {
    fetches += 1;
    throw new Error('boom');
  };

  const first = gate.load('auto', failing);
  const outcome = await first.outcome;
  assert.equal(outcome.status, 'failed');
  assert.equal((outcome.error as Error).message, 'boom');

  const skipped = gate.load('auto', failing);
  assert.deepEqual(await skipped.outcome, { status: 'skipped' });
  assert.equal(fetches, 1, '自动补拉失败后不该在同一个开合周期里自己重试（那是请求风暴的另一种形状）');

  const retry = gate.load('manual', failing);
  assert.equal(retry.started, true, '失败重试按钮必须能真的再打一次');
  await retry.outcome;
  assert.equal(fetches, 2);

  gate.reset();
  const afterReset = gate.load('auto', failing);
  assert.equal(afterReset.started, true, 'reset 后是新周期，允许再自动补拉一次');
  await afterReset.outcome;
  assert.equal(fetches, 3);
});

// ------------------------------------------------------------------ hook：真跑 effect

interface HookState {
  catalog: any;
  loading: boolean;
  error: string;
  reload: () => void;
}

const states: HookState[] = [];
const delivered: any[] = [];

/**
 * 故意把 `onCatalogLoaded` 写成**内联箭头函数**：父组件每次渲染都是新身份，正是回归的触发条件。
 * `n` 只用来保证 react-test-renderer 真的重渲染（props 不变时 React 会 bail out）。
 */
function Harness(props: { open: boolean; botId: string; n: number; initialCatalog?: any }) {
  const state = useSkillsCatalog({
    open: props.open,
    botId: props.botId,
    initialCatalog: props.initialCatalog ?? null,
    onCatalogLoaded: (catalog) => {
      delivered.push(catalog);
    },
  });
  states.push(state);
  return null;
}

const latest = (): HookState => states[states.length - 1]!;

test('hook：父组件反复重渲染只补拉一次；关掉再开才第二次；刷新按钮随时重拉', async () => {
  const restore = installFetch((url) => catalogOf(url.split('/').pop() ?? 'bot-a'));
  states.length = 0;
  delivered.length = 0;
  try {
    let tree: any;
    await act(async () => {
      tree = create(h(Harness, { open: true, botId: 'bot-a', n: 0 }));
    });
    await settle();

    assert.deepEqual(calls, ['/api/skills/bot-a'], '进弹窗应自动补拉一次');
    assert.equal(latest().loading, false);
    assert.equal(latest().catalog?.botId, 'bot-a');
    assert.equal(delivered.length, 1, 'onCatalogLoaded 应把目录回给父组件一次');

    // 父组件重渲染 4 次（内联回调换 4 次身份）：不许再打请求
    for (let n = 1; n <= 4; n += 1) {
      await act(async () => {
        tree.update(h(Harness, { open: true, botId: 'bot-a', n }));
      });
      await settle(5);
    }
    assert.equal(calls.length, 1, `父组件重渲染不该重复请求 /api/skills/:id（实际 ${calls.length} 次）`);
    assert.equal(delivered.length, 1);

    // 关掉再开 = 新周期：再自动补拉一次
    await act(async () => {
      tree.update(h(Harness, { open: false, botId: 'bot-a', n: 5 }));
    });
    await settle(5);
    await act(async () => {
      tree.update(h(Harness, { open: true, botId: 'bot-a', n: 6 }));
    });
    await settle();
    assert.equal(calls.length, 2, '一次开合只自动补拉一次，重新打开应再补一次');

    // 刷新按钮：手动重拉
    await act(async () => {
      latest().reload();
    });
    await settle();
    assert.equal(calls.length, 3, '刷新按钮必须能真的重拉');

    await act(async () => {
      tree.unmount();
    });
  } finally {
    restore();
  }
});

test('hook：在途请求期间的重渲染与手动刷新都不叠加请求；父组件喂了目录就不拉', async () => {
  // 第一轮永不 resolve，模拟慢请求
  let restore = installFetch(() => undefined);
  states.length = 0;
  delivered.length = 0;
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(Harness, { open: true, botId: 'bot-b', n: 0 }));
    });
    await settle(5);
    assert.equal(calls.length, 1);

    for (let n = 1; n <= 3; n += 1) {
      await act(async () => {
        tree.update(h(Harness, { open: true, botId: 'bot-b', n }));
      });
      await settle(2);
    }
    await act(async () => {
      latest().reload();
    });
    await settle(5);
    assert.equal(calls.length, 1, '在途请求应被复用，重渲染与手动刷新都不该叠出第二条');

    await act(async () => {
      tree.unmount();
    });
  } finally {
    restore();
  }

  // 第二轮：父组件已经持有同一个 Bot 的目录 → 直接收下，不发请求
  restore = installFetch(() => catalogOf('bot-c'));
  states.length = 0;
  try {
    await act(async () => {
      tree = create(h(Harness, { open: true, botId: 'bot-c', n: 0, initialCatalog: catalogOf('bot-c', 2) }));
    });
    await settle(5);
    assert.deepEqual(calls, [], '父组件喂来的目录（同一 Bot）应直接用，不必再拉');
    assert.equal(latest().catalog?.counts.private, 2);
    await act(async () => {
      tree.unmount();
    });
  } finally {
    restore();
  }
});

// ------------------------------------------------------------------ 竞态与重复 set

/** 可控 resolve 的 fetch 桩：每个 URL 一个在途 promise，由测试决定谁先回。 */
function installDeferredFetch() {
  const original = globalThis.fetch;
  const urls: string[] = [];
  const resolvers = new Map<string, (body: unknown) => void>();
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    urls.push(url);
    const body = await new Promise<unknown>((resolve) => {
      resolvers.set(url, resolve);
    });
    const text = JSON.stringify(body ?? {});
    return { ok: true, status: 200, json: async () => body ?? {}, text: async () => text };
  };
  return {
    urls,
    resolve(url: string, body: unknown) {
      const resolver = resolvers.get(url);
      assert.ok(resolver, `没有在途的请求：${url}`);
      resolvers.delete(url);
      resolver!(body);
    },
    restore() {
      (globalThis as unknown as Record<string, unknown>).fetch = original;
    },
  };
}

test('hook：切 Bot 时旧请求后到不覆盖新目录，也不提前关掉新请求的 loading', async () => {
  const deferred = installDeferredFetch();
  states.length = 0;
  delivered.length = 0;
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(Harness, { open: true, botId: 'bot-a', n: 0 }));
    });
    await settle(5);
    assert.deepEqual(deferred.urls, ['/api/skills/bot-a']);
    assert.equal(latest().loading, true);

    // 弹窗还开着，换成另一个 Bot：新周期 + 新请求，旧的还在路上
    await act(async () => {
      tree.update(h(Harness, { open: true, botId: 'bot-b', n: 1 }));
    });
    await settle(5);
    assert.deepEqual(deferred.urls, ['/api/skills/bot-a', '/api/skills/bot-b']);
    assert.equal(latest().loading, true);

    // 旧 Bot 的响应先回：目录与 loading 都必须原样不动（generation 不等 → 丢弃）
    await act(async () => {
      deferred.resolve('/api/skills/bot-a', catalogOf('bot-a'));
    });
    await settle(5);
    assert.equal(latest().catalog, null, '旧 Bot 的目录后到不该被收下（会把新 Bot 的覆盖掉）');
    assert.equal(latest().loading, true, '旧请求回来不该把新请求的 loading 提前关掉');
    assert.equal(delivered.length, 0, '旧请求的结果也不该回给父组件');

    // 新 Bot 的响应到：这才是当前周期的结果
    await act(async () => {
      deferred.resolve('/api/skills/bot-b', catalogOf('bot-b'));
    });
    await settle(5);
    assert.equal(latest().catalog?.botId, 'bot-b');
    assert.equal(latest().loading, false);
    assert.equal(latest().error, '');
    assert.deepEqual(
      delivered.map((catalog) => catalog.botId),
      ['bot-b'],
    );

    await act(async () => {
      tree.unmount();
    });
  } finally {
    deferred.restore();
  }
});

test('hook：同一 Bot 的 initialCatalog 换对象身份但内容相同 → 不请求、不重复 setCatalog', async () => {
  const restore = installFetch(() => catalogOf('bot-d'));
  states.length = 0;
  delivered.length = 0;
  const fed = catalogOf('bot-d', 2);
  let tree: any;
  try {
    await act(async () => {
      tree = create(h(Harness, { open: true, botId: 'bot-d', n: 0, initialCatalog: fed }));
    });
    await settle(5);
    assert.deepEqual(calls, [], '父组件喂了同一 Bot 的目录就不该再拉');
    assert.equal(latest().catalog, fed, '喂来的目录应原样收下');

    const rendersBefore = states.length;
    for (let n = 1; n <= 3; n += 1) {
      // 每次都是新对象、同内容、同 botId（父组件内联构造的目录就是这样）
      await act(async () => {
        tree.update(h(Harness, { open: true, botId: 'bot-d', n, initialCatalog: catalogOf('bot-d', 2) }));
      });
      await settle(3);
    }
    assert.deepEqual(calls, [], '同一 Bot 的目录换对象身份不该再请求');
    assert.equal(latest().catalog, fed, '不该把目录换成新对象身份（说明白跑了一次 setCatalog）');
    assert.equal(
      states.length - rendersBefore,
      3,
      `每次 update 只该有一次渲染；多出来的就是多余的 setCatalog（实际 ${states.length - rendersBefore} 次）`,
    );

    await act(async () => {
      tree.unmount();
    });
  } finally {
    restore();
  }
});
