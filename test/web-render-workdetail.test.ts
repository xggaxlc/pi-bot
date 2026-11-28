/**
 * R-06（07-web W-i 第二段）：卡片入口与两态文案 —— **只消费 `continueAffordance()`**。
 *
 * 五条判据（工单 §4）：
 *   1. 运行中的卡不显示「插话」也不显示「继续交代 / 重试」；
 *   2. `failed + turn_limit` 显示「继续交代」（文案来自 `CONTINUE_LABELS`）；
 *   3. `failed + provider_error` **只**显示「重试」（D263：同一路由、不同文案；插话与「继续交代」都不出现）；
 *   4. 点一次只打一次请求（stub `fetch` 计数），`continue` 与 `retry` 走同一条 `POST /api/tasks/:id/continue`、无 body；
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

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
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

/** 只数关键节点，不比对整棵树（class 名一改就全红的断言只会被删掉）。 */
const count = (html: string, pattern: string): number => (html.match(new RegExp(pattern, 'g')) ?? []).length;
/** 可见文字：去掉标签再断言，否则「继续」+`<span>`「交代」这种分词永远匹配不上。 */
const textOf = (html: string): string => html.replace(/<[^>]*>/g, '');

// ─────────────────────────────────── 1. 运行中不画插话按钮（点标题直接进执行详情）

test('运行中的卡不显示「插话」与「继续交代」', async () => {
  const html = await renderCard({
    card: workCard({ status: 'running', latest: '正在写第 2 节' }),
    task: boardTask({ status: 'running' }),
    onContinue: () => {},
  });

  assert.equal(count(html, 'data-work-interject='), 0, '工作卡不再保留「插话」按钮');
  assert.equal(textOf(html).includes('插话'), false);
  assert.equal(count(html, 'data-work-continue='), 0, '运行中不给「继续交代」');
  assert.equal(textOf(html).includes('继续交代'), false);
});

// ─────────────────────────────── 2 / 3. D190 的两态：只有 turn_limit 给「继续交代」

test('failed + turn_limit 的卡显示「继续交代」，同一行不出现第二个入口', async () => {
  const html = await renderCard({
    task: boardTask({ failureReason: 'turn_limit', error: '已达工具轮次上限（1/1）' }),
    onContinue: () => {},
  });

  assert.equal(count(html, 'data-work-continue='), 1, '恰好一个「继续交代」');
  assert.equal(count(html, 'data-work-interject='), 0);
  assert.match(textOf(html), /继续交代/, '文案来自 CONTINUE_LABELS');
  // 既有断言（`test/web-render-workcard.test.ts`）钉着「继续」单独成词：动词与后缀是两个文本节点。
  assert.match(html, />继续</);
});

test('failed + provider_error 只显示「重试」，不显示「插话」/「继续交代」，供应商原文仍可见（D263）', async () => {
  const quota = '模型服务出错：ZCode: [1308][已达到 5 小时的使用上限]';
  const html = await renderCard({
    task: boardTask({ failureReason: 'provider_error', error: quota }),
    onContinue: () => {},
  });

  assert.equal(count(html, 'data-work-interject='), 0, '插话不给（后端 messageTask 对终态只放行 turn_limit）');
  assert.equal(count(html, 'data-work-continue='), 1, '恰好一个「重试」');
  assert.equal(html.includes('data-work-retry'), false, '一个组件一条路由：不为 retry 新增属性');

  const visible = textOf(html);
  assert.match(visible, /重试/, '文案是「重试」');
  assert.equal(visible.includes('插话'), false);
  assert.equal(visible.includes('继续交代'), false, '「继续交代」是 turn_limit 的文案');
  assert.match(visible, /已达到 5 小时的使用上限/, '失败原因仍然看得见（D146 那一行没被本单改掉）');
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

// ────────────────────────── 4b. provider_error 的「重试」点击链（D263 / UI 验收的交互证据）

/**
 * 「重试」不是另一条链路：同一个 `runWorkGesture` → `continueTask` → `POST /api/tasks/:id/continue`，无 body。
 * 这里用 stub `fetch` 真跑一遍（不是只看 SSR 字符串），并验失败时卡上真的多一行 `role="alert"`。
 */
test('provider_error 的重试点击链：1 次 POST /api/tasks/t1/continue、无 body；400 时卡上一行新文案', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ url: String(input), method: String(init?.method ?? 'GET'), body: init?.body });
    return json({ ok: true, round: 1, message: '任务 #t1 重试中（第 1 轮）：从原任务会话接着跑，不是重派。' });
  }) as unknown as typeof fetch;

  try {
    const retry = boardTask({ failureReason: 'provider_error', error: '模型服务出错：quota' });
    const affordance = continueAffordance(retry);
    assert.equal(affordance.action, 'retry');
    assert.equal(affordance.label, '重试');

    const result = await runWorkGesture({ affordance, taskId: 't1' });
    assert.equal(result.ok, true);
    assert.equal(result.round, 1, '重试的第 1 轮（与 turn_limit 同一套账本）');
    assert.equal(calls.length, 1, '一次点击 = 一次请求');
    assert.equal(calls[0].url, '/api/tasks/t1/continue', '与「继续交代」同一条路由，没有 /retry');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body, undefined, '这条路由不收 body（也不带 { retry: true }）');

    // 重入闸对 retry 同样生效：同一下点两次只发一次（真正的幂等仍在后端那条 UPDATE）。
    calls.length = 0;
    const gate = createWorkGestureGate();
    const twice = await Promise.all([
      runWorkGesture({ affordance, taskId: 't1', gate }),
      runWorkGesture({ affordance, taskId: 't1', gate }),
    ]);
    assert.equal(calls.length, 1, '同一下点两次只发一次');
    assert.equal(twice.filter((item) => item.ok).length, 1);
    assert.equal(twice.some((item) => item.skipped), true);

    // 按钮本身：一个 `data-work-continue`、没有新属性、重试时是一行 `role="alert"` 的条件宿主。
    const html = await renderCard({ task: retry, onContinue: () => {} });
    assert.equal(count(html, 'data-work-continue='), 1);
    assert.equal(html.includes('data-work-retry'), false, '一个组件一条路由，不新增属性');
    assert.match(textOf(html), /重试/);

    // ---- 失败路径：后端拒绝（已完成的、未知原因的等）→ 卡上原话，不是空 catch。
    const refusal = '任务 #t1 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。';
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: refusal }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
    const refused = await runWorkGesture({ affordance, taskId: 't1' });
    assert.equal(refused.ok, false);
    assert.equal(refused.sent, true, '请求真的发出去了');
    assert.equal(refused.message, refusal, '服务端原话，不是「HTTP 400」');

    const failedHtml = await renderCard({ task: retry, onContinue: () => {}, continueError: refused.message });
    assert.equal(count(failedHtml, 'role="alert"'), 1, '恰好一行错误');
    assert.match(textOf(failedHtml), /不是可继续的失败（只有轮次上限和供应商报错可以接着跑）/);

    // 没错误时不留空壳（错误行不是常驻噪音）。
    const clean = await renderCard({ task: retry, onContinue: () => {} });
    assert.equal(count(clean, 'role="alert"'), 0);
  } finally {
    globalThis.fetch = original;
  }
});

// ─────────────────────────────────── 5. 失败 → 错误行，不是空 catch

test('失败响应 → 服务端原话带回来，卡上出现错误行（不是空 catch）', async () => {
  const original = globalThis.fetch;
  const serverSays = '任务 #t1 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。';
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
    assert.match(String(failed.message), /不是可继续的失败/, '服务端原话，不是「HTTP 400」');

    // 卡片把这句话画成一行错误：这一行由调用方（`ChatMessageList`）从结果里喂回来。
    const html = await renderCard({ task, onContinue: () => {}, continueError: failed.message });
    assert.equal(count(html, 'role="alert"'), 1, '一行错误');
    assert.match(textOf(html), /不是可继续的失败/);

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

test('铁律：卡片里没有第二套判定，也没有路由字符串', () => {
  const source = readWebSource('features/board/WorkCard');
  assert.equal(source.includes("'/api/"), false, 'features/board/WorkCard 里不许出现路由字符串（只许用 affordance.path）');
  assert.equal(source.includes('"/api/'), false, 'features/board/WorkCard 里不许出现路由字符串');
  assert.equal(source.includes('turn_limit'), false, 'features/board/WorkCard 里不许自己判轮次上限（那是 continue.ts / D190）');
  // 路由字符串的唯一来源仍然只有 continue.ts（api.ts 只是复用它的那两个函数）。
  const continueSource = readWebSource('lib/continue');
  assert.match(continueSource, /\/api\/tasks\/\$\{/);
  assert.match(continueSource, /\/api\/bots\/\$\{/);
});

// ─────────────────────────────────── 接线：卡片标题直接进执行详情

test('接线：卡片标题是进执行详情的入口，点开前不挂旧 WorkCardDetail', async () => {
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
  assert.equal(count(html, 'data-work-open='), 1, '标题直接进详情（行把 `onOpenCard` 接到 `openWorkDetail`）');
  assert.equal(count(html, 'data-work-interject='), 0, '工作卡不绘制「插话」按钮');
  assert.equal(count(html, 'data-work-detail='), 0);

  // 点击标题应触发 onSelectTask（直接进 BotHandoffDialog），而不是本地再打开旧详情弹窗。
  let openedTask: any = null;
  const { WorkCardRow } = await importWeb<{ WorkCardRow: any }>('features/chat/entry/WorkCardRow');
  const rowEl = WorkCardRow({
    workCard: workCard({ status: 'running' }),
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
    task: boardTask({ status: 'running' }),
    activeBot: BOT,
    allBots: [BOT, PEER],
    showThinking: false,
    showTools: false,
    expanded: false,
    continuePending: false,
    stopPending: false,
    onSelectBot: () => {},
    onSelectTask: (t: any) => {
      openedTask = t;
    },
    onToggleWorkCard: () => {},
    onContinueWork: () => {},
    onAnswerDecision: () => {},
  });
  rowEl.props.onOpenCard();
  assert.equal(openedTask?.id, 't1', '点卡片标题直接打开执行详情（与打开详情同路径）');
});
