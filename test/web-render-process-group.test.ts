import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
const { buildProcessGroupLayout, buildFoldedProcessLayout } = await importWeb<{
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
  buildFoldedProcessLayout: (
    entries: any[],
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number>; thinkingFolded: Set<number> };
}>('lib/processGroup');

const BOT = { id: 'bot-a', name: '豆见' };
const PEER = { id: 'bot-b', name: '助手B' };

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

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

test('连续的 thinking-only 回合与工具调用合并为单个 ProcessStepGroup，不重复画头像气泡', async () => {
  const entries = [
    entry({ role: 'user', text: '帮我查一下日志并修好' }),
    entry({ role: 'assistant', text: '', thinking: '先看看测试报错。' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'FAIL test/a.test.ts', failed: true }),
    entry({ role: 'assistant', text: '', thinking: '再读一下源码。' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'export const x = 1;', failed: false }),
    entry({ role: 'assistant', text: '已经定位并修复好了。' }),
  ];

  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  // 整个中间过程只占 1 个折叠组，不刷出 4 条独立卡片/气泡
  assert.equal(occurrences(html, 'data-process-group=""'), 1);
  assert.match(html, /已完成思考与 2 次操作/);
  assert.match(html, /1 项失败/);
  // Bot 名字标签只出现 1 次（属于最终正文回答），thinking-only 回合不再单独画头像气泡
  assert.equal(occurrences(html, '>豆见<'), 1);
  // 折叠态不渲染具体输出和思考正文
  assert.equal(html.includes('FAIL test/a.test.ts'), false);
  assert.equal(html.includes('先看看测试报错'), false);
  // 最终回答正常渲染
  assert.match(html, /已经定位并修复好了/);
});

test('showTools=false 时只聚合 thinking-only；两者都关时不渲染过程组', () => {
  const entries = [
    entry({ role: 'assistant', text: '', thinking: '思考 1' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok' }),
    entry({ role: 'assistant', text: '', thinking: '思考 2' }),
  ];

  const onlyThinking = buildProcessGroupLayout(entries, new Set(), {
    showThinking: true,
    showTools: false,
  });
  // 关掉工具后那一行不可见，不该把一个过程组切成两行一模一样的摘要
  assert.equal(onlyThinking.anchors.size, 1, '被隐藏的工具是透明的，两段思考合成一组');
  assert.equal(onlyThinking.anchors.get(0).thinkingCount, 2);
  assert.equal(onlyThinking.anchors.get(0).toolCount, 0);
  assert.equal(onlyThinking.hidden.has(2), true);

  const neither = buildProcessGroupLayout(entries, new Set(), {
    showThinking: false,
    showTools: false,
  });
  assert.equal(neither.anchors.size, 0);
});

test('派单工具调用（isDispatch=true）不进过程组，仍走协作横幅', () => {
  const entries = [
    entry({ role: 'assistant', text: '', thinking: '我派给同事处理' }),
    entry({
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'assign_task',
      isDispatch: true,
      text: '已派单',
      to: 'bot-b',
    }),
  ];

  const layout = buildProcessGroupLayout(entries, new Set(), {
    showThinking: true,
    showTools: true,
  });
  assert.equal(layout.anchors.size, 1);
  assert.equal(layout.anchors.get(0).items.length, 1);
  assert.equal(layout.anchors.get(0).items[0].kind, 'thinking');
});

test('LiveBubble 多工具流式时合并为单行摘要，不堆叠多张卡片', async () => {
  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '正在整理结果…',
      tools: [
        { callId: 'c1', name: 'read', status: 'done', output: 'file content' },
        { callId: 'c2', name: 'bash', status: 'running', output: '' },
      ],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.match(html, /终端命令调用 执行中…（已完成 1 项）/);
  assert.equal(html.includes('file content'), false, '折叠态不展开工具输出');
});

const ON = { showThinking: true, showTools: true };

test('边界：用户消息、有正文的回复、带附件/报错的回合会切开过程组且自身不进组', () => {
  const entries = [
    entry({ role: 'assistant', text: '', thinking: 'a' }),
    entry({ role: 'user', text: '继续' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'x' }),
    entry({ role: 'assistant', text: '中间说一句' , thinking: 'b' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'y' }),
    entry({ role: 'assistant', text: '', thinking: 'c', error: '模型报错' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'z' }),
    entry({ role: 'assistant', text: '', thinking: 'd', attachments: [{ name: 'a.png' }] }),
  ];
  const layout = buildProcessGroupLayout(entries, new Set(), ON);
  assert.deepEqual([...layout.anchors.keys()], [0, 2, 4, 6]);
  for (const g of layout.anchors.values()) assert.equal(g.items.length, 1);
  assert.equal(layout.hidden.size, 0);
});

test('只发工具调用、没有正文也没有思考的 assistant 回合不打断过程组', () => {
  const entries = [
    entry({ role: 'assistant', text: '' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '1' }),
    entry({ role: 'assistant', text: '' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '2', failed: true }),
    entry({ role: 'assistant', text: '' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: '3' }),
  ];
  const layout = buildProcessGroupLayout(entries, new Set(), ON);
  assert.equal(layout.anchors.size, 1);
  const g = layout.anchors.get(1);
  assert.equal(g.toolCount, 3);
  assert.equal(g.failedCount, 1);
  assert.deepEqual([...layout.hidden].sort((a: number, b: number) => a - b), [3, 5]);
});

test('showThinking=false：纯思考回合透明，工具照样聚成一组；思考正文不出现在组里', () => {
  const entries = [
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '1' }),
    entry({ role: 'assistant', text: '', thinking: '不该出现' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '2' }),
  ];
  const layout = buildProcessGroupLayout(entries, new Set(), { showThinking: false, showTools: true });
  assert.equal(layout.anchors.size, 1);
  const g = layout.anchors.get(0);
  assert.equal(g.thinkingCount, 0);
  assert.equal(g.toolCount, 2);
});

test('屏障行（工作卡 / 定时汇报占用的下标）不进组且切开过程组', () => {
  const entries = [
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '1' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '2' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '3' }),
  ];
  const layout = buildProcessGroupLayout(entries, new Set([1]), ON);
  assert.deepEqual([...layout.anchors.keys()], [0, 2]);
  assert.equal(layout.hidden.has(1), false, '屏障行由它自己的布局决定画不画');
});

test('时间线：派单横幅和工作卡照常渲染，过程组里只有普通工具', async () => {
  const entries = [
    entry({ role: 'user', text: '让同事做' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok' }),
    entry({
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'assign_task',
      isDispatch: true,
      text: '已派单',
      to: 'bot-b',
      taskId: 't1',
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'ok2' }),
    entry({ role: 'assistant', text: '已经交给助手B了。' }),
  ];
  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.equal(occurrences(html, 'data-process-group=""'), 2, '派单那一行把两次普通工具切成两组');
  assert.match(html, /已经交给助手B了/);
});

test('LiveBubble：顺序轮里还没开始的调用显示「等待中」，不算已完成', async () => {
  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '',
      tools: [
        { callId: 'c1', name: 'read', status: 'done', output: 'x' },
        { callId: 'c2', name: 'bash', status: 'pending' },
      ],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.match(html, /等待执行 1 项（已完成 1 项）/);
  assert.equal(/已执行 2 项操作/.test(html), false);
});

test('LiveBubble：showTools=false 不画工具摘要', async () => {
  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '正文',
      tools: [{ callId: 'c1', name: 'bash', status: 'running' }],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.equal(html.includes('执行中'), false);
});

test('过程组紧跟带思考与正文的回复时，末轮思考收进过程组，不再另画已完成深度思考', async () => {
  const entries = [
    entry({ role: 'user', text: '帮忙看下' }),
    entry({ role: 'assistant', text: '', thinking: '先查一下' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'remote_bash', text: 'ok' }),
    entry({ role: 'assistant', text: '已合，master 97fedfe。', thinking: '最后整理结论' }),
  ];
  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.equal(occurrences(html, 'data-process-group=""'), 1);
  assert.match(html, /已完成思考与 1 次操作/);
  assert.equal(html.includes('已完成深度思考'), false, '末轮思考应折叠进上方过程组');
  assert.match(html, /已合，master 97fedfe/);
});

test('没有前置过程组时，带思考与正文的回复仍正常显示已完成深度思考', async () => {
  const entries = [
    entry({ role: 'user', text: '直接回答' }),
    entry({ role: 'assistant', text: '这是答案。', thinking: '单独思考' }),
  ];
  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.equal(occurrences(html, 'data-process-group=""'), 0);
  assert.match(html, /已完成深度思考/);
  assert.match(html, /这是答案/);
});

test('buildFoldedProcessLayout：把紧跟过程组的末轮思考收进上一组并标记 thinkingFolded', () => {
  const entries = [
    entry({ role: 'assistant', text: '', thinking: '先看状态' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok' }),
    entry({ role: 'assistant', text: '完成', thinking: '总结一下' }),
  ];
  const layout = buildFoldedProcessLayout(entries, ON);
  assert.equal(layout.anchors.size, 1);
  assert.equal(layout.hidden.has(1), true);
  assert.equal(layout.thinkingFolded.has(2), true);
  const group = layout.anchors.get(0);
  assert.equal(group.thinkingCount, 2);
  assert.equal(group.toolCount, 1);
  assert.equal(group.items.at(-1).text, '总结一下');
});

test('新话题只有 divider（无可见消息）时，ChatMessageList 显示空态而不是全屏空白', async () => {
  const html = await renderUi(
    h(ChatMessageList, {
      entries: [entry({ kind: 'pi.reset', role: 'divider', text: '新话题' })],
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.match(html, /向 豆见 发起对话/);
});
