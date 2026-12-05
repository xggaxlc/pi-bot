/**
 * 「本窗口 N 项回执」的批量回执（D222）—— 不再渲染成「已发消息给 <自己>」。
 *
 * 现场（工单 #tmweexq99mh1）：用户在 pi-bot · PM 的 DM 里看到一行「已发消息给 pi-bot · PM 查看 →」。库里那条
 * entry 是 `{kind:"app.bot-message", data:{direction:"reply", notice:"work-batch", from:"pi-bot-pm", to:"pi-bot-pm",
 * text:"[本窗口 2 项回执]…"}}` —— 同一窗口的多份工单回执被合成**一条自投递消息**（D172 的桶），前端当成普通
 * bot 消息走了「已发消息给 X」分支：两只名字一样，读起来像这只 Bot 在跟自己说话。
 *
 * 三层断言，缺一层这个 bug 就会换一种形状回来：
 *   1. 投影层 —— `toThreadEntry` 必须把 `notice: 'work-batch'` 透出来（白名单少一个值，分类器永远看不到它，
 *      而界面上「看起来已经修好了」的假象最难查）；
 *   2. 分类 / 措辞层 —— 正控（work-batch / worker-round / subagent-done / task-reply / 普通消息）+ 反控
 *      （同一段正文去掉 `notice` 仍是 `chat`：判据只看结构化字段，不从正文猜，D123）；
 *   3. 渲染层 —— SSR 出来的那一行里没有「已发消息给」、也不出现同一只 Bot 的名字，而是「收到 2 份任务回执」，
 *      并且仍然点得开（`查看 →`）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Physical isolation: `config.ts` is read at module load and refuses to boot under `PI_BOT_TEST=1` unless
// `PI_BOT_DATA` is a throwaway absolute path — so it must be set before any business module is imported.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-batch-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createLiveView } = await import('../src/runtime/live-view.js');
const { h, importWeb, renderUi } = await import('./helpers/web.js');

const {
  classifyBotMessage,
  isSystemNoticeKind,
  PLATFORM_NOTICE_LEAD,
  workBatchCount,
  workBatchLead,
} = await importWeb<{
  classifyBotMessage: (entry: any) => string;
  isSystemNoticeKind: (kind: string) => boolean;
  PLATFORM_NOTICE_LEAD: string;
  workBatchCount: (entry: any) => number | undefined;
  workBatchLead: (count?: number) => string;
}>('lib/botMessageKind');
const { describeBotMessage, ChatMessageList } = await importWeb<{
  describeBotMessage: (entry: any, activeBotId?: string | null, getBot?: (id?: string) => any) => any;
  ChatMessageList: any;
}>('features/chat/ChatMessageList');
const { describeBotMessageTitle } = await importWeb<{
  describeBotMessageTitle: (entry: any, activeBotId?: string | null, getBot?: (id?: string) => any) => string;
}>('features/chat/ChatArea');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const SELF = 'pi-bot-pm';
const SELF_NAME = 'pi-bot · PM';
const PEER = 'pi-bot-2';
const PEER_NAME = 'pi-bot · 开发';

const bot = (id: string, name: string) => ({ id, name } as never);
const getBot = (id?: string) =>
  id === SELF ? bot(SELF, SELF_NAME) : id === PEER ? bot(PEER, PEER_NAME) : undefined;

/** 库里那条 entry 的正文形状：表头 + 每条回执自己的标题句（`prompts/events/*-header-*.md`）。 */
const BATCH_TEXT = [
  '[本窗口 2 项回执]',
  '',
  '[任务 #tmweexq99mh1 完成] 修「批量任务回执」显示成「已发消息给自己」',
  '',
  '改完了，PR #302。',
  '',
  '[任务 #tmwd1gxyd40z 未完成] 另一项',
  '',
  '还没跑完。',
].join('\n');

/** `batchReceiptInput` 写的那条 `app.bot-message`：`direction:'reply'`、自投递、**故意没有 `taskId`**。 */
const batchEntry = (over: Record<string, unknown> = {}): any => ({
  id: '4242',
  conversationId: '7',
  kind: 'app.bot-message',
  role: 'bot-message',
  text: BATCH_TEXT,
  ts: 1_794_539_005_625,
  seq: 4242,
  from: SELF,
  to: SELF,
  direction: 'reply',
  notice: 'work-batch',
  ...over,
});

// ---------------------------------------------------------------- 1. 投影层

test('toThreadEntry 把 notice: work-batch 透出来（白名单少一个值，分类器就永远看不到它）', () => {
  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
  } as unknown as Parameters<typeof createLiveView>[0]);

  const record = {
    id: 4242,
    conversationId: 7,
    kind: 'app.bot-message',
    data: {
      from: SELF,
      to: SELF,
      direction: 'reply',
      text: BATCH_TEXT,
      at: 1_794_539_005_625,
      notice: 'work-batch',
      batch: { openedAt: 1, closedAt: 2, items: [] },
    },
  } as unknown as Parameters<typeof view.toThreadEntry>[0];

  const entry = view.toThreadEntry(record);
  assert.ok(entry, '这条 entry 要能投影出来（正文非空）');
  assert.equal(entry.notice, 'work-batch', '投影白名单必须认 work-batch，否则前端只能退回猜正文（D123 禁止）');
  assert.equal(classifyBotMessage(entry), 'work-batch');
  assert.equal(describeBotMessage(entry, SELF, getBot).lead, '收到 2 份任务回执');
});

// ---------------------------------------------------------------- 2. 分类层

test('classifyBotMessage：work-batch 自成一类，其余四类的判据不变（正控 + 反控）', () => {
  // 正控：桶写的就是这个字段。
  assert.equal(classifyBotMessage(batchEntry()), 'work-batch');
  assert.equal(isSystemNoticeKind('work-batch'), true, '批次是平台通知，行上不画收发图标');

  // 反控：同一段正文去掉 notice → 仍是普通消息。分类只看结构化字段，不数表头（D123）。
  assert.equal(classifyBotMessage(batchEntry({ notice: undefined })), 'chat');

  // 批先于 task-reply 判：桶按设计不写 taskId，万一将来写了，「交付给 X 的任务成果」也不是这一行的意思。
  assert.equal(classifyBotMessage(batchEntry({ taskId: 'tmweexq99mh1' })), 'work-batch');

  // 既有四类的正控：一个都没被新分类抢走。
  assert.equal(
    classifyBotMessage(batchEntry({ notice: 'worker-round', direction: 'request', roundStatus: 'done' })),
    'worker-round',
  );
  assert.equal(classifyBotMessage(batchEntry({ notice: 'subagent-done', roundStatus: 'done' })), 'subagent-done');
  assert.equal(
    classifyBotMessage(batchEntry({ notice: undefined, direction: 'reply', taskId: 't1' })),
    'task-reply',
    '单份回执仍是 task-reply',
  );
  assert.equal(classifyBotMessage(batchEntry({ notice: undefined, direction: 'request', to: PEER })), 'chat');
  assert.equal(isSystemNoticeKind('chat'), false);
  assert.equal(isSystemNoticeKind('task-reply'), false);
});

test('workBatchCount：表头优先，表头没了退数条目，都没有就不编数字', () => {
  assert.equal(workBatchCount(batchEntry()), 2);
  assert.equal(workBatchCount(batchEntry({ text: '[本窗口 12 项回执]\n\n[任务 #a 完成] A' })), 12, '两位数照样数');
  // 表头被裁掉：退回数每条回执自己的标题句（任务 / 分身两种）。
  assert.equal(workBatchCount(batchEntry({ text: '[任务 #a 完成] A\n\n[分身 #sa1 未完成] B' })), 2);
  // 什么都不像：不编数字（文案退成「收到任务回执」）。
  assert.equal(workBatchCount(batchEntry({ text: '不知道多少份' })), undefined);
  assert.equal(workBatchCount(batchEntry({ text: '[本窗口 0 项回执]' })), undefined);
  assert.equal(workBatchCount(batchEntry({ text: '' })), undefined);

  assert.equal(workBatchLead(2), '收到 2 份任务回执');
  assert.equal(workBatchLead(undefined), '收到任务回执');
});

// ---------------------------------------------------------------- 3. 措辞层

test('describeBotMessage：批量回执说「收到 2 份任务回执」，两端都不出现同一只 Bot 的名字', () => {
  const described = describeBotMessage(batchEntry(), SELF, getBot);
  assert.equal(described.kind, 'work-batch');
  assert.equal(described.lead, '收到 2 份任务回执');
  assert.equal(described.isOutgoing, false, '平台通知既不是发出也不是收到');
  assert.equal(described.peerName, '', '自投递没有 peer —— 这正是原来「已发消息给 pi-bot · PM」的来源');
  assert.equal(described.peerBot, undefined);

  const line = `${described.lead}${described.peerName}${described.tail}`;
  assert.doesNotMatch(line, /已发消息给/);
  assert.ok(!line.includes(SELF_NAME), `行里不该出现同一只 Bot 的名字：${line}`);

  // 数不出来时只说「收到任务回执」，不编 N。
  assert.equal(describeBotMessage(batchEntry({ text: '没有任何表头' }), SELF, getBot).lead, '收到任务回执');

  // 反控（未知 notice 的自投递）：也不落进「已发消息给」，退成中性的一行平台通知。
  const unknown = describeBotMessage(batchEntry({ notice: undefined }), SELF, getBot);
  assert.equal(unknown.kind, 'chat');
  assert.equal(unknown.lead, PLATFORM_NOTICE_LEAD);
  assert.ok(!`${unknown.lead}${unknown.peerName}${unknown.tail}`.includes(SELF_NAME));
});

test('自投递兜底不越界：没有 from / to 的老 entry 仍是「收到来自 … 的消息」', () => {
  // 反控：`'' === ''` 也不能被当成「发给自己」—— 空 id 是**未知 peer**，不是自投递。
  const anonymous = describeBotMessage(batchEntry({ notice: undefined, from: '', to: '', text: '匿名消息' }), null, getBot);
  assert.equal(anonymous.lead, '收到来自');
  assert.equal(anonymous.tail, '的消息');
  assert.equal(describeBotMessageTitle(batchEntry({ notice: undefined, from: '', to: '', text: '匿名消息' }), null, getBot), '收到的消息');
});

test('describeBotMessage：worker-round / subagent-done / task-reply / 普通消息 的措辞一个字都没变', () => {
  const round = describeBotMessage(batchEntry({ notice: 'worker-round', direction: 'request', roundStatus: 'done' }), SELF, getBot);
  assert.equal(round.lead, '后台回合结束');
  assert.equal(round.tail, ' · 已完成');

  const subagent = describeBotMessage(batchEntry({ notice: 'subagent-done', roundStatus: 'unanswered' }), SELF, getBot);
  assert.equal(subagent.lead, '分身完成');
  assert.equal(subagent.tail, ' · 未完成');

  const replyIn = describeBotMessage(batchEntry({ notice: undefined, taskId: 't1', from: PEER }), SELF, getBot);
  assert.equal(replyIn.kind, 'task-reply');
  assert.equal(replyIn.lead, '收到来自');
  assert.equal(replyIn.tail, '的任务回执');
  assert.equal(replyIn.peerName, PEER_NAME);

  const replyOut = describeBotMessage(batchEntry({ notice: undefined, taskId: 't1', to: PEER }), SELF, getBot);
  assert.equal(replyOut.lead, '已向');
  assert.equal(replyOut.tail, '交付任务成果');

  const chatOut = describeBotMessage(batchEntry({ notice: undefined, direction: 'request', to: PEER }), SELF, getBot);
  assert.equal(chatOut.kind, 'chat');
  assert.equal(chatOut.lead, '已发消息给');
  assert.equal(chatOut.peerName, PEER_NAME);
});

test('describeBotMessageTitle：弹窗标题同样说「收到 2 份任务回执」，既有标题不变', () => {
  assert.equal(describeBotMessageTitle(batchEntry(), SELF, getBot), '收到 2 份任务回执');
  assert.equal(describeBotMessageTitle(batchEntry({ text: '没有任何表头' }), SELF, getBot), '收到任务回执');
  assert.equal(describeBotMessageTitle(batchEntry({ notice: undefined }), SELF, getBot), PLATFORM_NOTICE_LEAD);

  // 既有三类标题照旧。
  assert.equal(
    describeBotMessageTitle(batchEntry({ notice: 'worker-round', direction: 'request', roundStatus: 'done' }), SELF, getBot),
    '后台回合结束 · 已完成',
  );
  assert.equal(
    describeBotMessageTitle(batchEntry({ notice: undefined, taskId: 't1', to: PEER }), SELF, getBot),
    `交付给 ${PEER_NAME} 的任务成果`,
  );
  assert.equal(
    describeBotMessageTitle(batchEntry({ notice: undefined, direction: 'request', to: PEER }), SELF, getBot),
    `发给 ${PEER_NAME} 的消息`,
  );
});

// ---------------------------------------------------------------- 4. 渲染层

const list = (entries: any[]): any =>
  h(ChatMessageList, {
    entries,
    activeBot: bot(SELF, SELF_NAME),
    allBots: [bot(SELF, SELF_NAME), bot(PEER, PEER_NAME)],
    tasks: [],
    liveState: null,
    showTools: false,
    onSelectBot: () => {},
  });

/** 渲染结果的可见文字：去掉标签与 React 的 `<!-- -->` 文本分隔符。 */
const visibleText = (html: string): string =>
  html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

test('SSR：那一行是「收到 2 份任务回执」，没有「已发消息给」，也没把同一只 Bot 的名字放在两端', async () => {
  const text = visibleText(await renderUi(list([batchEntry()])));
  assert.match(text, /收到 2 份任务回执/);
  assert.doesNotMatch(text, /已发消息给/);
  assert.ok(!text.includes(SELF_NAME), `同一只 Bot 的名字不该出现在这一行里：${text}`);
  // 仍然点得开（全文弹窗的入口不许因为改措辞而丢）。
  assert.match(text, /查看 →/);
});

test('SSR：普通 bot 间消息照旧画成「已发消息给 X」—— 新分类没有把真正的消息吞掉', async () => {
  const chat = visibleText(
    await renderUi(list([batchEntry({ notice: undefined, direction: 'request', to: PEER, text: '帮我看看告警' })])),
  );
  assert.match(chat, /已发消息给/);
  assert.match(chat, /pi-bot · 开发/);
});
