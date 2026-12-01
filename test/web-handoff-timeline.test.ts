/**
 * 执行控制台 = **完整会话时间线**（不是「Spec 卡 + 轨迹」）。
 *
 * 现场：私有分身用 `continueId` 复用一个会话接着做，于是同一个会话里躺着两轮。旧版控制台把首条指令提成顶部
 * Spec 卡，把**其余每一条**指令都画成琥珀色「中途追加 / 纠偏指示」系统告警 —— 两个后果：
 *
 * 1. 委派方（人 / 上级 Bot）的纠偏被画成了系统告警，语义错：那是人在说话，不是系统在审判执行者；
 * 2. 上一轮的旧指令被摆在当前 Spec **下面**，还标成「本轮中途追加」——顺序与语义双错。
 *
 * 现在按会话自己的时间线渲染：上一轮委派方消息 → 上一轮执行输出 → **本轮开始** → 本轮 Spec → 工具调用 →
 * 执行输出 → 本轮纠偏。旧历史不按 taskId / run 过滤（用户拍板：同一个上下文，分身自己还看得见昨天）。
 *
 * 这一组用例钉的就是顺序、角色、当前标记与「旧历史不被隐藏」，其中 DOM 顺序是对着 `HandoffTimeline` 数的
 * （弹窗本体要 Radix Portal + 轮询，静态渲染拿不到 entries；抽出来的这个组件就是用来数 DOM 的）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { selectExecutionTimeline, describeTraceKind, hasInstructionBody } = await importWeb<{
  selectExecutionTimeline: (
    entries: any[] | null | undefined,
    options?: { showThinking?: boolean; showTools?: boolean },
    specEntry?: any,
  ) => { rows: Array<{ entry: any; roundStart: boolean }>; spec: string; roundStartId: string | null; openerOffWindow: boolean };
  describeTraceKind: (entry: any) => string;
  hasInstructionBody: (entry: any) => boolean;
}>('lib/taskExecutionView');

const { HandoffTimeline } = await importWeb<{ HandoffTimeline: any }>('features/chat/handoff/HandoffTimeline');
const { HandoffDelegatorMessage } = await importWeb<{ HandoffDelegatorMessage: any }>(
  'features/chat/handoff/HandoffDelegatorMessage',
);
const { applyEarlierPage } = await importWeb<{
  applyEarlierPage: (
    state: { entries: any[]; olderCursor: string | null },
    page: { entries?: any[]; nextCursor?: string | null },
  ) => { entries: any[]; olderCursor: string | null };
}>('features/chat/handoff/useBotHandoff');

const BOT = {
  id: 'bot-worker',
  name: '西启 · 开发',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};
const DELEGATOR = { ...BOT, id: 'bot-pm', name: 'PM' };

const T0 = 1_760_000_000_000;
const DAY = 24 * 3600_000;

/** 昨天那一轮（同一个分身会话的上一轮）：委派方开了这一轮。 */
const PREV_SPEC = '上一轮把登录页报错文案改掉';
/** 昨天那一轮的执行输出。 */
const PREV_OUT = '上一轮文案已改等你验收';
/** 今天这一轮的 Spec —— 后端 `specEntry` 按 taskId 认出来的那条就是它。 */
const CUR_SPEC = '这一轮把控制台改成完整时间线';
/** 今天这一轮的执行输出。 */
const CUR_OUT = '时间线改好了测试在跑';
/** 今天这一轮委派方的纠偏（控制台输入框里追加的）。 */
const CUR_STEER = '顺手复查上一轮文案';

const entry = (patch: Record<string, unknown> & { id: string; role: string }): any => ({
  conversationId: 'conv-sub',
  text: '',
  ts: T0,
  seq: 1,
  kind: 'app.chat',
  ...patch,
});

/** 完整会话：上一轮 + 本轮，按时间先后。 */
const session = (): any[] => [
  entry({ id: 'prev-spec', seq: 1, role: 'bot-message', direction: 'request', taskId: 'sa-prev', text: PREV_SPEC, ts: T0 - DAY }),
  entry({ id: 'prev-out', seq: 2, role: 'assistant', text: PREV_OUT, ts: T0 - DAY + 60_000 }),
  entry({ id: 'cur-spec', seq: 3, role: 'bot-message', direction: 'request', taskId: 'sa-cur', text: CUR_SPEC, ts: T0 }),
  entry({ id: 'cur-tool', seq: 4, role: 'tool', toolName: 'bash', text: '$ ls web/src', ts: T0 + 30_000 }),
  entry({ id: 'cur-out', seq: 5, role: 'assistant', text: CUR_OUT, ts: T0 + 60_000 }),
  entry({ id: 'cur-steer', seq: 6, role: 'user', text: CUR_STEER, ts: T0 + 90_000 }),
];

const curOpener = (): any => entry({ id: 'cur-spec', seq: 3, role: 'bot-message', direction: 'request', taskId: 'sa-cur', text: CUR_SPEC, ts: T0 });

const ids = (rows: Array<{ entry: any }>): string[] => rows.map((row) => row.entry.id);
const count = (html: string, pattern: string): number =>
  (html.match(new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length;

const renderTimeline = (rows: Array<{ entry: any; roundStart: boolean }>, showTools = false): Promise<string> =>
  renderUi(
    h(HandoffTimeline, {
      rows,
      showThinking: true,
      showTools,
      executorBot: BOT,
      executorName: BOT.name,
      allBots: [DELEGATOR, BOT],
      onOpenBot: () => {},
    }),
  );

// ────────────────────────────── 1. 顺序：完整时间线，旧轮在本轮上方，不按 taskId 过滤

test('时间线保留整条会话：上一轮在上面，本轮从「本轮开始」往下', () => {
  const view = selectExecutionTimeline(session(), { showThinking: true, showTools: true }, curOpener());

  assert.deepEqual(
    ids(view.rows),
    ['prev-spec', 'prev-out', 'cur-spec', 'cur-tool', 'cur-out', 'cur-steer'],
    '整条会话按时间顺序，一条都不许因为「属于上一轮」被隐藏',
  );
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['cur-spec'],
    '「本轮开始」只标在本轮的 opener 上，上一轮的指令不标',
  );
  assert.equal(view.roundStartId, 'cur-spec');
  assert.equal(view.openerOffWindow, false, 'opener 就在窗口里，不该再在顶端补一条');
  assert.equal(view.spec, CUR_SPEC, 'Spec 文本取自后端认出的那条 opener');
});

test('委派方消息（本轮 Spec 与之后的纠偏）都是 delegator，不是系统告警', () => {
  const view = selectExecutionTimeline(session(), { showThinking: true, showTools: true }, curOpener());
  const kinds = view.rows.map((row) => [row.entry.id, describeTraceKind(row.entry)]);
  assert.deepEqual(kinds, [
    ['prev-spec', 'delegator'],
    ['prev-out', 'message'],
    ['cur-spec', 'delegator'],
    ['cur-tool', 'tool'],
    ['cur-out', 'message'],
    ['cur-steer', 'delegator'],
  ]);
});

// ────────────────────────────── 2. DOM：顺序、角色、当前标记、Spec 只出现一次

test('DOM 顺序：上一轮 → 本轮开始 → 本轮 Spec → 工具 → 产出 → 纠偏；Spec 只出现一次', async () => {
  const view = selectExecutionTimeline(session(), { showThinking: true, showTools: false }, curOpener());
  const html = await renderTimeline(view.rows);

  // 委派方消息：三条，都是委派方侧气泡（主对话用户气泡那套视觉），没有琥珀色系统卡。
  assert.equal(count(html, 'data-handoff-delegator='), 3, '上一轮 Spec / 本轮 Spec / 本轮纠偏共三条委派方消息');
  assert.ok(html.includes('var(--bg-user-bubble)'), '委派方消息画在用户侧气泡上');
  assert.equal(html.includes('中途追加'), false, '「中途追加」这张系统卡必须消失');
  assert.equal(html.includes('纠偏指示'), false, '「纠偏指示」这张系统卡必须消失');

  const order = [
    'data-handoff-delegator="prev-spec"',
    '上一轮文案已改等你验收',
    '本轮开始',
    '这一轮把控制台改成完整时间线',
    '时间线改好了测试在跑',
    'data-handoff-delegator="cur-steer"',
  ].map((needle) => html.indexOf(needle));
  assert.ok(order.every((index) => index >= 0), `每个节点都该在 DOM 里，实际下标 ${JSON.stringify(order)}`);
  assert.ok(
    order.every((index, i) => i === 0 || index > order[i - 1]!),
    `DOM 顺序必须是 上一轮 Spec → 上一轮产出 → 本轮开始 → 本轮 Spec → 本轮产出 → 本轮纠偏，实际下标 ${JSON.stringify(order)}`,
  );

  // 「本轮开始」标记只有一处，且标在本轮 Spec 上；上一轮的指令没有标记。
  assert.equal(count(html, '本轮开始'), 1, '「本轮开始」只出现一次');
  assert.equal(count(html, 'data-handoff-round-start="true"'), 1);
  assert.equal(count(html, CUR_SPEC), 1, '本轮 Spec 只出现一次（不再「顶部大卡 + 时间线里再来一遍」）');
  assert.ok(
    html.indexOf('data-handoff-round-start="true"') > html.indexOf('data-handoff-delegator="prev-spec"'),
    '标记必须在本轮 Spec 这一行，也就是上一轮历史的下方',
  );
});

test('本轮 Spec 就在时间线上：不再有顶部单独的大卡', async () => {
  const view = selectExecutionTimeline(session(), { showThinking: true, showTools: true }, curOpener());
  const html = await renderTimeline(view.rows, true);

  assert.equal(html.includes('执行目标 (Spec)'), false, '顶部 Spec 卡已取消（空态块才用这个标题）');
  assert.equal(count(html, CUR_SPEC), 1);
  assert.equal(count(html, 'data-handoff-spec-badge'), 1, '本轮 Spec 用一个「执行目标」小标识别身份');
});

// ────────────────────────────── 3. 分页：更早一页落地后顺序仍对，标记跟着 opener 走

test('「加载更早的步骤」翻出上一轮：合并后顺序仍是时间顺序，标记仍在本轮 Spec', () => {
  const page = { entries: session().slice(0, 2), nextCursor: null };
  const loaded = applyEarlierPage(
    { entries: session().slice(2), olderCursor: 'c1' },
    page,
  );
  const view = selectExecutionTimeline(loaded.entries, { showThinking: true, showTools: true }, curOpener());

  assert.deepEqual(ids(view.rows), ['prev-spec', 'prev-out', 'cur-spec', 'cur-tool', 'cur-out', 'cur-steer']);
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart).map((row) => row.entry.id),
    ['cur-spec'],
  );
  assert.equal(loaded.olderCursor, null, '翻到头了');
});

// ────────────────────────────── 4. opener 被翻出窗口：顶端补一次，仍只出现一次

test('长执行把 opener 挤出窗口：顶端补一条带标记的委派方消息，Spec 仍然只出现一次', async () => {
  const tail = session().slice(3); // 只剩本轮的尾巴：没有 opener
  const view = selectExecutionTimeline(tail, { showThinking: true, showTools: true }, curOpener());

  assert.equal(view.openerOffWindow, true, '窗口里没有 opener：由调用方在顶端补一条');
  assert.equal(view.roundStartId, 'cur-spec');
  assert.deepEqual(ids(view.rows), ['cur-tool', 'cur-out', 'cur-steer']);

  const html = [
    await renderUi(
      h(HandoffDelegatorMessage, { entry: curOpener(), roundStart: true, collapsible: true, allBots: [BOT], onOpenBot: () => {} }),
    ),
    await renderTimeline(view.rows, true),
  ].join('');

  assert.equal(count(html, '本轮开始'), 1);
  assert.equal(count(html, CUR_SPEC), 1, 'opener 不在窗口里时也只画一次');
  assert.ok(html.indexOf('data-handoff-delegator="cur-spec"') < html.indexOf(CUR_OUT), '补在时间线顶端，本轮产出在它下面');
});

test('opener 既没正文也没附件：不补空标记', () => {
  const empty = entry({ id: 'cur-spec', role: 'bot-message', direction: 'request', taskId: 'sa-cur', text: '   ' });
  const view = selectExecutionTimeline(session().slice(3), {}, empty);
  assert.equal(view.openerOffWindow, true);
  assert.equal(hasInstructionBody(empty), false, '没东西可画的 opener 不许在顶端支一个空标记');
  assert.equal(hasInstructionBody(curOpener()), true);
});

// ────────────────────────────── 5. 显示设置不回退（工具 / 思考）

test('showTools / showThinking 仍是唯一的过滤口：关掉工具就没有工具行，关掉思考就没有 thinking-only 回合', () => {
  const withThinking = [
    ...session(),
    entry({ id: 'cur-think', seq: 7, role: 'assistant', text: '', thinking: '先读组件', ts: T0 + 120_000 }),
  ];

  assert.deepEqual(
    ids(selectExecutionTimeline(withThinking, { showTools: false }, curOpener()).rows),
    ['prev-spec', 'prev-out', 'cur-spec', 'cur-out', 'cur-steer'],
    'showTools 关掉时工具行不出现',
  );
  assert.deepEqual(
    ids(selectExecutionTimeline(withThinking, { showTools: true }, curOpener()).rows),
    ['prev-spec', 'prev-out', 'cur-spec', 'cur-tool', 'cur-out', 'cur-steer'],
    'showThinking 关掉时 thinking-only 回合不出现',
  );
  assert.deepEqual(
    ids(selectExecutionTimeline(withThinking, { showTools: true, showThinking: true }, curOpener()).rows),
    ['prev-spec', 'prev-out', 'cur-spec', 'cur-tool', 'cur-out', 'cur-steer', 'cur-think'],
  );
});

test('工具行交给过程组折叠：showTools 打开时 DOM 里有过程组，关掉时没有', async () => {
  const on = await renderTimeline(selectExecutionTimeline(session(), { showThinking: true, showTools: true }, curOpener()).rows, true);
  const off = await renderTimeline(selectExecutionTimeline(session(), { showThinking: true, showTools: false }, curOpener()).rows, false);
  assert.ok(on.includes('data-process-group'), '工具调用仍走过程组（与主聊天同一套折叠）');
  assert.equal(off.includes('data-process-group'), false);
});

// ────────────────────────────── 6. 后端明确说「没有本轮的指令」：不借别人的指令当本轮

test('specEntry 明确为 null：不标本轮开始，也不把上一轮的指令冒充成本轮任务', () => {
  const view = selectExecutionTimeline(session(), { showThinking: true, showTools: true }, null);
  assert.equal(view.roundStartId, null);
  assert.equal(view.spec, '');
  assert.equal(view.openerOffWindow, false, '没有 opener，顶端不必补任何东西');
  assert.deepEqual(
    view.rows.filter((row) => row.roundStart),
    [],
    '没有一条指令被标成「本轮开始」',
  );
  assert.deepEqual(ids(view.rows).length, 6, '指令仍然都在时间线里，不做静默吞掉');
});
