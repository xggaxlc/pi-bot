import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
const { buildProcessGroupLayout } = await importWeb<{
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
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
  assert.equal(onlyThinking.anchors.size, 2, '被隐藏的工具隔开的两段思考各自成组');
  assert.equal(onlyThinking.anchors.get(0).thinkingCount, 1);
  assert.equal(onlyThinking.anchors.get(2).thinkingCount, 1);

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
