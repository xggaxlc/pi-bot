/**
 * R-06（07-web W-i 第二段）：卡片入口与两态文案 —— **只消费 `continueAffordance()`**。
 *
 * 五条判据（工单 §4）：
 *   1. 运行中的卡显示「插话」、不显示「继续交代」；
 *   2. `failed + turn_limit` 显示「继续交代」（文案来自 `CONTINUE_LABELS`）；
 *   3. `failed + provider_error` 两个都不显示（D190 的口径：点了后端必拒）；
 *   4. 点一次只打一次请求（stub `fetch` 计数）；
 *   5. 失败响应 → 卡上出现错误行，不是空 `catch`。
 *
 * 基座是 `test/helpers/web.ts` 的 `renderUi`（`react-dom/server` 静态渲染，不跑 effect、不处理点击）：
 * 「点击」这一步走的是组件真正调用的那个函数（`runWorkGesture`），用 stub `fetch` 数请求次数 ——
 * 这比在测试里再造一个 click 更有意义：删掉接线、删掉闸，这里都会红。
 *
 * 详情是 Radix 弹窗：SSR 下 Portal 恒 null，所以先 `installSsrDialogPortal()`（G-20 的坑），
 * 否则「详情里有什么」一个字都断不到。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

// 必须在 import 任何弹窗**之前**（`module.registerHooks` 是进程内的 resolve 钩子）。
installSsrDialogPortal();

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { WorkCardDetail } = await importWeb<{ WorkCardDetail: any }>('features/board/WorkCardDetail');
const { continueAffordance } = await importWeb<{ continueAffordance: (task: any) => any }>('lib/continue');
const { createWorkGestureGate, runWorkGesture, workAffordance } = await importWeb<{
  createWorkGestureGate: () => any;
  runWorkGesture: (input: any) => Promise<any>;
  workAffordance: (card: any, task?: any) => any;
}>('lib/workGesture');

const T0 = 1_700_000_000_000;
const BOT = { id: 'bot-a', name: '豆见' };
const PEER = { id: 'bot-b', name: 'AI对话采集' };

/** 看板行：`taskConversationId` 是插话的目标会话（缺了它就没有可插话的地方，见 `workAffordance`）。 */
const boardTask = (over: Record<string, unknown> = {}): any => ({
  id: 't1',
  title: '写周报',
  spec: '',
  priority: 'normal',
  status: 'failed',
  fromBotId: BOT.id,
  fromConversationId: 'conv-1',
  toBotId: PEER.id,
  conversationId: 'conv-work',
  taskConversationId: 'conv-work',
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: T0,
  failureReason: '',
  resumeRound: 0,
  ...over,
});

const workCard = (over: Record<string, unknown> = {}): any => ({
  taskId: 't1',
  title: '写周报',
  direction: 'outbound',
  peerBotId: PEER.id,
  status: 'failed',
  latest: '已达轮次上限（1/1）',
  stages: [],
  decisions: [],
  ...over,
});

const renderCard = (props: Record<string, unknown> = {}): Promise<string> =>
  renderUi(h(WorkCard, { card: workCard(), peerBot: PEER, allBots: [BOT, PEER], ...props }));

const renderDetail = (props: Record<string, unknown> = {}): Promise<string> =>
  renderUi(
    h(WorkCardDetail, {
      open: true,
      onOpenChange: () => {},
      card: workCard(),
      peerBot: PEER,
      ...props,
    }),
  );

/** 只数关键节点，不比对整棵树（class 名一改就全红的断言只会被删掉）。 */
const count = (html: string, pattern: string): number => (html.match(new RegExp(pattern, 'g')) ?? []).length;
/** 可见文字：去掉标签再断言，否则「继续」+`<span>`「交代」这种分词永远匹配不上。 */
const textOf = (html: string): string => html.replace(/<[^>]*>/g, '');

// ─────────────────────────────────── 1. 运行中 → 插话

test('运行中的卡显示「插话」，不显示「继续交代」', async () => {
  const html = await renderCard({
    card: workCard({ status: 'running', latest: '正在写第 2 节' }),
    task: boardTask({ status: 'running' }),
    onInterject: () => {},
    onContinue: () => {},
  });

  assert.equal(count(html, 'data-work-interject='), 1, '一个「插话」');
  assert.match(html, />插话</, '文案是短的那一个');
  assert.equal(count(html, 'data-work-continue='), 0, '运行中不给「继续交代」');
  assert.equal(textOf(html).includes('继续交代'), false);
});

test('运行中的详情里只有插话输入框，占位文字写明说话对象', async () => {
  const html = await renderDetail({
    card: workCard({ status: 'running' }),
    task: boardTask({ status: 'running' }),
  });

  assert.equal(count(html, 'data-work-interject-input='), 1, '一个输入框');
  assert.equal(count(html, 'data-work-gesture="interject"'), 1, '一个提交按钮');
  assert.equal(count(html, 'data-work-gesture="continue"'), 0);
  assert.match(textOf(html), /插话给 AI对话采集/, '07-web-ux §3.4：输入框里写明对象');
  const textareaMatch = html.match(/<textarea[^>]*data-work-interject-input[^>]*>/);
  assert.ok(textareaMatch, '应渲染插话 textarea');
  assert.match(textareaMatch[0], /\brows="1"/, '单行紧凑输入框');
  assert.match(textareaMatch[0], /\bmin-h-10\b/, '输入框最小高度与右侧按钮对齐');
  assert.match(html, /<button[^>]*data-work-gesture="interject"[^>]*h-10|<button[^>]*h-10[^>]*data-work-gesture="interject"/, '按钮与输入框同高对齐');
  assert.equal(count(html, 'data-work-detail-stage='), 0, '没有阶段就不画空列表');
});

// ─────────────────────────────── 2 / 3. D190 的两态：只有 turn_limit 给「继续交代」

test('failed + turn_limit 的卡显示「继续交代」，同一行不出现第二个入口', async () => {
  const html = await renderCard({
    task: boardTask({ failureReason: 'turn_limit', error: '已达工具轮次上限（1/1）' }),
    onContinue: () => {},
    onInterject: () => {},
  });

  assert.equal(count(html, 'data-work-continue='), 1, '恰好一个「继续交代」');
  assert.equal(count(html, 'data-work-interject='), 0, '不留一个既按不动的「插话」');
  assert.match(textOf(html), /继续交代/, '文案来自 CONTINUE_LABELS');
  // 既有断言（`test/web-render-workcard.test.ts`）钉着「继续」单独成词：动词与后缀是两个文本节点。
  assert.match(html, />继续</);

  const detail = await renderDetail({ task: boardTask({ failureReason: 'turn_limit' }) });
  assert.equal(count(detail, 'data-work-gesture="continue"'), 1);
  assert.match(textOf(detail), /继续交代/);
  assert.match(textOf(detail), /只有轮次上限停住的任务能接着跑/, 'caveat 与判定同源（continueCaveat）');
});

test('failed + provider_error 两个都不显示（D190：这个组合点下去后端必拒）', async () => {
  const quota = '模型服务出错：ZCode: [1308][已达到 5 小时的使用上限]';
  const html = await renderCard({
    task: boardTask({ failureReason: 'provider_error', error: quota }),
    onContinue: () => {},
    onInterject: () => {},
  });

  assert.equal(count(html, 'data-work-interject='), 0);
  assert.equal(count(html, 'data-work-continue='), 0);
  const visible = textOf(html);
  assert.equal(visible.includes('插话'), false, '插话也不给（后端 messageTask 对终态只放行 turn_limit）');
  assert.equal(visible.includes('继续交代'), false);
  assert.match(visible, /已达到 5 小时的使用上限/, '失败原因仍然看得见（D146 那一行没被本单改掉）');

  const detail = await renderDetail({ task: boardTask({ failureReason: 'provider_error', error: quota }) });
  assert.equal(count(detail, 'data-work-gesture="'), 0, '详情里也没有手势按钮');
  assert.equal(count(detail, 'data-work-interject-input='), 0);
  assert.equal(count(detail, 'data-work-gesture-none='), 1, '详情如实说没有可做的动作，不摆一个灰按钮');
  assert.match(textOf(detail), /已达到 5 小时的使用上限/);
});

test('适配器只做过滤，不另判状态：running / turn_limit / provider_error 与 continueAffordance 同答案', () => {
  const cases: Array<[string, any]> = [
    ['运行中', boardTask({ status: 'running' })],
    ['撞轮次上限', boardTask({ failureReason: 'turn_limit' })],
    ['供应商报错', boardTask({ failureReason: 'provider_error' })],
    ['已完成', boardTask({ status: 'completed' })],
  ];
  for (const [label, task] of cases) {
    const card = workCard({ status: task.status });
    assert.deepEqual(
      workAffordance(card, task),
      continueAffordance(task),
      `${label}：卡片与纯函数必须同一个答案（不许在这里长出第二套判定）`,
    );
  }
  // 目标不存在时不给按钮：分身卡 / 状态未知 / 插话却没有工单会话。
  assert.equal(workAffordance(workCard({ direction: 'subagent' }), boardTask({ failureReason: 'turn_limit' })), null);
  assert.equal(workAffordance(workCard({ status: undefined }), boardTask({ status: 'running' })), null);
  assert.equal(
    workAffordance(workCard({ status: 'running' }), boardTask({ status: 'running', taskConversationId: undefined })),
    null,
    '插话没有工单会话可寻址：不给一个会把话递进 DM 的按钮',
  );
});


// ─────────────────────────────────── 4. 点一次 = 一次请求

test('点一次只打一次请求：continue 走 /api/tasks/:id/continue，插话走 /api/bots/:botId/messages', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ url: String(input), method: String(init?.method ?? 'GET'), body: init?.body });
    return json({ ok: true, message: '已接着跑' });
  }) as unknown as typeof fetch;

  try {
    const capped = boardTask({ failureReason: 'turn_limit' });
    const continued = await runWorkGesture({ affordance: continueAffordance(capped), taskId: 't1' });
    assert.equal(continued.ok, true);
    assert.equal(calls.length, 1, '一次点击 = 一次请求');
    assert.equal(calls[0].url, '/api/tasks/t1/continue', '路由由 continue.ts 拼，组件里没有字面量');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body, undefined, '这条路由不收 body');

    calls.length = 0;
    const running = boardTask({ status: 'running' });
    const interject = continueAffordance(running);
    assert.equal(interject.action, 'interject');
    const sent = await runWorkGesture({ affordance: interject, taskId: 't1', text: '  顺带把图表补上  ' });
    assert.equal(sent.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/bots/bot-b/messages', '插话打在执行方那一侧');
    assert.deepEqual(JSON.parse(String(calls[0].body)), {
      mode: 'steer',
      threadId: 'conv-work',
      text: '顺带把图表补上',
    });

    // 连点：闸挡住第二次，仍然只有一次请求（真正的幂等在后端那条 UPDATE）。
    calls.length = 0;
    const gate = createWorkGestureGate();
    const results = await Promise.all([
      runWorkGesture({ affordance: interject, taskId: 't1', text: '快一点', gate }),
      runWorkGesture({ affordance: interject, taskId: 't1', text: '快一点', gate }),
    ]);
    assert.equal(calls.length, 1, '同一下点两次只发一次');
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.some((result) => result.skipped), true);

    // 空输入不发请求：那是本地校验，不是一次「打空了」的调用。
    calls.length = 0;
    const blank = await runWorkGesture({ affordance: interject, taskId: 't1', text: '   ' });
    assert.equal(blank.ok, false);
    assert.equal(blank.sent, false);
    assert.equal(calls.length, 0);
    assert.match(String(blank.message), /先说一句/);
  } finally {
    globalThis.fetch = original;
  }
});

// ─────────────────────────────────── 5. 失败 → 错误行，不是空 catch

test('失败响应 → 服务端原话带回来，卡上出现错误行（不是空 catch）', async () => {
  const original = globalThis.fetch;
  const serverSays = '任务 #t1 不是轮次上限停住的，不能这样继续。';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: serverSays }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

  try {
    const task = boardTask({ failureReason: 'turn_limit' });
    const failed = await runWorkGesture({ affordance: continueAffordance(task), taskId: 't1' });

    assert.equal(failed.ok, false, '这次点击没成功');
    assert.equal(failed.sent, true, '请求真的发出去了（不是被本地拦下）');
    assert.match(String(failed.message), /不是轮次上限停住的/, '服务端原话，不是「HTTP 400」');

    // 卡片把这句话画成一行错误：这一行由调用方（`ChatMessageList`）从结果里喂回来。
    const html = await renderCard({ task, onContinue: () => {}, continueError: failed.message });
    assert.equal(count(html, 'role="alert"'), 1, '一行错误');
    assert.match(textOf(html), /不是轮次上限停住的/);

    // 没有错误时不留空壳（否则「错误行」就成了常驻噪音）。
    const clean = await renderCard({ task, onContinue: () => {} });
    assert.equal(count(clean, 'role="alert"'), 0);

    // 网络层直接抛（fetch reject）也不能变成「静默成功」。
    globalThis.fetch = (async () => {
      throw new Error('fetch failed: ECONNREFUSED 127.0.0.1:3210');
    }) as unknown as typeof fetch;
    const offline = await runWorkGesture({ affordance: continueAffordance(task), taskId: 't1' });
    assert.equal(offline.ok, false);
    assert.match(String(offline.message), /ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
});

// ─────────────────────────────────── 铁律守卫（源码级）

test('铁律：卡片与详情里没有第二套判定，也没有路由字符串', () => {
  for (const file of ['features/board/WorkCard', 'features/board/WorkCardDetail']) {
    const source = readWebSource(file);
    assert.equal(source.includes("'/api/"), false, `${file} 里不许出现路由字符串（只许用 affordance.path）`);
    assert.equal(source.includes('"/api/'), false, `${file} 里不许出现路由字符串`);
    assert.equal(source.includes('turn_limit'), false, `${file} 里不许自己判轮次上限（那是 continue.ts / D190）`);
  }
  // 路由字符串的唯一来源仍然只有 continue.ts（api.ts 只是复用它的那两个函数）。
  const continueSource = readWebSource('lib/continue');
  assert.match(continueSource, /\/api\/tasks\/\$\{/);
  assert.match(continueSource, /\/api\/bots\/\$\{/);
});

// ─────────────────────────────────── 接线：卡片标题进详情（懒加载）

test('接线：卡片标题是进详情的入口，详情点开之前不进 DOM', async () => {
  const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
  const html = await renderUi(
    h(ChatEntryRow, {
      entry: {
        id: 'e1',
        conversationId: 'conv-1',
        kind: 'app.task-card',
        role: 'task-card',
        taskId: 't1',
        title: '写周报',
        text: '写周报',
        ts: T0,
        seq: 1,
      },
      rowKey: 'e1',
      workCard: workCard({ status: 'running' }),
      task: boardTask({ status: 'running' }),
      activeBot: BOT,
      allBots: [BOT, PEER],
      onSelectBot: () => {},
      onToggleReport: () => {},
      onToggleWorkCard: () => {},
      onContinueWork: () => {},
      onAnswerDecision: () => {},
    }),
  );

  assert.equal(count(html, 'data-work-card='), 1, '行里画的是工作卡');
  assert.equal(count(html, 'data-work-open='), 1, '标题是一个能进详情的按钮（行把 `onOpenCard` 接上了）');
  assert.equal(count(html, 'data-work-interject='), 1, '运行中的卡给「插话」');
  assert.equal(count(html, 'data-work-detail='), 0, '详情是懒加载的，点开之前不进 DOM');
});
