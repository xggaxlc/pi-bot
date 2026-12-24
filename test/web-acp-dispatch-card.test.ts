import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');
const { useChatAreaController } = await importWeb<{ useChatAreaController: (props: any) => any }>(
  'features/chat/area/useChatAreaController',
);
const { resetStore, store } = await importWeb<{ resetStore: () => void; store: any }>('store/state');
const { buildWorkCardLayout } = await importWeb<{
  buildWorkCardLayout: (entries: any[], tasks?: any[]) => any;
}>('lib/workCard');

const BOT = { id: 'bot-a', name: '派单方' };
const PEER = { id: 'bot-b', name: '执行方' };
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

const countCards = (html: string): number => (html.match(/data-work-card=/g) ?? []).length;

const outboundCard = (taskId: string, title: string) =>
  entry({
    kind: 'app.task-card',
    role: 'task-card',
    taskId,
    title,
    text: title,
    status: 'queued',
    cardDirection: 'outbound',
    from: BOT.id,
    to: PEER.id,
  });

const acpDispatch = (taskId: string, title: string, toBotId = PEER.id) =>
  entry({
    kind: 'app.acp-tool',
    role: 'tool',
    toolName: 'assign_task',
    isDispatch: true,
    taskId,
    text: `任务 #${taskId} 已派给 ${PEER.name}（「${title}」）。`,
    failed: false,
    toolArgs: { to: toBotId, title, spec: 'spec' },
  });

const handoffRecordTask = (text: string): any => ({
  id: 'handoff',
  title: '工作记录',
  spec: text,
  priority: 'normal',
  status: 'completed',
  fromBotId: '',
  fromConversationId: '',
  toBotId: '',
  conversationId: null,
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: T0,
  updatedAt: T0,
  completedAt: null,
});

const dialogProps = (task: any) => ({
  open: true,
  onOpenChange: () => {},
  task,
  fromBot: null,
  toBot: null,
  allBots: [BOT, PEER],
  showTools: true,
});

test('ACP 派单（task-card + 带 taskId 的 app.acp-tool）只渲染一张工作卡', async () => {
  const entries = [outboundCard('t-acp', '修复卡片'), acpDispatch('t-acp', '修复卡片')];
  const html = await renderUi(list(entries, { showTools: true }));

  assert.equal(countCards(html), 1, '同一 taskId 的派单记录并入工作卡，不再多画一行');
  assert.equal(html.includes('协作任务'), false);
  assert.equal(html.includes('已发消息给'), false);
});

test('同一轮并行两个 ACP 派单：两张卡，编号各自正确', async () => {
  const entries = [
    outboundCard('t-a', '并行 A'),
    outboundCard('t-b', '并行 B'),
    acpDispatch('t-a', '并行 A', 'bot-b'),
    acpDispatch('t-b', '并行 B', 'bot-c'),
  ];
  const layout = buildWorkCardLayout(entries, []);
  assert.deepEqual(
    layout.cards.map((card: any) => card.taskId).sort(),
    ['t-a', 't-b'],
  );
  assert.equal(
    layout.cards.every((card: any) => card.stages.some((stage: any) => stage.kind === 'dispatch')),
    true,
    '每张卡都保留自己的派单阶段',
  );
  const html = await renderUi(list(entries, { showTools: true }));
  assert.equal(countCards(html), 2);
  assert.equal(html.includes('协作任务'), false);
});

test('历史无 taskId 的成功派单不画匿名按钮，开发者视图显示普通工具记录', async () => {
  const legacy = entry({
    kind: 'app.acp-tool',
    role: 'tool',
    toolName: 'assign_task',
    isDispatch: true,
    text: '任务 #t-old 已派给 执行方（「旧任务」）。',
    failed: false,
    toolArgs: { to: PEER.id, title: '旧任务', spec: '旧任务书' },
  });

  const normal = await renderUi(list([legacy], { showTools: false }));
  assert.equal(normal.includes('协作任务'), false);
  assert.equal(normal.includes('已发消息给'), false);
  assert.equal(normal.includes('派发任务'), false);

  const developer = await renderUi(list([legacy], { showTools: true }));
  assert.match(developer, /派发任务/);
  assert.equal(developer.includes('协作任务'), false);
  assert.equal(developer.includes('已发消息给'), false);
});

test('派单失败（无 taskId + failed）仍显示错误卡，即使未开开发者视图', async () => {
  const failed = entry({
    kind: 'app.acp-tool',
    role: 'tool',
    toolName: 'assign_task',
    isDispatch: true,
    text: '未知 Bot「bot-missing」，可用：bot-b',
    failed: true,
    toolArgs: { to: 'bot-missing', title: '失败派单', spec: 'x' },
  });
  const html = await renderUi(list([failed], { showTools: false }));
  assert.match(html, /派发任务/);
  assert.match(html, /失败/);
  assert.equal(html.includes('协作任务'), false);
});

test('handleOpenHandoff 查不到任务：记录回退只展示正文，不编完成状态/耗时/结论', async () => {
  resetStore();
  let controller: any;
  function Probe() {
    controller = useChatAreaController({
      activeBot: BOT,
      allBots: [BOT, PEER],
      conversationId: 'conv-1',
      entries: [],
      liveState: null,
      tasks: [],
      schedules: [],
      onSendMessage: async () => {},
      onResetThread: async () => {},
      snapToBottomForSend: () => {},
      setRunsDialogTarget: () => {},
      runsDialogTarget: null,
    });
    return null;
  }
  await renderUi(h(Probe));

  controller.handleOpenHandoff(entry({ kind: 'app.acp-tool', role: 'tool', text: '原始回执正文\n\n结论：可以合并' }));
  const task = store.get().ui.work;
  assert.equal(task?.id, 'handoff');
  assert.equal(task?.spec, '原始回执正文\n\n结论：可以合并');
  assert.equal(task?.progress, '');

  const html = await renderUi(h(BotHandoffDialog, dialogProps(task)));
  assert.match(html, /原始回执正文/);
  assert.match(html, /结论：可以合并/);
  assert.equal(html.includes('已完成'), false);
  assert.equal(html.includes('耗时'), false);
  assert.equal(html.includes('已顺利交付目标产物'), false);
  assert.equal(html.includes('任务执行结论'), false);
});

test('handleOpenHandoff 没正文时提示找不到任务记录，不显示假结论', async () => {
  resetStore();
  let controller: any;
  function Probe() {
    controller = useChatAreaController({
      activeBot: BOT,
      allBots: [BOT, PEER],
      conversationId: 'conv-1',
      entries: [],
      liveState: null,
      tasks: [],
      schedules: [],
      onSendMessage: async () => {},
      onResetThread: async () => {},
      snapToBottomForSend: () => {},
      setRunsDialogTarget: () => {},
      runsDialogTarget: null,
    });
    return null;
  }
  await renderUi(h(Probe));

  controller.handleOpenHandoff(entry({ kind: 'app.acp-tool', role: 'tool', text: '   ' }));
  const html = await renderUi(h(BotHandoffDialog, dialogProps(store.get().ui.work)));
  assert.match(html, /找不到这项任务的记录/);
  assert.equal(html.includes('已完成'), false);
  assert.equal(html.includes('耗时'), false);
  assert.equal(html.includes('已顺利交付目标产物'), false);
});

test('分身详情读取失败时仍回退到记录正文弹窗', async () => {
  resetStore();
  let controller: any;
  function Probe() {
    controller = useChatAreaController({
      activeBot: BOT,
      allBots: [BOT, PEER],
      conversationId: 'conv-1',
      entries: [],
      liveState: null,
      tasks: [],
      schedules: [],
      onSendMessage: async () => {},
      onResetThread: async () => {},
      snapToBottomForSend: () => {},
      setRunsDialogTarget: () => {},
      runsDialogTarget: null,
    });
    return null;
  }
  await renderUi(h(Probe));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  try {
    controller.handleOpenSubagent('sa1', entry({ kind: 'app.bot-message', role: 'bot-message', text: '分身回执正文' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const task = store.get().ui.work;
    assert.equal(task?.id, 'handoff');
    assert.equal(task?.spec, '分身回执正文');
    const html = await renderUi(h(BotHandoffDialog, dialogProps(task)));
    assert.match(html, /分身回执正文/);
    assert.equal(html.includes('已顺利交付目标产物'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
