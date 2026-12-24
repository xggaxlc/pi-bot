/**
 * 一项工作一张卡（W-h0，07-web §3 Phase 0 / §3.0 第 2 条）—— 渲染断言。
 *
 * 基座是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`，不跑 effect、不处理点击）。
 * 所以「展开态」靠**受控 prop**：`WorkCard` 的 `expanded` 由调用方给，测试直接断言两种形态，
 * 不需要点按钮（这也是 PM 倾向的方案，见工单第 3 条）。
 *
 * 覆盖工单验收 a–e：
 *   a. 同一 `taskId` 的派单卡 + task-card + 回执 + 进展 → 恰好 1 张卡；
 *   b. 状态随最新事件变化（只有派发 → 进行中；再给回执 → 已完成）；
 *   c. 分身（`sa` 开头 id）同样聚合；
 *   d. 没有 `taskId` 的老数据仍走旧渲染器（C7-14 回归）；
 *   e. `app.note` 的新边界：带 `taskId` 的进卡片（展开后正文可见），不带 `taskId` 的保持旧横幅。
 *
 * 断言分两层：关键文本 + 关键节点计数（`data-work-card` / `data-work-stage`），**不比对整棵 HTML 树**。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => any;
}>('lib/workCard');

const BOT = { id: 'bot-a', name: '豆见' };
const PEER = { id: 'bot-b', name: 'AI对话采集' };

const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: String(seq),
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0 + seq * 1000,
    seq,
    ...over,
  };
};

const list = (entries: any[], extra: Record<string, unknown> = {}): any =>
  h(ChatMessageList, {
    entries,
    activeBot: BOT,
    allBots: [BOT, PEER],
    tasks: [],
    liveState: null,
    showTools: false,
    onSelectBot: () => {},
    ...extra,
  });

/** 只数「卡」这个关键节点，不数整棵树（class 名一改就全红的断言只会被删掉）。 */
const countCards = (html: string): number => (html.match(/data-work-card=/g) ?? []).length;
const countStages = (html: string): number => (html.match(/data-work-stage=/g) ?? []).length;

/** 派单工具结果（`assign_task`），视图模型带 `taskId` / `to` / `title` / `isDispatch`。 */
const dispatchTool = (taskId = 't1') =>
  entry({
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'assign_task',
    isDispatch: true,
    taskId,
    to: PEER.id,
    title: '写周报',
    text: `任务 #${taskId} 已派给 AI对话采集（「写周报」）。`,
    failed: false,
  });

/** 派活方 DM 上的派发卡（`app.task-card` outbound）。 */
const outboundCard = (status = 'running', taskId = 't1') =>
  entry({
    kind: 'app.task-card',
    role: 'task-card',
    taskId,
    title: '写周报',
    text: '写周报',
    status,
    cardDirection: 'outbound',
    from: BOT.id,
    to: PEER.id,
  });

/** 执行方的交付回执（`app.bot-message` reply）：正文就是原来那个「报告块」。 */
const reply = (taskId = 't1', roundStatus?: string) =>
  entry({
    kind: 'app.bot-message',
    role: 'bot-message',
    taskId,
    direction: 'reply',
    from: PEER.id,
    to: BOT.id,
    roundStatus,
    text: `[任务 #${taskId} 完成] 写周报\n\n三行结论：A / B / C`,
  });

/** `report_to_user` 写进工单会话的进展（带 `taskId`，会被折进卡片）。 */
const progress = (taskId = 't1') =>
  entry({ kind: 'app.note', role: 'note', taskId, text: '进展：已完成 3/5' });

// ─────────────────────────────────────── a. 一项工作 = 一张卡

test('同一 taskId 的派单卡 + task-card + 回执 + 进展 → 时间线只有 1 张卡', async () => {
  const html = await renderUi(list([dispatchTool(), outboundCard('running'), reply(), progress()]));

  assert.equal(countCards(html), 1, '四项工作事件只画一张卡');
  assert.match(html, /写周报/, '标题来自结构化字段 entry.title');
  assert.match(html, /交给/, '派给别的 Bot');
  assert.match(html, /AI对话采集/, '对方 Bot 名从 entry.to 解析');
  assert.match(html, /已完成/, '状态取最新一条（回执 = 已完成）');
  assert.match(html, /进展：已完成 3\/5/, '折叠态的「最新」显示最后一条进展');

  // 旧的几种行都不再单独出现：派单横幅、回执行、`#任务号`（用户视图不显示内部 id）。
  assert.equal(html.includes('已发消息给'), false, '派单横幅被卡片取代');
  assert.equal(html.includes('收到来自'), false, 'bot-message 回执行被卡片取代');
  assert.equal(html.includes('#t1'), false, '用户视图不显示任务号（开发者视图才显示）');
  assert.equal(countStages(html), 0, '折叠态不渲染阶段列表');
});

test('不同 taskId 是两张卡，不会被合并', async () => {
  const html = await renderUi(list([dispatchTool('t1'), dispatchTool('t2')]));
  assert.equal(countCards(html), 2);
});

// ─────────────────────────────────────── b. 状态随最新事件变化

test('状态随最新事件变化：只派发 → 进行中；再给回执 → 已完成', async () => {
  const dispatched = await renderUi(list([dispatchTool(), outboundCard('running')]));
  assert.match(dispatched, /进行中/);
  assert.equal(dispatched.includes('已完成'), false);

  const delivered = await renderUi(list([dispatchTool(), outboundCard('running'), reply()]));
  assert.match(delivered, /已完成/, '回执回来了');
  assert.equal(delivered.includes('进行中'), false, '旧状态不再显示');
});

test('看板行（SSE 实时刷新）优先于 entry 里的历史状态', () => {
  const entries = [dispatchTool(), outboundCard('running'), reply()];
  const withoutRow = buildWorkCardLayout(entries);
  assert.equal(withoutRow.cards[0].status, 'completed', '没有行时按最新事件');

  const withRow = buildWorkCardLayout(entries, [
    { id: 't1', title: '写周报', status: 'failed', fromBotId: BOT.id, toBotId: PEER.id, error: '跑挂了' },
  ]);
  assert.equal(withRow.cards[0].status, 'failed', '有看板行时以它为准');
  assert.equal(withRow.cards[0].title, '写周报');
});

// D187：生产现场——工单 `tmwd1glk7xfn` 跑了 55 分钟，卡片徽标一直「排队中」。
// 两件事同时成立：① 派发那一刻写进卡里的 `status` 是 `queued`，之后再没人改它；② 客户端手里那行看板是旧的
// （`queued→running` 当时不推 SSE）。下面两条各钉一半：有条目就得显示「进行中」，缺行时也不能拿快照冒充现状。
test('D187 真库形状：看板行已是 running + 执行会话有 entries → 徽标不是「排队中」', async () => {
  const entries = [dispatchTool(), outboundCard('queued'), progress()];
  const row = {
    id: 't1',
    title: '写周报',
    status: 'running',
    progress: '已派发，正在开任务会话',
    fromBotId: BOT.id,
    toBotId: PEER.id,
    updatedAt: T0,
  };

  assert.equal(buildWorkCardLayout(entries, [row]).cards[0].status, 'running', '有行以行为准');

  const html = await renderUi(list(entries, { tasks: [row] }));
  assert.equal(html.includes('排队中'), false, '行在跑就不许出现「排队中」');
  assert.match(html, /进行中/);
});

test('D187 行还没拉到时也不拿快照说「排队中」：派单已落地就以时间线判', async () => {
  const entries = [dispatchTool(), outboundCard('queued')];
  assert.equal(buildWorkCardLayout(entries).cards[0].status, 'running', '卡里那句 queued 只是写卡那一刻的快照');

  const html = await renderUi(list(entries));
  assert.equal(html.includes('排队中'), false);
  assert.match(html, /进行中/);
});

test('回执里的 roundStatus 决定成败：unanswered → 没完成，cancelled → 已停止', async () => {
  const failed = await renderUi(list([dispatchTool(), reply('t1', 'unanswered')]));
  assert.match(failed, /没完成/);
  const cancelled = await renderUi(list([dispatchTool(), reply('t1', 'cancelled')]));
  assert.match(cancelled, /已停止/);
});

// ─────────────────────────────────────── c. 分身（sa 开头）同样聚合

test('分身（sa 开头的 id）：结果通知 + 进展 → 一张卡，显示为「后台处理」', async () => {
  const html = await renderUi(
    list([
      entry({
        kind: 'app.bot-message',
        role: 'bot-message',
        taskId: 'sa-1',
        notice: 'subagent-done',
        direction: 'reply',
        roundStatus: 'done',
        from: BOT.id,
        to: BOT.id,
        text: '[分身 #sa-1 完成] 改评审意见\n\n两处都改完了。',
      }),
      entry({ kind: 'app.note', role: 'note', taskId: 'sa-1', text: '进展：读完 12 条评论' }),
    ]),
  );

  assert.equal(countCards(html), 1);
  assert.match(html, /后台处理/, '自己的后台任务不说「交给/来自」');
  assert.match(html, /改评审意见/, '标题取自结果通知的表头（分身没有 title 字段）');
  assert.match(html, /已完成/);
  assert.equal(html.includes('分身完成'), false, '旧的分身回执行被卡片取代');
});

// ─────────────────────────────────────── d. 老数据（没有 taskId）仍走旧渲染器

test('没有 taskId 的老数据不被聚合，仍按旧方式渲染（C7-14）', async () => {
  const entries = [
    entry({
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'assign_task',
      isDispatch: true,
      to: PEER.id,
      text: '[任务 #t9 已派给 AI对话采集] 干活',
      failed: false,
    }),
    entry({ kind: 'app.chat', role: 'user', text: '[任务 #t9] 老报告\n正文第一段' }),
    entry({ kind: 'app.note', role: 'note', text: '老的系统通知正文' }),
  ];
  const tasks = [{ id: 't9', title: '老报告', status: 'completed', fromBotId: BOT.id, toBotId: PEER.id }];
  const html = await renderUi(list(entries, { tasks }));

  assert.equal(countCards(html), 0, '老数据不聚合');
  assert.equal(html.includes('已发消息给'), false, '历史派单不再画匿名协作横幅');
  assert.equal(html.includes('协作任务'), false);
  assert.match(html, /\[任务 #t9\] 老报告/, '报告块标题还在');
  assert.equal(html.includes('正文第一段'), false, '报告块仍默认折叠（点开才渲染）');
  assert.match(html, /老的系统通知正文/, '没有 taskId 的 app.note 作为系统便签显示正文');

  const developer = await renderUi(list(entries, { tasks, showTools: true }));
  assert.match(developer, /派发任务/, '开发者视图仍把历史派单当普通工具记录展示');
  assert.equal(developer.includes('已发消息给'), false);
});

test('用户自己说的话不会被卡片吞掉（`message_task` 的追加要求也带 taskId）', async () => {
  const request = entry({
    kind: 'app.bot-message',
    role: 'bot-message',
    taskId: 't1',
    direction: 'request',
    // 真派单：服务端在 `data.taskId` 上标的 `handoff`（D189 之后普通 `send_message` 没有这个标）。
    handoff: true,
    from: BOT.id,
    to: PEER.id,
    text: '把周报写了',
  });
  const plain = entry({ kind: 'app.chat', role: 'user', taskId: 't1', text: '还要加上图表' });
  const html = await renderUi(list([request, plain]));
  assert.equal(countCards(html), 1, '派单进卡片');
  assert.match(html, /还要加上图表/, '用户消息仍然是一条气泡');

  // `message_task` 的追加要求：正文以 `[任务 #…` 开头 + 带 taskId。旧渲染器会把它当「报告块」折叠
  // （那个前缀判断由 W-w 换成结构化字段），这里只钉住**工作卡不许吞它**。
  const steer = entry({ kind: 'app.chat', role: 'user', taskId: 't1', text: '[任务 #t1 追加要求]：\n\n还要加上图表' });
  const withSteer = await renderUi(list([request, steer]));
  assert.equal(countCards(withSteer), 1);
  assert.match(withSteer, /追加要求/, '这句话不能消失');
});

// ─────────────────────────────────────── e. app.note 的新边界 + 展开态（受控 prop）

test('带 taskId 的 app.note 折进卡片：折叠态显示摘要，展开态渲染正文（受控 expanded）', async () => {
  // 正文比摘要长（摘要截到 160 字），所以「END-MARKER 出现」= 真的渲染了正文，不是摘要。
  const long = `进展：${'甲'.repeat(200)}END-MARKER`;
  const entries = [dispatchTool(), entry({ kind: 'app.note', role: 'note', taskId: 't1', text: long })];

  const collapsed = await renderUi(list(entries));
  assert.equal(countCards(collapsed), 1);
  assert.equal(collapsed.includes('END-MARKER'), false, '折叠态只到摘要');
  assert.equal(countStages(collapsed), 0);

  const card = buildWorkCardLayout(entries).cards[0];
  const expanded = await renderUi(h(WorkCard, { card, expanded: true, peerBot: PEER, allBots: [BOT, PEER] }));
  assert.equal(countStages(expanded), 2, '两条 entry = 两个阶段');
  assert.match(expanded, /已派出/, '阶段名说人话');
  assert.match(expanded, /进展/, '进展阶段');
  assert.match(expanded, /END-MARKER/, '展开后正文可见');
});

test('不带 taskId 的 app.note 只渲染为系统便签，不建卡也不出「协作任务」横幅', async () => {
  const html = await renderUi(list([entry({ kind: 'app.note', role: 'note', text: '进度：已完成 3/5' })]));
  assert.equal(countCards(html), 0);
  assert.equal(html.includes('协作任务'), false, '不显示伪装的「协作任务」横幅');
  assert.equal(html.includes('<button'), false, '不渲染可点击按钮');
  assert.match(html, /进度：已完成 3\/5/, '便签正文可见');
});

test('孤立的 app.note（没有对应的卡）不建卡，也不出「协作任务」横幅 —— 防止运行时任务 id 造出空卡', async () => {
  // DM 里跑一轮会留下 `byTaskId = 运行时任务 id`（形如 `37`）的 entry；如果 `app.note` 能自己建卡，
  // 一条孤立的系统通知就会凭空变成一张「未命名任务」的空卡。
  const html = await renderUi(list([entry({ kind: 'app.note', role: 'note', taskId: '37', text: '进度：已完成 3/5' })]));
  assert.equal(countCards(html), 0);
  assert.equal(html.includes('协作任务'), false, '不退回「协作任务」空横幅');
  assert.equal(html.includes('<button'), false, '不渲染可点击按钮');
  assert.match(html, /进度：已完成 3\/5/);
});

test('开发者视图才显示任务号（07-web §5：用户视图不出现内部 id）', async () => {
  const entries = [dispatchTool(), reply()];
  const userView = await renderUi(list(entries));
  assert.equal(userView.includes('#t1'), false);

  const devView = await renderUi(list(entries, { showTools: true }));
  assert.match(devView, /#t1/);
});

// ─────────────────────────────── f. 「继续」只认 failure_reason（D146）

/** 看板行：只要卡片状态与原因列，其余字段给足 `BoardTask` 形状即可。 */
const boardTask = (over: Record<string, unknown> = {}): any => ({
  id: 't1',
  title: '写周报',
  spec: '',
  priority: 'normal',
  status: 'failed',
  fromBotId: BOT.id,
  fromConversationId: 'conv-1',
  toBotId: PEER.id,
  conversationId: null,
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
  ...over,
});

const renderCard = (props: Record<string, unknown>): Promise<string> =>
  renderUi(h(WorkCard, { card: workCard(), peerBot: PEER, allBots: [BOT, PEER], ...props }));

test('撞轮次上限的失败卡在折叠态给出「继续」，就在「打开详情」旁边', async () => {
  const html = await renderCard({ task: boardTask({ failureReason: 'turn_limit' }), onContinue: () => {} });
  assert.equal((html.match(/data-work-continue=/g) ?? []).length, 1, '恰好一个「继续」');
  assert.match(html, />继续</);
  assert.match(html, /打开详情/, '和「打开详情」在同一行');
  // D263：D140 不做的是**自动**重试；用户点的「重试」是 provider_error 的文案，turn_limit 这张卡不许出现。
  assert.equal(html.includes('重试'), false, 'turn_limit 的卡上只有「继续」，没有「重试」');
});

test('其它终态/进行中/分身卡/可续跑集合外都不渲染按钮', async () => {
  // 前四条带 `onContinue`：要证明拦下它们的是**状态 + 原因**这个判据，不是「调用方忘了给回调」。
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['普通失败（空串）', { task: boardTask({ failureReason: '' }), onContinue: () => {} }, {}],
    ['旧行（没有这一列）', { task: boardTask({ failureReason: undefined }), onContinue: () => {} }, {}],
    ['unknown', { task: boardTask({ failureReason: 'unknown' }), onContinue: () => {} }, {}],
    ['超时', { task: boardTask({ status: 'timeout', error: '任务执行超时' }), onContinue: () => {} }, { status: 'timeout' }],
    ['已完成', { task: boardTask({ status: 'completed' }) }, { status: 'completed' }],
    ['已取消', { task: boardTask({ status: 'cancelled' }) }, { status: 'cancelled' }],
    ['进行中 + turn_limit', { task: boardTask({ status: 'running', failureReason: 'turn_limit' }) }, { status: 'running' }],
    // D263：状态优先于原因——running 的 provider_error 行也不能给「重试」（那会在同一行上又插话又重试）。
    [
      '进行中 + provider_error',
      { task: boardTask({ status: 'running', failureReason: 'provider_error' }) },
      { status: 'running' },
    ],
    ['分身卡', { task: boardTask({ failureReason: 'turn_limit' }), card: workCard({ direction: 'subagent' }) }, {}],
    ['没有回调 + turn_limit', { task: boardTask({ failureReason: 'turn_limit' }), onContinue: undefined }, {}],
    // 设了回调也没有：起点是自己的判断（状态 + 原因），不是「调用方给了个函数就画个按钮」。
    ['没有回调 + provider_error', { task: boardTask({ failureReason: 'provider_error' }), onContinue: undefined }, {}],
  ];
  for (const [label, props] of cases) {
    const html = await renderCard(props);
    assert.equal((html.match(/data-work-continue=/g) ?? []).length, 0, `${label} 不该有按钮`);
  }
});

test('请求在飞时按钮显示「继续中…」/「重试中…」，失败原因显示在卡上', async () => {
  const pending = await renderCard({
    task: boardTask({ failureReason: 'turn_limit' }),
    onContinue: () => {},
    continuePending: true,
  });
  assert.match(pending, /继续中…/);
  assert.match(pending, /disabled/);

  // provider_error 的 pending 文案不同（D263）：用户要看出自己在「重试」，不是在「接着跑」。
  const retryPending = await renderCard({
    task: boardTask({ failureReason: 'provider_error', error: '模型服务出错：quota' }),
    onContinue: () => {},
    continuePending: true,
  });
  assert.match(retryPending, /重试中…/);
  assert.equal(retryPending.includes('继续中…'), false, '两种动作的 pending 不能串');
  assert.match(retryPending, /disabled/);

  const failed = await renderCard({
    task: boardTask({ failureReason: 'turn_limit' }),
    onContinue: () => {},
    continueError: '任务 #t1 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。',
  });
  assert.match(failed, /role="alert"/);
  assert.match(failed, /不是可继续的失败/);
});

test('失败原因写成卡上的文字，不只藏在徽标 tooltip 里（D146 追加：provider_error 原文可见）', async () => {
  const quota = '模型服务出错：ZCode: [1308][已达到 5 小时的使用上限]';
  const provider = await renderCard({
    task: boardTask({ failureReason: 'provider_error', error: quota, progress: '模型服务出错' }),
    card: workCard({ latest: '模型服务出错' }),
    onContinue: () => {},
  });
  assert.equal((provider.match(/data-work-failure=/g) ?? []).length, 1, '一行失败原因');
  assert.match(provider, /已达到 5 小时的使用上限/, '供应商原句在卡上');
  // D263 翻转了这里：provider_error 现在有入口，而且只有一个，文案是「重试」。
  assert.equal((provider.match(/data-work-continue=/g) ?? []).length, 1, 'provider_error 有且只有一个「重试」');
  assert.match(provider, />重试</, '按钮文案是「重试」，不是「继续交代」');
  assert.equal(provider.includes('继续交代'), false);
  // 一个组件、一条路由：不新增 `data-work-retry`。
  assert.equal(provider.includes('data-work-retry'), false, 'retry 复用 data-work-continue，不开第二个属性');

  const capped = await renderCard({
    task: boardTask({ failureReason: 'turn_limit', error: '已达工具轮次上限（1/1）。上下文还在，可以继续，不要重派。' }),
    onContinue: () => {},
  });
  assert.equal((capped.match(/data-work-failure=/g) ?? []).length, 1, 'turn_limit 同样写出来');
  assert.match(capped, /上下文还在，可以继续，不要重派/);

  // 没有名字的失败不重复：卡片上已经有「执行中断或失败」，再贴一行只会更吵。
  const plain = await renderCard({ task: boardTask({ failureReason: '', error: '运行未产出结果' }) });
  assert.equal((plain.match(/data-work-failure=/g) ?? []).length, 0);
});

// ────────────────────── g. D189：普通 send_message 不许变成一张「进行中」的空卡

/**
 * 现场（生产实测）：`send_message` 在自己的 DM 里留了一份只显示的副本，而那次工具调用跑在一个运行时任务里，
 * 于是 entry 拿到了 `byTaskId`（一个不代表任何工作的数字 id）。渲染层把它当工作 id 分组、当派单分类，
 * 再靠兜底状态 `running` + 兜底标题「未命名任务」，用户就看到一张永远「进行中」的卡 —— 而真工单早已 cancelled。
 */
const pausedTaskId = 'tmwab6ulqfyq';
const pauseMessage = (over: Record<string, unknown> = {}) =>
  entry({
    kind: 'app.bot-message',
    role: 'bot-message',
    from: PEER.id,
    to: BOT.id,
    direction: 'request',
    text: `【暂停】批量上传下单表那个任务（#${pausedTaskId}）已被叫停，先别继续推进。`,
    ...over,
  });

const pausedRow = {
  id: pausedTaskId,
  title: '批量上传下单表',
  status: 'cancelled',
  fromBotId: BOT.id,
  toBotId: PEER.id,
};

test('反控：普通 send_message 不建卡 —— 整页没有「未命名任务」也没有「进行中」', async () => {
  // 两种 payload 都要挡住：① 旧服务端把 `byTaskId` 写进了 `taskId`（生产库里那条历史 entry 就长这样）；
  // ② 新服务端：`taskId` 为空、也没有 `handoff`。两种都退回旧的「收到来自 … 的消息」一行。
  for (const legacy of [true, false]) {
    const html = await renderUi(list([pauseMessage(legacy ? { taskId: '37' } : {})], { tasks: [pausedRow] }));
    assert.equal(countCards(html), 0, `普通消息不建卡（legacy=${legacy}）`);
    assert.match(html, /收到来自/, '退回旧的一行消息');
    assert.equal(html.includes('未命名任务'), false, '不许再出现「未命名任务」');
    assert.equal(html.includes('进行中'), false, '不许凭空挂「进行中」');
  }
});

test('反控（卡片形状）：只剩派单、既没有看板行也没有回执 → 卡片不画状态徽标', async () => {
  const html = await renderUi(list([dispatchTool()]));
  assert.equal(countCards(html), 1, '派单工具结果是强信号，卡片还在');
  assert.match(html, /写周报/);
  assert.equal(html.includes('进行中'), false, '派单只说明交出去了，不宣布「进行中」');
  assert.equal(buildWorkCardLayout([dispatchTool()]).cards[0].status, undefined, '状态是 undefined，不是假的 running');
});

test('正控 A：真派单 + 看板行 running → 卡片在、徽标是「进行中」', async () => {
  const tasks = [{ id: 't1', title: '写周报', status: 'running', fromBotId: BOT.id, toBotId: PEER.id }];

  const outbound = await renderUi(list([dispatchTool()], { tasks }));
  assert.equal(countCards(outbound), 1, '派活方那张卡还在');
  assert.match(outbound, /进行中/);

  // 执行方那侧：工单会话里收到的派单（带 `handoff`）同样要能建卡 —— 别把真卡一起干掉。
  const inbound = await renderUi(list([pauseMessage({ taskId: 't1', handoff: true })], { tasks }));
  assert.equal(countCards(inbound), 1, '收到派单 → 一张卡');
  assert.match(inbound, /进行中/);
  assert.match(inbound, /来自/, '方向是「来自」而不是「交给」');
});

test('正控 B：没有看板行，派单工具结果 + 回执 → 卡片在、状态取回执的终态', async () => {
  const html = await renderUi(list([dispatchTool(), reply('t1', 'cancelled')]));
  assert.equal(countCards(html), 1);
  assert.match(html, /已停止/, '终态来自回执的 roundStatus');
  assert.equal(html.includes('进行中'), false);
});

test('历史卡：工作项行早被清理、时间线里只剩回执 → 卡片仍然显示', async () => {
  // D189 的「不许误伤」：判据是有没有活过的痕迹（回执 / task-card 行），不是看板里现在还有没有那一行。
  const html = await renderUi(list([reply()]));
  assert.equal(countCards(html), 1);
  assert.match(html, /写周报/, '标题取自回执的表头');
  assert.match(html, /已完成/);
});

// ───────────────────── h. R-06：卡片上的手势来自 continueAffordance()

/**
 * R-06 把卡上的手势收成**一个入口**：`continueAffordance()` 说什么就画什么。运行中给「插话」，
 * `failed + turn_limit` 给「继续交代」（上面 f 节那三条仍钉着它），其它终态两个都不给。
 * 这里补的是「运行中」与「provider_error」两态 —— 它们是 D190 收窄之后最容易分叉出一套 `status === …` 的地方。
 */
test('运行中的卡不再绘制「插话」按钮，provider_error 给「重试」而不是「继续交代」（D263）', async () => {
  const running = await renderCard({
    task: boardTask({ status: 'running', failureReason: '', taskConversationId: 'conv-work' }),
    card: workCard({ status: 'running', latest: '正在写第 2 节' }),
    onContinue: () => {},
  });
  assert.equal((running.match(/data-work-interject=/g) ?? []).length, 0, '工作卡删除了插话按钮');
  assert.equal(running.includes('>插话<'), false);
  assert.equal((running.match(/data-work-continue=/g) ?? []).length, 0, '运行中不给「继续交代」');

  const provider = await renderCard({
    task: boardTask({ failureReason: 'provider_error', error: '模型服务出错：quota' }),
    onContinue: () => {},
  });
  assert.equal((provider.match(/data-work-interject=/g) ?? []).length, 0, '终态仍然不给插话');
  assert.equal((provider.match(/data-work-continue=/g) ?? []).length, 1, 'D263：provider_error 有一个「重试」');
  assert.match(provider, />重试</);
  assert.equal(provider.includes('继续交代'), false, '不是「继续交代」（那是 turn_limit 的文案）');
});

test('WorkCard 区分 progressKind 阶段标签、展示已截断标记，且列表不再被 whitespace-pre-wrap 拆行', async () => {
  const entries = [
    dispatchTool('t-kind'),
    entry({
      kind: 'app.work-progress',
      role: 'work-progress',
      workId: 't-kind',
      progressKind: 'blocked',
      text: '需要确认两个问题：\n\n1. 保留旧列吗\n\n2. 需要迁移吗',
      truncated: true,
    }),
  ];
  const card = buildWorkCardLayout(entries).cards[0];
  assert.match(card.latest, /^卡住了：/);
  const expanded = await renderUi(h(WorkCard, { card, expanded: true, peerBot: PEER, allBots: [BOT, PEER] }));
  assert.match(expanded, />卡住了</);
  assert.match(expanded, /data-truncated=""/);
  assert.match(expanded, />已截断</);
  assert.match(expanded, /<ol[^>]*whitespace-normal[^>]*>/);
  assert.equal(expanded.includes('whitespace-pre-wrap line-clamp-6'), false);
});
