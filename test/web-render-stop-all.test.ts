/**
 * 「全部停止」弹窗的正文（W-e / G-23 + G-25 的界面一半，07-spec-web-batch2 §1）。
 *
 * 口径唯一来源是 `docs/archive/refactor/07-web-copy.md` §5.2「全部停止」那一行：三句话、按 Bot 和数量聚合、
 * **人名不出现内部 id**。这里用 `renderUi` 断言真渲染出来的 HTML，而不是只看字符串拼接——G-23 的原始 bug
 * 就是「组件把 `botId` 当名字用」，拼出来的字符串对、渲染出来是 id。
 *
 * 弹窗原本在 `useEffect` 里拉 `/stop-all/preview`；`renderUi` 不跑 effect，所以用受控 prop `preview` 喂固定夹具
 * （与 `WorkCard` 的 `expanded` 同一套做法，见 `helpers/web.ts`）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

// Radix 的 Portal 在服务端渲染 null，必须在 import 弹窗之前换成直通组件（G-20）。
installSsrDialogPortal();

const { StopAllDialog } = await importWeb<{ StopAllDialog: any }>('features/chat/StopAllDialog');

const ME = { id: 'bot-arch', name: '架构师' };
const DEV = { id: 'bot-dev', name: '开发' };
const QA = { id: 'bot-qa', name: '测试' };
const NAMES: Record<string, string> = { [DEV.id]: DEV.name, [QA.id]: QA.name };

const task = (id: string, toBotId: string, status = 'running') => ({
  id,
  title: `工单 ${id}`,
  status,
  toBotId,
  notStarted: false,
});

const subagent = (id: string) => ({
  id,
  title: `后台 ${id}`,
  status: 'running' as const,
  parentConversationId: 'conv-dm',
});

const preview = (over: Record<string, unknown> = {}) => ({
  botId: ME.id,
  conversationId: 'conv-dm',
  turn: false,
  willStop: { tasks: [] as unknown[], subagents: [] as unknown[] },
  kept: { routines: [] as unknown[], inbound: [] as unknown[] },
  queuedUserMessages: 0,
  truncated: false,
  ...over,
});

const render = (over: Record<string, unknown> = {}): Promise<string> =>
  renderUi(
    h(StopAllDialog, {
      open: true,
      onOpenChange: () => {},
      botId: ME.id,
      botName: ME.name,
      botNameById: (id: string) => NAMES[id],
      conversationId: 'conv-dm',
      preview: preview(),
      ...over,
    }),
  );

test('the §5.2 example: turn + 2 tasks (one to 开发) + 1 subagent + 1 inbound, in three sentences', async () => {
  const html = await render({
    preview: preview({
      turn: true,
      willStop: {
        tasks: [task('t-1', DEV.id), task('t-2', ME.id)],
        subagents: [subagent('sa-1')],
      },
      kept: {
        routines: [{ id: 's-1', runId: 'sr-1', title: '早间简报', nextRunAt: null }],
        inbound: [{ id: 't-in', title: '别人派的活', fromBotId: 'bot-xxxx', status: 'running' }],
      },
    }),
  });

  assert.ok(html.includes('会停止：这一轮回答、2 个任务（含交给 开发 的 1 个）、1 个后台任务。'), html);
  assert.ok(html.includes('不会停：定时任务；别人派给 架构师 的 1 个任务（可以单独停）。'), html);
  assert.ok(html.includes('排队中的消息会保留。'), html);
  // G-23：派活方的内部 id 一个都不许出现，名字只用人看得懂的那个。
  assert.equal(html.includes('bot-xxxx'), false, 'the inbound row never shows a bot id');
  assert.equal(html.includes(ME.id), false, 'not even the bot\'s own id');
});

test('no inbound → the second sentence stays at 定时任务 只', async () => {
  const html = await render({
    preview: preview({ turn: true, willStop: { tasks: [task('t-1', DEV.id)], subagents: [] } }),
  });
  assert.ok(html.includes('不会停：定时任务。'), html);
  assert.equal(html.includes('别人派给'), false);
});

test('tasks all dispatched to this bot itself → no 「含交给」', async () => {
  const html = await render({
    preview: preview({ willStop: { tasks: [task('t-1', ME.id), task('t-2', ME.id)], subagents: [] } }),
  });
  assert.ok(html.includes('会停止：2 个任务。'), html);
  assert.equal(html.includes('含交给'), false);
});

test('two peer bots aggregate into one 「含交给 A 的 n 个、B 的 m 个」', async () => {
  const html = await render({
    preview: preview({
      willStop: { tasks: [task('t-1', DEV.id), task('t-2', QA.id), task('t-3', ME.id)], subagents: [] },
    }),
  });
  assert.ok(html.includes('会停止：3 个任务（含交给 开发 的 1 个、测试 的 1 个）。'), html);
});

test('a bot that cannot be resolved is called 另一个 Bot, never its id', async () => {
  const html = await render({
    preview: preview({ willStop: { tasks: [task('t-1', 'bot-unknown')], subagents: [] } }),
  });
  assert.ok(html.includes('会停止：1 个任务（含交给 另一个 Bot 的 1 个）。'), html);
  assert.equal(html.includes('bot-unknown'), false);
});

test('a running round with no work orders says 这一轮回答 and never 「0 个任务」', async () => {
  const html = await render({ preview: preview({ turn: true }) });
  assert.ok(html.includes('会停止：这一轮回答。'), html);
  assert.equal(html.includes('0 个任务'), false);
  assert.equal(html.includes('0 个后台任务'), false);
  // 第三句是固定的，与 queue 里有没有消息无关（07-web-copy §5.2）。
  assert.ok(html.includes('排队中的消息会保留。'), html);
});

test('nothing at all keeps the 现在没有在跑的工作 sentence', async () => {
  const html = await render();
  assert.ok(html.includes('现在没有在跑的工作。'), html);
  assert.equal(html.includes('会停止：'), false);
});

test('a truncated preview keeps its own warning line', async () => {
  const html = await render({ preview: preview({ turn: true, truncated: true }) });
  assert.ok(html.includes('会停止：这一轮回答。'), html);
  assert.ok(html.includes('还有未列出的工作，停完请再点一次。'), html);
});

/**
 * 按钮上那个数字（G-24）：弹窗文案对了也不够，用户先看到的是入口按钮。
 *
 * `ChatArea` 直接 SSR：它的 `localStorage` 读取有 `try/catch`、`window` 有 `typeof` 守卫，弹窗都是 `open` 条件挂载。
 */
const boardTask = (over: Record<string, unknown>) => ({
  id: 't',
  title: '工单',
  spec: '',
  priority: 'normal',
  status: 'running',
  fromBotId: ME.id,
  fromConversationId: 'conv-dm',
  toBotId: DEV.id,
  conversationId: 'conv-peer-dm',
  taskConversationId: 'conv-task',
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: 0,
  updatedAt: 0,
  completedAt: null,
  ...over,
});

const renderChatArea = (over: Record<string, unknown> = {}): Promise<string> => {
  const bot = { id: ME.id, name: ME.name, model: { provider: 'nope', modelId: 'nope' } };
  return chatAreaModule.then((module) =>
    renderUi(
      h(module.ChatArea, {
        activeBot: bot,
        allBots: [bot, { id: DEV.id, name: DEV.name }],
        availableModels: [],
        entries: [],
        liveState: { conversationId: 'conv-dm', running: false, partial: '', tools: [] },
        tasks: [],
        onSendMessage: async () => {},
        onResetThread: async () => {},
        onSelectBot: () => {},
        onUpdateBot: async () => {},
        ...over,
      }),
    ),
  );
};
const chatAreaModule = importWeb<{ ChatArea: any }>('features/chat/ChatArea');

/** 工具栏那颗按钮（带 `aria-label="全部停止"`），没渲染就是 `null`。 */
const stopAllButton = (html: string): string | null => {
  const match = html.match(/<button[^>]*aria-label="全部停止"[\s\S]*?<\/button>/);
  return match ? match[0] : null;
};

test('the toolbar button counts only what the stop will stop: 1 own + 1 inbound is 1 (G-24)', async () => {
  const rows = [
    boardTask({ id: 't-own', toBotId: DEV.id, fromConversationId: 'conv-dm', taskConversationId: 'conv-task-own' }),
    boardTask({
      id: 't-inbound',
      toBotId: ME.id,
      fromConversationId: 'conv-peer-dm',
      conversationId: 'conv-dm',
      taskConversationId: undefined,
    }),
  ];

  const button = stopAllButton(await renderChatArea({ tasks: rows }));
  assert.ok(button, 'the button is there when there is work');
  assert.match(button!, />1<\/span>/, `button=${button}`);
  assert.equal(button!.includes('>2<'), false, 'inbound is not counted');

  const withTurn = stopAllButton(await renderChatArea({ tasks: rows, liveState: { conversationId: 'conv-dm', running: true, partial: '', tools: [] } }));
  assert.match(withTurn!, />2<\/span>/, `button=${withTurn}`);

  const idle = await renderChatArea({ tasks: [], liveState: { conversationId: 'conv-dm', running: false, partial: '', tools: [] } });
  assert.equal(stopAllButton(idle), null, '停完变 0 时按钮整个不出现');
});
