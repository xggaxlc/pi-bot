import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatArea } = await importWeb<{ ChatArea: any }>('features/chat/ChatArea');
const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { resolveTrailingLiveTurn } = await importWeb<{
  resolveTrailingLiveTurn: (params: {
    entries: any[];
    tasks: any[];
    showThinking: boolean;
    showTools: boolean;
  }) => { trailingProcessGroup: any | null; hideHeader: boolean };
}>('features/chat/ChatEntryRow');
const { alignSendFileEntries, buildProcessGroupLayout, buildFoldedProcessLayout, mergeLiveProcessGroup } = await importWeb<{
  alignSendFileEntries: (entries: any[]) => any[];
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
  buildFoldedProcessLayout: (
    entries: any[],
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number>; thinkingFolded: Set<number> };
  mergeLiveProcessGroup: (params: {
    trailingGroup?: any | null;
    liveThinking?: string | null;
    liveTools?: any[] | null;
    showThinking: boolean;
    showTools: boolean;
    hasMainContent: boolean;
  }) => any | null;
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

  assert.match(html, /执行本地命令 执行中…（已完成 1 项）/);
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
  assert.match(html.replace(/<[^>]+>/g, ''), /已经交给助手B了/);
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

test('mergeLiveProcessGroup：把已落库尾部过程组与流式思考/工具合并为单组，并按开关过滤', () => {
  const trailingGroup = {
    id: 'g1',
    items: [
      { key: 't1', kind: 'thinking', text: '先查一下' },
      { key: 'tool1', kind: 'tool', toolName: 'read', text: 'file1', failed: false },
    ],
    thinkingCount: 1,
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['读取文件'],
  };

  const merged = mergeLiveProcessGroup({
    trailingGroup,
    liveThinking: '继续思考',
    liveTools: [
      { callId: 'c2', name: 'bash', status: 'running', output: 'running...' },
      { callId: 'c3', name: 'write', status: 'pending' },
    ],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });

  assert.ok(merged);
  assert.equal(merged.items.length, 5);
  assert.equal(merged.thinkingCount, 2);
  assert.equal(merged.toolCount, 3);
  assert.equal(merged.live, true);
  assert.equal(merged.items[2].status, 'done', '工具已开始执行时，该轮思考标记为 done');
  assert.equal(merged.items[3].status, 'running');
  assert.equal(merged.items[4].status, 'pending');

  // 仅流式思考（无工具、无正文）时，thinking 状态为 running
  const thinkingOnly = mergeLiveProcessGroup({
    trailingGroup: null,
    liveThinking: '正在推理',
    liveTools: [],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });
  assert.equal(thinkingOnly.items.length, 1);
  assert.equal(thinkingOnly.items[0].status, 'running');

  // 开关关闭时不并入对应条目；无任何内容时返回 null
  const hidden = mergeLiveProcessGroup({
    trailingGroup: null,
    liveThinking: '隐藏思考',
    liveTools: [{ callId: 'c1', name: 'bash', status: 'running' }],
    showThinking: false,
    showTools: false,
    hasMainContent: false,
  });
  assert.equal(hidden, null);
});

test('resolveTrailingLiveTurn：正确识别尾部过程组与是否已有回合头', () => {
  // 1) 回合以过程组开头：抽出过程组，且由 LiveBubble 承担头像（hideHeader=false）
  const case1 = resolveTrailingLiveTurn({
    entries: [
      entry({ role: 'user', text: '帮我查一下' }),
      entry({ role: 'assistant', text: '', thinking: '先看看' }),
      entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok' }),
    ],
    tasks: [],
    showThinking: true,
    showTools: true,
  });
  assert.ok(case1.trailingProcessGroup);
  assert.equal(case1.trailingProcessGroup.items.length, 2);
  assert.equal(case1.hideHeader, false);

  // 2) 前面已经有正文气泡：抽出尾部过程组，但隐藏重复头像（hideHeader=true）
  const case2 = resolveTrailingLiveTurn({
    entries: [
      entry({ role: 'user', text: '帮我查一下' }),
      entry({ role: 'assistant', text: '我先去查下日志。' }),
      entry({ role: 'assistant', text: '', thinking: '看看报错' }),
      entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: 'err' }),
    ],
    tasks: [],
    showThinking: true,
    showTools: true,
  });
  assert.ok(case2.trailingProcessGroup);
  assert.equal(case2.hideHeader, true);

  // 3) 末尾是可见正文气泡：无尾部过程组，hideHeader=true
  const case3 = resolveTrailingLiveTurn({
    entries: [
      entry({ role: 'user', text: 'hi' }),
      entry({ role: 'assistant', text: '你好' }),
    ],
    tasks: [],
    showThinking: true,
    showTools: true,
  });
  assert.equal(case3.trailingProcessGroup, null);
  assert.equal(case3.hideHeader, true);
});

test('ProcessStepGroup 展开态同时展示已完成项与进行中/等待中实时项及其输出', async () => {
  const group = mergeLiveProcessGroup({
    trailingGroup: {
      id: 'g1',
      items: [
        { key: 't1', kind: 'thinking', text: '已完成思考内容' },
        { key: 'tool1', kind: 'tool', toolName: 'read', text: 'done output', failed: false },
      ],
      thinkingCount: 1,
      toolCount: 1,
      failedCount: 0,
      toolLabels: ['读取文件'],
    },
    liveThinking: '实时思考内容',
    liveTools: [
      { callId: 'c2', name: 'bash', status: 'running', output: 'live stdout' },
      { callId: 'c3', name: 'write', status: 'pending' },
    ],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });

  const collapsedHtml = await renderUi(
    h(ProcessStepGroup, {
      group,
      turnHeader: { activeBot: BOT, streaming: true },
    }),
  );
  assert.match(collapsedHtml, /正在思考与执行操作（已完成 1 次，进行中 2 项）…/);
  assert.match(collapsedHtml, /处理中/);
  assert.equal(collapsedHtml.includes('输出中'), false);

  const expandedHtml = await renderUi(
    h(ProcessStepGroup, {
      group,
      defaultOpen: true,
      turnHeader: { activeBot: BOT, streaming: true },
    }),
  );
  assert.match(expandedHtml, /完成/);
  assert.match(expandedHtml, /执行中/);
  assert.match(expandedHtml, /等待中/);
  assert.match(expandedHtml, /读取文件/);
  assert.match(expandedHtml, /执行本地命令/);
  assert.match(expandedHtml, /写入文件/);
});

test('ChatArea：流式进行中时，已落库过程组与实时思考/工具统一收进单个 ProcessStepGroup，下面无重复块或空框', async () => {
  const entries = [
    entry({ role: 'user', text: '检查一下仓库' }),
    entry({ role: 'assistant', text: '', thinking: '先列出目录' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'list_dir', text: 'src/\ntest/' }),
  ];

  const html = await renderUi(
    h(ChatArea, {
      activeBot: { ...BOT, model: { provider: 'fake', modelId: 'm1' } },
      allBots: [{ ...BOT, model: { provider: 'fake', modelId: 'm1' } }, PEER],
      availableModels: [],
      entries,
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: '',
        partialThinking: '接下来跑测试',
        tools: [{ callId: 'c-live', name: 'bash', status: 'running', output: 'running tests' }],
        compactions: [],
        compactionFailure: null,
      },
      tasks: [],
      showThinking: true,
      showTools: true,
      onSendMessage: async () => {},
      onResetThread: async () => {},
      onSelectBot: () => {},
      onUpdateBot: async () => {},
    }),
  );

  // 只有一个统一的过程组，没有上面「已完成…」下面又另起一块工具/思考卡片
  assert.equal(occurrences(html, 'data-process-group=""'), 1);
  assert.equal(html.includes('已完成思考与 1 次操作'), false, '不再把已落库和实时部分拆成两段');
  assert.match(html, /正在思考与执行操作（已完成 1 次，进行中 1 项）…/);
  // Bot 名字在聊天区仅出现一次（没有重复头像行）
  assert.equal(occurrences(html, 'class="font-semibold text-[var(--text-primary)]">豆见<'), 1);
  // partial 为空时，过程组下方不渲染空白回复框或「正在生成回复…」/「处理中…」占位
  assert.equal(html.includes('正在生成回复'), false);
  assert.equal(html.includes('处理中…'), false);
  assert.equal(html.includes('prose'), false);
  assert.match(html, /处理中/);
});

test('ChatArea：流式正文已开始输出时，思考与工具留在上方统一过程组，正文在下方渲染且不重复思考块', async () => {
  const entries = [
    entry({ role: 'user', text: '检查一下仓库' }),
    entry({ role: 'assistant', text: '', thinking: '先列出目录' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'list_dir', text: 'src/\ntest/' }),
  ];

  const html = await renderUi(
    h(ChatArea, {
      activeBot: { ...BOT, model: { provider: 'fake', modelId: 'm1' } },
      allBots: [{ ...BOT, model: { provider: 'fake', modelId: 'm1' } }, PEER],
      availableModels: [],
      entries,
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: '检查完毕，一切正常。',
        partialThinking: '整理最终结论',
        tools: [],
        compactions: [],
        compactionFailure: null,
      },
      tasks: [],
      showThinking: true,
      showTools: true,
      onSendMessage: async () => {},
      onResetThread: async () => {},
      onSelectBot: () => {},
      onUpdateBot: async () => {},
    }),
  );

  assert.equal(occurrences(html, 'data-process-group=""'), 1);
  assert.match(html, /检查完毕，一切正常/);
  // 思考已折进上方 ProcessStepGroup，下方正文里不重复出现思考卡片
  assert.equal(html.includes('已完成深度思考'), false);
  assert.equal(html.includes('正在深度思考'), false);
  // 头像只出现一次
  assert.equal(occurrences(html, 'class="font-semibold text-[var(--text-primary)]">豆见<'), 1);
});

test('LiveBubble：无正文且有实时思考/工具时，仅渲染单个过程组，下方无空占位框', async () => {
  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '',
      partialThinking: '正在分析问题',
      tools: [],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(html, 'data-process-group=""'), 1);
  assert.match(html, /正在深度思考…/);
  assert.match(html, /处理中/);
  assert.equal(html.includes('处理中…'), false, '已有活跃过程组时下方不再多出「处理中…」占位');
  assert.equal(html.includes('prose'), false, '无正文时不渲染空正文框');
});

test('流式文案统一为「处理中」，不再使用「输出中」/「正在生成回复…」', async () => {
  const rendererWaiting = await renderUi(
    h(MessageRenderer, {
      content: '',
      isStreaming: true,
      showThinking: false,
    }),
  );
  assert.match(rendererWaiting, /处理中…/);
  assert.equal(rendererWaiting.includes('正在生成回复'), false);

  const liveWaiting = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '',
      partialThinking: '',
      tools: [],
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.match(liveWaiting, />处理中</);
  assert.match(liveWaiting, />处理中…</);
  assert.equal(liveWaiting.includes('输出中'), false);
  assert.equal(liveWaiting.includes('正在生成回复'), false);

  for (const rel of [
    'features/chat/LiveBubble.tsx',
    'features/chat/process-step-group/details.tsx',
    'features/chat/process-step-group/group.tsx',
    'features/chat/MessageRenderer.tsx',
  ]) {
    const src = readWebSource(rel);
    assert.equal(src.includes('输出中'), false, `${rel} 不再出现「输出中」`);
    assert.equal(src.includes('正在生成回复'), false, `${rel} 不再出现「正在生成回复」`);
  }
});

test('alignSendFileEntries & ChatMessageList：send_file 与 bot-file(带说明文字) 合并到上方过程组，不再落到正文下方', async () => {
  // 1) 前面已有思考/工具调用：send_file 并入同一过程组，不另起孤立的「发送文件 完成」卡片
  const withPriorTools = [
    entry({ role: 'user', text: '截图看看' }),
    entry({ role: 'assistant', text: '', thinking: '先远程截屏' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'remote_bash', text: 'ok' }),
    entry({
      kind: 'app.bot-file',
      role: 'bot-file',
      text: '这是修复后的桌面截图。',
      attachments: [{ kind: 'image', name: 'desktop.png', url: '/uploads/desktop.png', bytes: 18800 }],
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'send_file', text: '已投递 desktop.png', failed: false }),
  ];

  const htmlMerged = await renderUi(
    h(ChatMessageList, {
      entries: withPriorTools,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(htmlMerged, 'data-process-group=""'), 1, 'send_file 并入上方过程组，只留 1 个过程组');
  assert.match(htmlMerged, /已完成思考与 2 次操作/);
  assert.match(htmlMerged, /发送文件/);
  assert.ok(
    htmlMerged.indexOf('发送文件') < htmlMerged.indexOf('/uploads/desktop.png'),
    '发送文件在图片之前，不再隔着说明文字挂在底部',
  );
  assert.ok(
    htmlMerged.indexOf('/uploads/desktop.png') < htmlMerged.indexOf('这是修复后的桌面截图'),
    '图片紧随过程组之后，说明文字在图下方',
  );

  // 2) 前面没有其它工具，只有 send_file + 带 caption 的图：发送文件直接贴在图片上方
  const standalone = [
    entry({ role: 'user', text: '发我看看' }),
    entry({
      kind: 'app.bot-file',
      role: 'bot-file',
      text: '附件说明正文',
      attachments: [{ kind: 'image', name: 'only.png', url: '/uploads/only.png', bytes: 1024 }],
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'send_file', text: '已投递 only.png', failed: false }),
  ];

  const htmlStandalone = await renderUi(
    h(ChatMessageList, {
      entries: standalone,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(htmlStandalone, 'data-process-group=""'), 1);
  assert.ok(
    htmlStandalone.indexOf('发送文件') < htmlStandalone.indexOf('/uploads/only.png'),
    '单独调用 send_file 时也贴在图片上方',
  );
  assert.ok(
    htmlStandalone.indexOf('/uploads/only.png') < htmlStandalone.indexOf('附件说明正文'),
    '说明文字不会夹在图和发送文件之间',
  );

  // 3) 并行发送多个文件、中间有空 tool-call assistant、以及失败的 send_file 保持原位
  const parallel = [
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'prep' }),
    entry({ role: 'assistant', text: '' }),
    entry({ kind: 'app.bot-file', role: 'bot-file', text: '', attachments: [{ kind: 'image', name: 'a.png', url: '/u/a.png' }] }),
    entry({ kind: 'app.bot-file', role: 'bot-file', text: '', attachments: [{ kind: 'image', name: 'b.png', url: '/u/b.png' }] }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'send_file', text: 'ok a', failed: false }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'send_file', text: 'ok b', failed: false }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'send_file', text: 'denied', failed: true }),
  ];
  const aligned = alignSendFileEntries(parallel);
  assert.deepEqual(
    aligned.map((e: any) => (e.role === 'tool' ? `${e.toolName}:${e.failed ? 'err' : e.text}` : e.role)),
    ['bash:prep', 'assistant', 'send_file:ok a', 'send_file:ok b', 'bot-file', 'bot-file', 'send_file:err'],
  );

  // 4) 流式阶段 resolveTrailingLiveTurn：已落库的 bot-file + send_file 不再被当成尾部过程组
  const liveTurn = resolveTrailingLiveTurn({
    entries: withPriorTools,
    tasks: [],
    showThinking: true,
    showTools: true,
  });
  assert.equal(liveTurn.trailingProcessGroup, null);
  assert.equal(liveTurn.hideHeader, true);
});

test('alignSendFileEntries & ChatMessageList：report_to_user 并入决定卡上方的过程组，不再在卡片下方重画头像', async () => {
  const decisionTurn = [
    entry({ role: 'user', text: '看看桌面怎么黑了' }),
    entry({ role: 'assistant', text: '', thinking: '先排查合成器状态。' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'xfwm4 exited', failed: false }),
    entry({ role: 'assistant', text: '' }),
    entry({
      kind: 'app.work-progress',
      role: 'work-progress',
      workId: 'dm:conv-1',
      progressKind: 'decision',
      text: '要不要做点预防？',
      options: [
        { id: 'o1', label: '启用守护' },
        { id: 'o2', label: '先观察' },
      ],
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'report_to_user', text: '已在这条聊天挂出决定卡', failed: false }),
  ];

  const html = await renderUi(
    h(ChatMessageList, {
      entries: decisionTurn,
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(html, 'data-process-group=""'), 1, 'report_to_user 与 bash 合并进同一个过程组');
  assert.equal(occurrences(html, '>豆见<'), 1, '整轮只有顶部 1 个 Bot 头像，决定卡下方不再重画');
  assert.match(html, /已完成思考与 2 次操作/);
  assert.match(html, /向用户汇报/);
  assert.ok(
    html.indexOf('向用户汇报') < html.indexOf('data-decision-card='),
    '向用户汇报在决定卡上方过程组里，不出现在卡片下方',
  );

  const liveTurn = resolveTrailingLiveTurn({
    entries: decisionTurn,
    tasks: [],
    showThinking: true,
    showTools: true,
  });
  assert.equal(liveTurn.hideHeader, true, '流式重入时识别到已有回合头，不重复画头像');

  // 作用域隔离：主会话里的 report_to_user 不越过分身的 work-progress
  const scoped = [
    entry({ kind: 'app.work-progress', role: 'work-progress', workId: 'sa-1', progressKind: 'progress', text: '分身进展' }),
    entry({ role: 'assistant', text: '' }),
    entry({
      kind: 'app.work-progress',
      role: 'work-progress',
      workId: 'dm:conv-1',
      progressKind: 'decision',
      text: '主会话决定',
      options: [{ id: 'o1', label: '确认' }],
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'report_to_user', text: 'ok', failed: false }),
  ];
  const alignedScoped = alignSendFileEntries(scoped);
  assert.deepEqual(
    alignedScoped.map((e: any) => (e.role === 'tool' ? `tool:${e.toolName}` : `${e.role}:${e.workId ?? ''}`)),
    ['work-progress:sa-1', 'assistant:', 'tool:report_to_user', 'work-progress:dm:conv-1'],
  );

  // 限频合并的 DM report_to_user（没产出新的 work-progress）也不得吸附到分身的 work-progress 前面
  const rateLimitedAfterSubagent = [
    entry({ kind: 'app.work-progress', role: 'work-progress', workId: 'sa-1', progressKind: 'progress', text: '分身进展' }),
    entry({ role: 'assistant', text: '' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'report_to_user', text: '60 秒内已有一条进展', failed: false }),
  ];
  const alignedLimited = alignSendFileEntries(rateLimitedAfterSubagent);
  assert.deepEqual(
    alignedLimited.map((e: any) => (e.role === 'tool' ? `tool:${e.toolName}` : `${e.role}:${e.workId ?? ''}`)),
    ['work-progress:sa-1', 'assistant:', 'tool:report_to_user'],
  );
});

test('hasActiveTurnHeader 与多轮边界：WorkCard 后、showTools=false 首张卡后、以及已回答决定卡后的下一轮均显示 Bot 头像', async () => {
  // 1) Repro A: WorkCard 以带 workId 但无 taskId 的 work-progress 结尾，下一轮 LiveBubble 必须保留 Bot 头像
  const afterWorkCard = [
    entry({ role: 'user', text: '派工单处理下' }),
    entry({ kind: 'app.task-card', role: 'task-card', taskId: 't-1', text: '任务卡' }),
    entry({ kind: 'app.work-progress', role: 'work-progress', workId: 't-1', progressKind: 'progress', text: '已完成' }),
  ];
  assert.equal(
    resolveTrailingLiveTurn({
      entries: afterWorkCard,
      tasks: [],
      showThinking: true,
      showTools: true,
    }).hideHeader,
    false,
    'WorkCard 结束后新起的流式回合不能误隐藏 Bot 头像',
  );

  // 2) Repro B: showTools=false 且无可见前置思考/正文时，工具先发出开放态决定卡 / 凭据卡，流式续写不得丢失头像
  const startWithCardOnly = [
    entry({ role: 'user', text: '帮我操作' }),
    entry({
      kind: 'app.work-progress',
      role: 'work-progress',
      workId: 'dm:conv-1',
      progressKind: 'decision',
      text: '确认继续？',
      options: [{ id: 'o1', label: '继续' }],
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'report_to_user', text: '已挂出决定卡', failed: false }),
  ];
  assert.equal(
    resolveTrailingLiveTurn({
      entries: startWithCardOnly,
      tasks: [],
      showThinking: false,
      showTools: false,
    }).hideHeader,
    false,
    'showTools=false 且卡片上方没有助手消息或过程组时，流式正文必须显示 Bot 头像',
  );

  // 3) 已回答的决定卡代表交互回合结束，用户点选后 Bot 下一轮回复必须恢复独立头像，且流式期亦不隐藏
  const answeredAndResumed = [
    entry({ role: 'user', text: '看看桌面怎么黑了' }),
    entry({ role: 'assistant', text: '我先确认下你要不要顺手加个预防。' }),
    entry({
      kind: 'app.work-progress',
      role: 'work-progress',
      workId: 'dm:conv-1',
      progressKind: 'decision',
      text: '要不要做点预防？',
      options: [
        { id: 'o1', label: '启用守护' },
        { id: 'o2', label: '先观察' },
      ],
      answeredWith: { optionId: 'o2', at: T0 + 60_000 },
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'report_to_user', text: '已挂出决定卡', failed: false }),
  ];
  assert.equal(
    resolveTrailingLiveTurn({
      entries: answeredAndResumed,
      tasks: [],
      showThinking: true,
      showTools: true,
    }).hideHeader,
    false,
    '决定卡已回答后新起的流式回复必须画 Bot 头像',
  );

  const resumedHtml = await renderUi(
    h(ChatMessageList, {
      entries: [
        ...answeredAndResumed,
        entry({ role: 'assistant', text: '好的，先不动只观察，桌面合成器已经恢复。' }),
      ],
      activeBot: BOT,
      allBots: [BOT, PEER],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );
  assert.equal(occurrences(resumedHtml, '>豆见<'), 2, '已回答决定卡前后的两轮助手发言各有独立 Bot 头像');
});
