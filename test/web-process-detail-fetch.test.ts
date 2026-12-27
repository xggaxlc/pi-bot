/**
 * #567 P1 的回归保护：放大弹窗的 `/content` 补拉**不许自激**。
 *
 * 被修的病：`ProcessStepDetailDialog` 的补拉 effect 依赖里带着 `fetchedTextByKey` / `fetchedArgsByKey` 两个
 * map 对象。当 `/content` 返回 200 但**没有 `toolArgs`**（延迟入参被投影掉了，后端只回 `text`）时，
 * `.then` 里 `setFetchedTextByKey(prev => ({...prev}))` 换出一个新对象 → effect 重跑 →
 * `fetchedArgsByKey[key]` 仍是 undefined → 判定「还要拉入参」→ 再发一次……reviewer 实测 12 轮 12 次仍在循环。
 *
 * 怎么测：补拉逻辑已经搬进 `features/chat/useProcessDetailFetch`，这里用 `react-test-renderer` 真渲染这个 hook
 * （真跑 effect、真打请求），把 `globalThis.fetch` 换成可控桩 —— 与 `web-handoff-detail-backfill.test.ts`
 * 同一套路。不挂整个弹窗是因为 Radix 的 `Dialog.Content` 要 DOM（`document is not defined`），
 * 而这条回归的全部逻辑都在 hook 里。
 *
 * 负对照：把 hook 里的 `attempted` 判据去掉（`attempted: false`）后，`miss 只请求一次` 那条会红 ——
 * 已手工跑过 mutation，见交付说明。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface DetailState {
  text: string;
  args?: Record<string, unknown>;
  argsIncomplete: boolean;
  argsUnavailable: boolean;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

const { planDetailFetch, useProcessDetailFetch } = await importWeb<{
  planDetailFetch: (input: any) => { needText: boolean; needArgs: boolean; request: boolean };
  useProcessDetailFetch: (params: any) => DetailState;
}>('features/chat/useProcessDetailFetch');

// ------------------------------------------------------------------ 桩：fetch + 渲染

const calls: string[] = [];

/** 每一轮请求返回什么由它决定；`undefined` 表示这个请求永远不 resolve。 */
type Responder = (url: string, round: number) => unknown;

function installFetch(responder: Responder): () => void {
  const original = globalThis.fetch;
  calls.length = 0;
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: any) => {
    const url = String(input);
    calls.push(url);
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
    const text = JSON.stringify(body ?? {});
    return { ok: true, status: 200, json: async () => body ?? {}, text: async () => text };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await tick(ms);
  });
}

/** 一条「正文已下发、入参被投影掉」的工具步骤：`toolArgsChars > 0` 但没有 `toolArgs`。 */
function deferredToolItem(key = 'step-1', patch: Record<string, unknown> = {}) {
  return {
    key,
    kind: 'tool' as const,
    toolName: 'write',
    text: '',
    entryId: `entry-${key}`,
    conversationId: 'c1',
    toolArgsChars: 4096,
    status: 'done' as const,
    ...patch,
  };
}

interface Harness {
  latest: () => DetailState;
  update: (open: boolean, items: any[]) => Promise<void>;
  unmount: () => void;
}

async function mount(open: boolean, items: any[]): Promise<Harness> {
  const states: DetailState[] = [];
  const Harness = ({ open: isOpen, items: current }: { open: boolean; items: any[] }) => {
    states.push(
      useProcessDetailFetch({
        open: isOpen,
        items: current,
        item: current[0],
        conversationId: 'c1',
      }),
    );
    return null;
  };
  let tree: any;
  await act(async () => {
    tree = create(h(Harness, { open, items }));
  });
  return {
    latest: () => states[states.length - 1]!,
    async update(nextOpen, nextItems) {
      await act(async () => {
        tree.update(h(Harness, { open: nextOpen, items: nextItems }));
      });
    },
    unmount() {
      act(() => {
        tree.unmount();
      });
    },
  };
}

const contentCalls = () => calls.filter((url) => url.includes('/content'));

// ------------------------------------------------------------------ 用例

test('P1-1: `/content` 回 200 但没有 toolArgs（miss）→ 只请求一次，重渲染 12 轮也不许再发', async () => {
  // 响应里只有 text，没有 toolArgs：修复前这正是自激的燃料。
  const restore = installFetch(() => ({ text: '命令输出若干行' }));
  try {
    const harness = await mount(true, [deferredToolItem()]);
    await settle(30);

    assert.equal(contentCalls().length, 1, `miss 只该发一次请求（实际 ${contentCalls().length} 次：${JSON.stringify(calls)}）`);
    assert.equal(harness.latest().loading, false, '落地后不能一直转圈');
    assert.equal(harness.latest().error, null, 'miss 不是错误，不弹失败态');
    assert.equal(harness.latest().text, '命令输出若干行', '拿到的正文要显示出来');

    // 12 轮「父组件重渲染」（每轮都是新的 items 数组 / 新的 item 对象）：修复前每轮都会再发一次。
    for (let round = 0; round < 12; round += 1) {
      await harness.update(true, [deferredToolItem()]);
      await settle(5);
    }
    assert.equal(
      contentCalls().length,
      1,
      `12 轮重渲染后仍然是 1 次请求（实际 ${contentCalls().length} 次 —— 这就是 #567 的自激）`,
    );
    harness.unmount();
  } finally {
    restore();
  }
});

test('P1-2: 负对照 —— 同一 miss 场景下若判据不看「已尝试过」，12 轮会发 12 次', () => {
  // 直接拿纯判据复现旧逻辑：不看 attempted（等价于修复前依赖两个 map 的写法），
  // 只要缓存里没有 args 就一直判定「还得拉」。这是 P1-1 为什么会红的对照面。
  let requests = 0;
  // oxlint-disable-next-line eslint/no-unassigned-vars -- 负对照故意不赋值（恒为 undefined）来模拟缓存始终 miss
  let fetchedArgs: Record<string, unknown> | undefined;
  for (let round = 0; round < 12; round += 1) {
    const plan = planDetailFetch({
      kind: 'tool',
      status: 'done',
      entryId: 'entry-1',
      conversationId: 'c1',
      text: '',
      toolArgs: undefined,
      toolArgsChars: 4096,
      fetchedArgs,
      attempted: false, // ← 旧写法：没有「这条已经请求过」的概念
    });
    if (plan.request) requests += 1;
    // miss 响应：没有 toolArgs，缓存永远拿不到 → 下一轮依旧判定要拉。
  }
  assert.equal(requests, 12, '不记录已尝试 ⇒ 每轮都重发（这就是被修的 bug）');

  // 修复后的判据：第二次起 attempted=true，直接停。
  let fixedRequests = 0;
  let attempted = false;
  for (let round = 0; round < 12; round += 1) {
    const plan = planDetailFetch({
      kind: 'tool',
      status: 'done',
      entryId: 'entry-1',
      conversationId: 'c1',
      text: '',
      toolArgs: undefined,
      toolArgsChars: 4096,
      fetchedArgs: undefined,
      attempted,
    });
    if (plan.request) {
      fixedRequests += 1;
      attempted = true;
    }
  }
  assert.equal(fixedRequests, 1, '记录已尝试 ⇒ 同一 miss 只发一次');
});

test('P1-3: 有 toolArgs 的响应负对照 —— 一次即停，参数落地', async () => {
  const args = { path: 'report.md', content: 'x'.repeat(4096) };
  const restore = installFetch(() => ({ text: '已写入', toolArgs: args }));
  try {
    const harness = await mount(true, [deferredToolItem()]);
    await settle(30);
    assert.equal(contentCalls().length, 1);
    assert.deepEqual(harness.latest().args, args, '入参要落到渲染值上');
    assert.equal(harness.latest().text, '已写入');

    for (let round = 0; round < 3; round += 1) {
      await harness.update(true, [deferredToolItem()]);
      await settle(5);
    }
    assert.equal(contentCalls().length, 1, '拿到 args 之后一次都不许再发');
    harness.unmount();
  } finally {
    restore();
  }
});

test('P1-4: 失败要露出失败态；点「重试」才再发一次（+1），成功后失败态清掉', async () => {
  let fail = true;
  const restore = installFetch(() =>
    fail ? new Error('boom') : { text: '第二次拿到了', toolArgs: { path: 'a.ts' } },
  );
  try {
    const harness = await mount(true, [deferredToolItem()]);
    await settle(30);

    assert.equal(contentCalls().length, 1);
    assert.match(String(harness.latest().error), /加载失败/, '失败必须能被界面看见');
    assert.equal(harness.latest().loading, false);

    // 失败后不许自动重试：再等几轮，请求数不变。
    for (let round = 0; round < 3; round += 1) {
      await harness.update(true, [deferredToolItem()]);
      await settle(5);
    }
    assert.equal(contentCalls().length, 1, '失败不许自动重发');

    fail = false;
    await act(async () => {
      harness.latest().retry();
    });
    await settle(30);
    assert.equal(contentCalls().length, 2, `点「重试」要真的再发一次（实际 ${contentCalls().length} 次）`);
    assert.equal(harness.latest().error, null, '重试成功后失败态要清掉');
    assert.equal(harness.latest().text, '第二次拿到了');
    assert.deepEqual(harness.latest().args, { path: 'a.ts' });

    // 重试也只放行一次：再点没点，都不会自己再发。
    for (let round = 0; round < 3; round += 1) {
      await harness.update(true, [deferredToolItem()]);
      await settle(5);
    }
    assert.equal(contentCalls().length, 2);
    harness.unmount();
  } finally {
    restore();
  }
});

test('P1-5: 换一组步骤（key 变了）→ 已尝试记录重置，同一 key 回到新一组里能再查一次', async () => {
  const restore = installFetch(() => ({ text: '正文' }));
  try {
    const harness = await mount(true, [deferredToolItem('step-a')]);
    await settle(30);
    assert.equal(contentCalls().length, 1);

    // 换到另一组步骤（key 变了 → 签名变了 → 重置），再切回来：应该允许再查一次。
    await harness.update(true, [deferredToolItem('step-b')]);
    await settle(20);
    await harness.update(true, [deferredToolItem('step-a')]);
    await settle(20);

    assert.equal(contentCalls().length, 3, `换组后每条 key 各能再查一次（实际 ${contentCalls().length} 次：${JSON.stringify(calls)}）`);
    harness.unmount();
  } finally {
    restore();
  }
});

test('P1-6: 关窗再打开 → 允许重新查一次（不能在关闭期间被永久锁死）', async () => {
  const restore = installFetch(() => ({ text: '正文' }));
  try {
    const harness = await mount(true, [deferredToolItem()]);
    await settle(30);
    assert.equal(contentCalls().length, 1);

    await harness.update(false, [deferredToolItem()]);
    await settle(10);
    await harness.update(true, [deferredToolItem()]);
    await settle(20);

    assert.equal(contentCalls().length, 2, '重新打开要能再查一次');
    harness.unmount();
  } finally {
    restore();
  }
});

test('P1-7: 运行中的步骤不补拉；纯判据在缺定位 / 进行中 / 已拿过时都不发请求', () => {
  const base = {
    kind: 'tool' as const,
    entryId: 'entry-1',
    conversationId: 'c1',
    text: '',
    toolArgsChars: 4096,
    attempted: false,
  };
  assert.equal(planDetailFetch({ ...base, status: 'running' }).request, false, '运行中的步骤不补拉');
  assert.equal(planDetailFetch({ ...base, status: 'pending' }).request, false);
  assert.equal(planDetailFetch({ ...base, status: 'done' }).request, true, '终态缺入参才补拉');
  assert.equal(planDetailFetch({ ...base, status: 'done', entryId: undefined }).request, false, '没有 entryId 发不出去');
  assert.equal(planDetailFetch({ ...base, status: 'done', conversationId: undefined }).request, false, '没有会话定位也不发');
  assert.equal(planDetailFetch({ ...base, status: 'done', attempted: true }).request, false, '试过了就不再发');
  assert.equal(planDetailFetch({ ...base, status: 'done', fetchedArgs: { a: 1 } }).request, false, '已经拿到入参');
  assert.equal(
    planDetailFetch({ ...base, status: 'done', text: '已经下发的正文', textChars: 20, toolArgsChars: 0 }).request,
    false,
    '正文与入参都没被投影时不必再拉',
  );
  assert.equal(
    planDetailFetch({ ...base, status: 'done', text: '已经下发的正文', textChars: 20 }).request,
    true,
    '正文到位但入参仍被投影时，还得补拉一次（一次请求同时带回两项）',
  );
  assert.equal(
    planDetailFetch({ ...base, status: 'done', toolArgs: { path: 'a.ts' } }).request,
    false,
    '入参本来就内联时不必再拉',
  );
  assert.equal(
    planDetailFetch({ ...base, status: 'done', kind: 'thinking', text: '', entryId: 'e1' }).request,
    true,
    '思考正文缺失同样按需补拉',
  );
});

test('P2-1: 判据 —— 截断预览（有 toolArgs 但 toolArgsTruncated）同样算「缺入参」，终态才补拉', () => {
  const truncated = {
    kind: 'tool' as const,
    entryId: 'entry-1',
    conversationId: 'c1',
    text: '',
    toolArgs: { command: 'x'.repeat(4000) },
    toolArgsTruncated: true,
    toolArgsChars: 9000,
    attempted: false,
  };
  assert.equal(
    planDetailFetch({ ...truncated, status: 'done' }).needArgs,
    true,
    '截断预览有值但不完整：必须补拉（修复前被当完整参数，needArgs=false）',
  );
  assert.equal(planDetailFetch({ ...truncated, status: 'running' }).request, false, '运行中的步骤仍不补拉');
  assert.equal(
    planDetailFetch({ ...truncated, status: 'done', fetchedArgs: { command: 'full' } }).needArgs,
    false,
    '补到完整入参后不再请求',
  );
  assert.equal(
    planDetailFetch({ ...truncated, status: 'done', toolArgsTruncated: false }).needArgs,
    false,
    '没有截断标记的完整入参不该触发请求',
  );
});

test('P2-2: 截断预览 + `/content` 只回 text（没入参）→ 露出「参数暂不可用」，且只发一次、重试才再发', async () => {
  const truncatedItem = () => ({
    key: 'step-trunc',
    kind: 'tool' as const,
    toolName: 'bash',
    text: '',
    entryId: 'entry-trunc',
    conversationId: 'c1',
    toolArgs: { command: 'x'.repeat(4000) },
    toolArgsTruncated: true,
    toolArgsChars: 9000,
    status: 'done' as const,
  });

  const restore = installFetch(() => ({ text: '命令输出若干行' }));
  try {
    const harness = await mount(true, [truncatedItem()]);
    await settle(30);

    assert.equal(contentCalls().length, 1, '截断预览只补拉一次');
    assert.equal(harness.latest().argsIncomplete, true, '入参仍不完整：UI 要标注');
    assert.equal(harness.latest().argsUnavailable, true, '拿不到就要露出可重试的失败态，不能静默留空壳');
    assert.equal(
      harness.latest().args?.command.length,
      4000,
      '补不到时回落到截断预览（有标记、不许复制），而不是空',
    );

    // 重渲染若干轮不许自激
    for (let i = 0; i < 12; i += 1) {
      await harness.update(true, [truncatedItem()]);
      await settle(1);
    }
    assert.equal(contentCalls().length, 1, 'miss 后重渲染不许再发请求');

    // 点重试 → 允许再发一次；这次后端给到完整入参
    const restoreFull = installFetch(() => ({ text: '命令输出若干行', toolArgs: { command: 'x'.repeat(9000) } }));
    try {
      await act(async () => {
        harness.latest().retry();
      });
      await settle(30);
      assert.equal(contentCalls().length, 1, '重试只发一次');
      assert.equal(harness.latest().argsIncomplete, false, '拿到完整入参后不再是「不完整」');
      assert.equal(harness.latest().argsUnavailable, false);
      assert.equal(harness.latest().args?.command.length, 9000);
    } finally {
      restoreFull();
    }
    harness.unmount();
  } finally {
    restore();
  }
});
