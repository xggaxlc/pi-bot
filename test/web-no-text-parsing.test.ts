/**
 * W-w：模型的自由文本不被当成结构化指令解析（07-spec-web-batch2 §3）。
 *
 * 这里钉的是「改完之后**不再**解析」的四条线，每条都用一个「文本里放了像指令的内容」的夹具：
 *
 * 1. 用户消息前缀 / 附件引导语 / 旧版本追加的 `图片：xxx` 行 —— 前端不再剥，展示侧只留
 *    `src/runtime/live-view.ts` 的 `cleanUserMessageText`（它的单测在 `test/message-copy.test.ts`
 *    与 `test/model-vision-input.test.ts`，这里只钉「前端原样画」）。
 * 2. 老任务报告的 `[任务 #…]` 表头 —— 只对**没有 `taskId`** 的旧数据生效（`lib/legacyTaskRef`）。
 * 3. `ChatArea` 里原来那个 `/…/`：正文里随便一个 `#` 都会被当任务号。规则删掉了，只认 `entry.taskId`。
 * 4. 派单折叠 —— 读服务端算好的 `entry.isDispatch`，不读工具名、不读正文（`test/dispatch-card.test.ts` 钉纯函数）。
 *
 * 纪律：只用现成 `renderUi()`（SSR）+ 纯函数，不引 jsdom / RTL（07-spec-web-batch2 §3「测试」）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { shouldRenderChatEntry } = await importWeb<{
  shouldRenderChatEntry: (entry: any, options?: { showThinking?: boolean }) => boolean;
}>('features/chat/ChatMessageList');
const { isLegacyTaskReport, legacyTaskRefId } = await importWeb<{
  isLegacyTaskReport: (entry: any) => boolean;
  legacyTaskRefId: (text: string) => string | undefined;
}>('features/chat/lib/legacyTaskRef');
const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => { cards: Array<{ taskId: string; title: string }> };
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
    ts: T0,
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
    showTools: true,
    onSelectBot: () => {},
    ...extra,
  });

// ───────────────────────────────── 1. 前缀与附件引导语：前端不再剥

test('用户 entry 的 text 仍带系统前缀 / 旧附件行时，气泡原样画（前端不再剥一遍）', async () => {
  const raw = '[来自系统真实用户本人]：\n请看图\n\n图片：pic.jpg';
  const html = await renderUi(list([entry({ role: 'user', text: raw })]));

  assert.ok(html.includes('[来自系统真实用户本人]：'), '前缀原样可见 —— 证明前端没有第二份裁切');
  assert.ok(html.includes('图片：pic.jpg'), '末尾附件行也原样可见（旧记录的裁切归视图层）');
  assert.equal(
    shouldRenderChatEntry(entry({ role: 'user', text: raw }), { showThinking: false }),
    true,
    '有文本就画：判空只看拿到的字符串',
  );
});

test('视图层洗完的空串仍然整行不画（纯附件消息）', () => {
  assert.equal(
    shouldRenderChatEntry(entry({ role: 'user', text: '', attachments: [] }), { showThinking: false }),
    false,
  );
});

// ───────────────────────────────── 2. 老任务报告：有 taskId 就不扫正文

test('legacyTaskRef：只认行首表头，正文里随手写的 #t9 不算任务号', () => {
  assert.equal(legacyTaskRefId('[任务 #t9] 老报告\n正文'), 't9');
  assert.equal(legacyTaskRefId('[任务 #t9 完成] 写周报'), undefined, '带状态的表头认不出号（旧正则要求 `#id` 后紧跟 `]`）');
  assert.equal(legacyTaskRefId('  [任务 #t9] 老报告'), undefined, '行首匹配、不 trim（与旧正则一致）');
  assert.equal(legacyTaskRefId('随便一句 #t9 而已'), undefined, '不在行首就不算');
  assert.equal(legacyTaskRefId('正文\n[任务 #t9]'), undefined, '不在第一行就不算');
  assert.equal(legacyTaskRefId(''), undefined);
});

test('isLegacyTaskReport：没有 taskId 的旧数据才走旧渲染器', () => {
  const legacy = entry({ role: 'user', text: '[任务 #t9] 老报告\n正文' });
  assert.equal(isLegacyTaskReport(legacy), true);
  assert.equal(
    isLegacyTaskReport(entry({ role: 'user', text: '[任务 #t2 完成] 写周报' })),
    true,
    '带状态的表头也算报告块（旧实现是 `startsWith`）',
  );

  // 新数据带 taskId：正文长得像表头也不能把它变成一张报告块 / 指到别的工单上。
  assert.equal(
    isLegacyTaskReport(entry({ role: 'user', taskId: 'tA', text: '[任务 #tB] 完成\n正文' })),
    false,
  );
  assert.equal(isLegacyTaskReport(entry({ role: 'assistant', text: '[任务 #t9] 老报告' })), false);
});

test('带 taskId 的 entry：正文里的 [任务 #别的] 只是显示文本，不成卡也不建链接', async () => {
  const html = await renderUi(
    list([entry({ role: 'user', taskId: 'tA', text: '[任务 #tB] 完成\n正文第一段' })], {
      tasks: [
        { id: 'tA', title: '我的活', status: 'running', fromBotId: BOT.id, toBotId: PEER.id },
        { id: 'tB', title: '别人的活', status: 'completed', fromBotId: BOT.id, toBotId: PEER.id },
      ],
    }),
  );

  assert.ok(html.includes('[任务 #tB] 完成'), '正文原样画出来');
  assert.equal(html.includes('详情'), false, '没有旧任务报告块（它的折叠头里有个「详情」按钮）');
});

test('对照：没有 taskId 的老数据仍然是报告块（C7-14 不断）', async () => {
  const html = await renderUi(
    list([entry({ role: 'user', text: '[任务 #t9] 老报告\n正文第一段' })], {
      tasks: [{ id: 't9', title: '老报告', status: 'completed', fromBotId: BOT.id, toBotId: PEER.id }],
    }),
  );

  assert.ok(html.includes('[任务 #t9] 老报告'), '报告块标题还在');
  assert.ok(html.includes('详情'), '旧渲染器的「详情」入口还在');
});

test('工作卡按 entry.taskId 聚合：正文里写另一个工单号不会换卡', () => {
  const layout = buildWorkCardLayout(
    [
      entry({
        role: 'bot-message',
        kind: 'app.bot-message',
        taskId: 'tA',
        direction: 'request',
        // 真派单（服务端在 `data.taskId` 上标 `handoff`）：D189 之后普通 `send_message` 不再建卡。
        handoff: true,
        from: PEER.id,
        to: BOT.id,
        text: '[任务 #tB] 别人的活',
      }),
    ],
    [],
  );

  assert.equal(layout.cards.length, 1);
  assert.equal(layout.cards[0].taskId, 'tA', '聚合键只认结构化字段');
});

// ───────────────────────────────── 3. 前端不再从正文推断任务号（源码级不变式）

test('正文扫描的规则已经从组件里消失', () => {
  // 这两条是「少一处解析」的钉子：一旦有人又把正文搬回查询，测试会立刻红。
  const area = readWebSource('features/chat/ChatArea.tsx');
  assert.equal(area.includes('entry.text.match('), false, 'ChatArea 不再扫正文找任务号');
  const messageList = readWebSource('features/chat/ChatMessageList.tsx');
  assert.equal(messageList.includes('[任务 #'), false, '表头前缀只留在 features/chat/lib/legacyTaskRef');
  assert.equal(
    messageList.includes('来自系统真实用户本人'),
    false,
    '前缀裁切只留在服务端（src/runtime/live-view.ts）',
  );
});

test('工具名对照只在服务端一处：前端折叠模块里没有工具名字面量', () => {
  const source = readWebSource('lib/dispatchCollapse');
  assert.equal(source.includes("'assign_task'"), false);
  assert.equal(source.includes("'delegate_task'"), false);
});
