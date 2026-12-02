import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');
const { HandoffOutcomeCards } = await importWeb<{ HandoffOutcomeCards: any }>(
  'features/chat/handoff/HandoffOutcomeCards',
);
const { HandoffInstructionBar } = await importWeb<{ HandoffInstructionBar: any }>(
  'features/chat/handoff/HandoffInstructionBar',
);
const { HandoffTimeline } = await importWeb<{ HandoffTimeline: any }>('features/chat/handoff/HandoffTimeline');
const { resolveExecutorDisplayBot } = await importWeb<{
  resolveExecutorDisplayBot: (executorBot: any, executorName: string, subagent: boolean) => any;
}>('features/chat/handoff/handoffDescribe');
const { buildHandoffTimelineView, hasCompletedResultInTimeline } = await importWeb<{
  buildHandoffTimelineView: (
    rows: readonly { entry: any; roundStart: boolean }[],
    options: { showThinking: boolean; showTools: boolean; liveRunning?: boolean },
  ) => {
    items: Array<{ processGroup?: unknown; thinkingFolded: boolean; showTurnHeader: boolean; hideHeader: boolean }>;
    hidden: Set<number>;
    trailingAnchorIndex: number | null;
    trailingProcessGroup: { steps: unknown[] } | null;
    liveHideHeader: boolean;
  };
  hasCompletedResultInTimeline: (
    timeline: { rows: readonly { entry: any; roundStart: boolean }[]; roundStartId: string | null },
    task: { status?: string; result?: string | null },
  ) => boolean;
}>('lib/taskExecutionView');

const bossBot = {
  id: 'bot-boss',
  name: '豆见',
  icon: 'compass',
  color: 'indigo',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};

const workerBot = {
  id: 'bot-worker',
  name: '平台维护',
  icon: 'code',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};

let seq = 0;
function makeEntry(over: Record<string, unknown> = {}): any {
  seq += 1;
  return {
    id: `entry-${seq}`,
    conversationId: 'conv-worker',
    kind: 'app.chat',
    role: 'assistant',
    text: '',
    ts: 1_700_000_000_000 + seq * 1000,
    seq,
    ...over,
  };
}

function makeTask(over: Record<string, unknown> = {}): any {
  const now = 1_700_000_000_000;
  return {
    id: 'task-1',
    title: 'Review #593',
    spec: '请帮我做只读 Review',
    priority: 'normal',
    status: 'completed',
    fromBotId: bossBot.id,
    fromConversationId: 'conv-boss',
    toBotId: workerBot.id,
    conversationId: 'conv-worker',
    taskConversationId: 'conv-worker',
    runtimeTaskId: null,
    depth: 1,
    progress: '已完成',
    result: 'Review 完成，无阻塞。',
    error: '',
    createdAt: now,
    startedAt: now + 1000,
    updatedAt: now + 11000,
    completedAt: now + 11000,
    ...over,
  };
}

test('hasCompletedResultInTimeline 与 HandoffOutcomeCards：时间线已有结论时不重复渲染绿色结论卡', async () => {
  const opener = makeEntry({
    kind: 'app.bot-message',
    role: 'bot-message',
    direction: 'request',
    text: '请开始 Review',
  });
  const reply = makeEntry({ role: 'assistant', text: 'Review 完成，无阻塞。' });
  const rows = [
    { entry: opener, roundStart: true },
    { entry: reply, roundStart: false },
  ];

  assert.equal(
    hasCompletedResultInTimeline({ rows, roundStartId: opener.id }, { status: 'completed', result: 'Review 完成，无阻塞。' }),
    true,
  );
  assert.equal(
    hasCompletedResultInTimeline({ rows, roundStartId: opener.id }, { status: 'running', result: 'Review 完成，无阻塞。' }),
    false,
  );
  assert.equal(
    hasCompletedResultInTimeline({ rows: [], roundStartId: null }, { status: 'completed', result: 'Review 完成，无阻塞。' }),
    false,
  );

  const compactHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(HandoffOutcomeCards, {
        current: makeTask(),
        allBots: [bossBot, workerBot],
        resultInTimeline: true,
        subagent: true,
      }),
    ),
  );
  assert.match(compactHtml, /data-handoff-completed-bar/);
  assert.match(compactHtml, /本轮已完成/);
  assert.equal(compactHtml.includes('任务执行结论'), false);
  assert.equal(compactHtml.includes('Review 完成，无阻塞。'), false);

  const fallbackHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(HandoffOutcomeCards, {
        current: makeTask(),
        allBots: [bossBot, workerBot],
        resultInTimeline: false,
        subagent: false,
      }),
    ),
  );
  assert.equal(fallbackHtml.includes('data-handoff-completed-bar'), false);
  assert.match(fallbackHtml, /任务执行结论/);
  assert.match(fallbackHtml, /Review 完成，无阻塞。/);
});

test('HandoffInstructionBar 与 BotHandoffDialog：终态后用只读底栏替代禁用输入框，并支持回到主对话', async () => {
  const textareaRef = { current: null };

  const terminalSubagentHtml = await renderUi(
    h(HandoffInstructionBar, {
      subagent: true,
      isActive: false,
      sending: false,
      cancelling: false,
      instructionText: '',
      actionError: null,
      parentBotName: '豆见',
      onBackToParent: () => {},
      textareaRef,
      onInstructionChange: () => {},
      onKeyDown: () => {},
      onSend: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(terminalSubagentHtml, /data-handoff-terminal-footer/);
  assert.match(terminalSubagentHtml, /本轮已结束/);
  assert.match(terminalSubagentHtml, /如需继续请在主对话让 豆见 接着处理/);
  assert.match(terminalSubagentHtml, /回到主对话/);
  assert.equal(terminalSubagentHtml.includes('<textarea'), false);

  const terminalTaskHtml = await renderUi(
    h(HandoffInstructionBar, {
      subagent: false,
      isActive: false,
      sending: false,
      cancelling: false,
      instructionText: '',
      actionError: null,
      parentBotName: '豆见',
      textareaRef,
      onInstructionChange: () => {},
      onKeyDown: () => {},
      onSend: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(terminalTaskHtml, /data-handoff-terminal-footer/);
  assert.match(terminalTaskHtml, /任务已完结/);
  assert.match(terminalTaskHtml, /如需继续请回到与 豆见 的主对话处理/);
  assert.equal(terminalTaskHtml.includes('<textarea'), false);

  const dialogHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(BotHandoffDialog, {
        open: true,
        onOpenChange: () => {},
        task: makeTask({ id: 'sa-terminal-1' }),
        fromBot: bossBot,
        toBot: workerBot,
        allBots: [bossBot, workerBot],
        onOpenBot: () => {},
      }),
    ),
  );
  assert.match(dialogHtml, /data-handoff-terminal-footer/);
  assert.match(dialogHtml, /回到主对话/);
  assert.equal(dialogHtml.includes('<textarea'), false);
});

test('buildHandoffTimelineView 与 HandoffTimeline：合并回合头像、区隔用户与委派 Bot 插话、提取运行中末尾过程组', async () => {
  const opener = makeEntry({
    kind: 'app.bot-message',
    role: 'bot-message',
    direction: 'request',
    text: '请查一下生产日志',
  });
  const thinking = makeEntry({ role: 'assistant', thinking: '先检查进程与端口' });
  const toolStep = makeEntry({
    role: 'tool',
    toolName: 'bash',
    toolArgs: { cmd: 'ls' },
    text: 'ok',
  });
  const answer = makeEntry({ role: 'assistant', text: '日志已核对完成。' });
  const userInterject = makeEntry({ kind: 'app.chat', role: 'user', text: '顺便看下磁盘空间' });
  const answerAfterUser = makeEntry({ role: 'assistant', text: '磁盘剩余 40%。' });

  const completedRows = [opener, thinking, toolStep, answer, userInterject, answerAfterUser].map((entry, idx) => ({
    entry,
    roundStart: idx === 0,
  }));

  const completedView = buildHandoffTimelineView(completedRows, {
    showThinking: true,
    showTools: true,
    liveRunning: false,
  });
  assert.equal(completedView.trailingProcessGroup, null);
  const firstAnchorIdx = completedView.items.findIndex((item) => Boolean(item.processGroup));
  assert.ok(firstAnchorIdx >= 1, '存在折叠后的过程组锚点');
  assert.equal(completedView.items[firstAnchorIdx]!.showTurnHeader, true, '首个过程组自带助手头像头部');
  assert.equal(completedView.items[3]!.hideHeader, true, '同回合后续正文隐藏重复头像头部');
  assert.equal(completedView.items[5]!.hideHeader, false, '用户插话打断后，下一轮助手回复重新展示头部');

  const html = await renderUi(
    h(
      TooltipProvider,
      null,
      h(HandoffTimeline, {
        rows: completedRows,
        showThinking: true,
        showTools: true,
        subagent: true,
        executorBot: workerBot,
        executorName: workerBot.name,
        delegatorName: bossBot.name,
        timelineView: completedView,
        allBots: [bossBot, workerBot],
      }),
    ),
  );
  assert.match(html, /平台维护 · 分身/, '分身时间线展示「<Bot名> · 分身」而不是「执行阶段产出」');
  assert.equal(html.includes('执行阶段产出'), false);
  assert.match(html, /豆见/, '委派方消息展示真实上级 Bot 名称');
  assert.equal(html.includes('委派方'), false);
  assert.match(html, /你/, '人工插话渲染为「你」');
  // title attribute + visible header span both carry the display name across 2 turns
  assert.ok((html.match(/<span[^>]*>平台维护 · 分身<\/span>/g)?.length ?? 0) === 2, '两轮助手各展示一次头部（中间被用户插话隔开）');

  // 流式运行中：末尾未收束的过程组应交给 LiveBubble 接管，从静态 HandoffTimeline 里跳过
  const runningThinking = makeEntry({ role: 'assistant', thinking: 'LIVE_ONLY_THINKING 正在执行第二轮命令' });
  const liveRows = [...completedRows, { entry: runningThinking, roundStart: false }];
  const liveView = buildHandoffTimelineView(liveRows, {
    showThinking: true,
    showTools: true,
    liveRunning: true,
  });
  assert.ok(liveView.trailingProcessGroup, 'liveRunning=true 时提取末尾过程组');
  assert.equal(liveView.trailingAnchorIndex, liveRows.length - 1);

  const liveTimelineHtml = await renderUi(
    h(
      TooltipProvider,
      null,
      h(HandoffTimeline, {
        rows: liveRows,
        showThinking: true,
        showTools: true,
        subagent: true,
        executorBot: workerBot,
        executorName: workerBot.name,
        delegatorName: bossBot.name,
        timelineView: liveView,
        allBots: [bossBot, workerBot],
      }),
    ),
  );
  assert.equal(liveTimelineHtml.includes('LIVE_ONLY_THINKING'), false, '末尾过程组已移交 LiveBubble，不在静态时间线重复输出');

  // resolveExecutorDisplayBot: 分身加后缀，派单不加
  assert.equal(resolveExecutorDisplayBot(workerBot, '平台维护', true).name, '平台维护 · 分身');
  assert.equal(resolveExecutorDisplayBot(workerBot, '平台维护', false).name, '平台维护');
});
