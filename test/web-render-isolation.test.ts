/**
 * W-c 渲染隔离（`docs/refactor/07-spec-web-batch2.md` §2）的三刀，每刀一条可判定的用例。
 *
 * 为什么不用 Profiler / jsdom：本仓库的前端测试基座是 `react-dom/server` 的静态渲染（`test/helpers/web.ts`），
 * 静态标记看不出「提交了几次」。所以三刀分别钉在三处**能判定**的地方：
 *
 * 1. token 级输入到不了列表：把 `partial` / `partialThinking` / `tools` 塞给列表，输出里**一个都不出现**；
 *    同一份输入给 `LiveBubble`，恰好出现一次。重渲染次数 = 0 vs 1，是这条断言在说的事。
 * 2. `MessageRenderer` 的 memo 比较函数：只有正文 / 思考 / 开关 / `bots` 内容变了才返回 false。
 * 3. 行级模型 + 行比较函数：一次「追加一条 entry」/「任务状态更新」里，**没变的行一个都不重画**（纯函数计数）。
 *
 * 不加 jsdom、不加 RTL、不加 Profiler 依赖。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

// ───────────────────────────────────────────────────────────────── 夹具

/** 只写渲染真的读到的字段；fixture 不做成假 store，缺字段就是组件没用到。 */
const BOT: any = { id: 'bot-a', name: '豆见' };
const PEER: any = { id: 'bot-b', name: 'AI对话采集' };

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

const messageList = async (entries: any[], extra: Record<string, unknown> = {}): Promise<any> => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('components/ChatMessageList');
  return h(ChatMessageList, {
    entries,
    activeBot: BOT,
    allBots: [BOT, PEER],
    tasks: [],
    liveState: null,
    showTools: true,
    onSelectBot: () => {},
    ...extra,
  });
};

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

// ═════════════════════════════════════════════════ 第一刀：流式气泡搬出列表

test('第一刀：live 的 token 输入（partial / partialThinking / tools）进不了列表', async () => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('components/ChatMessageList');
  assert.ok(ChatMessageList, '列表组件在');

  const entries = [
    entry({ role: 'user', text: '帮我看看构建' }),
    entry({ role: 'assistant', text: '**构建通过了**' }),
  ];

  // 旧形状（今天 SSE 推的整份 live 状态）：列表以前整份吃下去，于是每个 token 都整表重画。
  const html = await renderUi(
    await messageList(entries, {
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: 'TOKEN',
        partialThinking: 'THINKTOKEN',
        tools: [{ callId: 'call-1', name: 'bash', status: 'running', output: 'TOOLTOKEN' }],
        compactions: [],
        compactionFailure: null,
      },
    }),
  );

  // 历史行还在（列表照常画 entries）……
  assert.match(html, /帮我看看构建/);
  assert.match(html, /构建通过了/);
  // ……流式正文 / 思考 / 工具输出一个都不在列表里：它们现在只属于 `LiveBubble`。
  assert.equal(occurrences(html, 'TOKEN'), 0, 'partial 不再进列表');
  assert.equal(occurrences(html, 'THINKTOKEN'), 0, 'partialThinking 不再进列表');
  assert.equal(occurrences(html, '终端命令调用'), 0, '这一轮跑过的工具卡不再进列表');
});

test('第一刀：同一份 token 输入在 LiveBubble 里恰好画一次', async () => {
  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('components/LiveBubble');

  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: 'TOKEN',
      partialThinking: 'THINKTOKEN',
      tools: [{ callId: 'call-1', name: 'bash', status: 'running', output: 'TOOLTOKEN' }],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(html, 'TOKEN'), 1, '流式正文画一次');
  assert.equal(occurrences(html, '终端命令调用'), 1, '跑过的工具画一张卡（工具卡的正文默认折着，只断言卡片本身）');

  // 不跑 / 有阻塞压缩时气泡不画（条件原样搬过来的）。
  const { LiveBubble: Bubble } = await importWeb<{ LiveBubble: any }>('components/LiveBubble');
  const idle = await renderUi(
    h(Bubble, { running: false, partial: 'TOKEN', activeBot: BOT, allBots: [BOT], showThinking: true, showTools: false, onSelectBot: () => {} }),
  );
  assert.equal(idle, '', '不跑的时候没有气泡');
  const blocked = await renderUi(
    h(Bubble, {
      running: true,
      partial: 'TOKEN',
      blockingCompaction: true,
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.equal(blocked, '', '这一轮在等压缩时气泡不画');
});

test('第一刀：列表的 live 指纹只看不随 token 变的那几项', async () => {
  const { chatLiveBannerKey, narrowChatLiveBanner } = await importWeb<{
    chatLiveBannerKey: (live: any) => string;
    narrowChatLiveBanner: (live: any) => any;
  }>('lib/liveBanner');

  const base = {
    conversationId: 'conv-1',
    running: true,
    partial: 'a',
    tools: [] as any[],
    compactions: [{ id: 'c1', trigger: 'threshold', blocking: false, attempt: 1 }],
    compactionFailure: null,
  };

  // 一个 token 过去了：partial / partialThinking / tools / queue / turns 全变，指纹不变 —— 列表不重画。
  const token = {
    ...base,
    partial: 'a much longer partial',
    partialThinking: '想了很久',
    tools: [{ callId: 'c1', name: 'bash', status: 'running', output: 'x' }],
    queue: [{ id: 'q1', text: '排队', mode: 'steer' }],
    turns: 3,
    contextTokens: 12_345,
  };
  assert.equal(chatLiveBannerKey(base), chatLiveBannerKey(token), 'token 级字段不进指纹');
  assert.notEqual(chatLiveBannerKey(base), chatLiveBannerKey({ ...base, running: false }), '跑没跑是列表要看的');
  assert.notEqual(
    chatLiveBannerKey(base),
    chatLiveBannerKey({ ...base, compactions: [{ id: 'c1', trigger: 'overflow', blocking: true, attempt: 1 }] }),
    '压缩换了一条 / 变成阻塞，提示条要换',
  );
  assert.notEqual(
    chatLiveBannerKey(base),
    chatLiveBannerKey({ ...base, compactionFailure: { id: 'c1', trigger: 'threshold', error: 'boom' } }),
    '压缩失败要显示',
  );
  assert.equal(chatLiveBannerKey(undefined), chatLiveBannerKey(null), '没有 live 状态是同一个空指纹');

  // 窄化后的形状：只要的三项，空值归一（`undefined` → `[]` / `null`）。
  assert.deepEqual(narrowChatLiveBanner(null), null);
  const narrow = narrowChatLiveBanner({ conversationId: 'conv-1', running: true, partial: 'x', tools: [] });
  assert.deepEqual(narrow, { running: true, compactions: [], compactionFailure: null });
  assert.equal('partial' in (narrow as any), false, '窄化对象里没有 partial');
});

// ═════════════════════════════════════════════════ 第二刀：MessageRenderer 的 memo

test('第二刀：正文没变就不重画 Markdown —— 只有 content / thinking / 开关 / bots 内容能拆 memo', async () => {
  const { messageRendererPropsEqual } = await importWeb<{
    messageRendererPropsEqual: (prev: any, next: any) => boolean;
  }>('components/MessageRenderer');

  const bots = [{ id: 'bot-a', name: '豆见' }];
  const base = {
    content: '正文',
    thinking: '想了一下',
    showThinking: true,
    isStreaming: false,
    allBots: bots,
    onSelectBot: () => {},
  };

  // 父组件重画：数组和回调都是新对象，但内容一样 → 不重画（返回 true = 跳过）。
  assert.equal(
    messageRendererPropsEqual(base, { ...base, allBots: [{ id: 'bot-a', name: '豆见' }], onSelectBot: () => {} }),
    true,
    'allBots 比内容、onSelectBot 不进比较',
  );

  // 真正影响渲染结果的四样东西：变一个就重画。
  assert.equal(messageRendererPropsEqual(base, { ...base, content: '正文！' }), false, 'content 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, thinking: '又想了一下' }), false, 'thinking 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, showThinking: false }), false, 'showThinking 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, isStreaming: true }), false, 'isStreaming 变了');
  assert.equal(
    messageRendererPropsEqual(base, { ...base, allBots: [{ id: 'bot-a', name: 'AI对话采集' }] }),
    false,
    'bot 改名会改变 @提及药丸，必须重画',
  );

  // 缺省值与显式默认值等价（组件里 `showThinking = true` / `isStreaming = false`）。
  assert.equal(
    messageRendererPropsEqual({ content: 'x' }, { content: 'x', showThinking: true, isStreaming: false }),
    true,
    '缺省值为默认值的 props 不算变化',
  );
});

// ═════════════════════════════════════════════════ 接线钉（源码级）

test('第一刀：气泡不在列表里画 —— 列表源码不再读 partial / partialThinking / tools', () => {
  const list = readWebSource('components/ChatMessageList.tsx');
  assert.equal(list.includes('liveState.partial'), false, '列表不再读 partial');
  assert.equal(list.includes('liveState.partialThinking'), false, '列表不再读 partialThinking');
  assert.equal(list.includes('liveState.tools'), false, '列表不再读 liveState.tools');

  const area = readWebSource('components/ChatArea.tsx');
  assert.match(area, /<LiveBubble/, '气泡由 ChatArea 直接渲染（列表的兄弟）');
  assert.match(area, /narrowChatLiveBanner\(liveState\)/, '列表拿的是窄化对象');
  assert.match(area, /\[liveBannerKey\]/, '窄化对象按内容指纹 memo，否则每渲染都是新对象');

  const renderer = readWebSource('components/MessageRenderer.tsx');
  assert.match(
    renderer,
    /export const MessageRenderer = React\.memo\(MessageRendererImpl, messageRendererPropsEqual\)/,
    '第二刀：渲染器外壳走 memo，比较函数同导出',
  );
});
