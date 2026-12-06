import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { mergeEntries } = await importWeb<{
  mergeEntries: (prev: any[], incoming: any[]) => any[];
}>('lib/entryOrder');
const { applyTranscriptTopicWindow } = await importWeb<{
  applyTranscriptTopicWindow: (current: any, incoming: any, now: number) => { window: any; dropped: any[] };
}>('lib/transcriptSync');
const {
  appendTrailingThinkingToGroup,
  buildProcessGroupLayout,
  mergeLiveProcessGroup,
} = await importWeb<{
  appendTrailingThinkingToGroup: (group: any, item: any) => any;
  buildProcessGroupLayout: (
    entries: any[],
    hidden: Set<number>,
    opts: { showThinking: boolean; showTools: boolean },
  ) => { anchors: Map<number, any>; hidden: Set<number> };
  mergeLiveProcessGroup: (params: {
    trailingGroup?: any | null;
    liveThinking?: string | null;
    liveTools?: any[] | null;
    showThinking: boolean;
    showTools: boolean;
    hasMainContent: boolean;
  }) => any | null;
}>('lib/processGroup');
const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');

const BOT = { id: 'bot-a', name: '豆见' };

function summaryEntry(startSeq: number, endSeq: number, over: Record<string, unknown> = {}) {
  return {
    id: `pg:${startSeq}-${endSeq}`,
    conversationId: 'conv-1',
    kind: 'app.process-summary',
    role: 'process-summary',
    text: '',
    ts: 1_700_000_000_000,
    seq: endSeq,
    processSummary: {
      startSeq,
      endSeq,
      thinkingCount: 2,
      toolCount: 200,
      failedCount: 2,
      durationMs: 12_000,
      toolSamples: [
        { toolName: 'bash' },
        { toolName: 'memory', toolArgsPreview: { action: 'add' } },
      ],
      ...over,
    },
  };
}

test('mergeEntries：process-summary 覆盖同区间散条与更窄摘要，不覆盖区间外实时步骤', () => {
  const prev = [
    { id: '1', conversationId: 'conv-1', kind: 'app.chat', role: 'user', text: 'hi', ts: 1, seq: 1 },
    { id: '2', conversationId: 'conv-1', kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: '', ts: 1, seq: 2 },
    { id: '3', conversationId: 'conv-1', kind: 'pi.tool-result', role: 'tool', toolName: 'read', text: '', ts: 1, seq: 3 },
    summaryEntry(2, 5, { toolCount: 4, thinkingCount: 0, failedCount: 0 }),
  ];
  const incoming = [
    summaryEntry(2, 10, { toolCount: 9, thinkingCount: 0, failedCount: 0 }),
    { id: '11', conversationId: 'conv-1', kind: 'pi.tool-result', role: 'tool', toolName: 'edit', text: '', ts: 1, seq: 11 },
  ];

  const merged = mergeEntries(prev, incoming);
  assert.deepEqual(
    merged.map((e) => e.id),
    ['1', 'pg:2-10', '11'],
    '更宽摘要应吞掉窄摘要与区间内散条，保留区间外新工具',
  );
});

test('ProcessStepGroup 从 process-summary 渲染折叠统计、耗时、失败徽章与工具预览，且不读取明细步骤', async () => {
  const entries = [
    { id: '1', conversationId: 'conv-1', kind: 'app.chat', role: 'user', text: '查一下', ts: 1000, seq: 1 },
    summaryEntry(2, 203),
    { id: '204', conversationId: 'conv-1', kind: 'pi.assistant', role: 'assistant', text: '处理完了', ts: 2000, seq: 204 },
  ];

  const html = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.match(html, /已完成思考与 200 次操作/);
  assert.match(html, /执行本地命令、写入记忆/);
  assert.match(html, /12\.0s/);
  assert.match(html, /2 项失败/);
  assert.match(html, /处理完了/);
});

test('showTools / showThinking 开关作用于 process-summary 布局与文案', async () => {
  const toolOnly = summaryEntry(2, 10, { thinkingCount: 0, toolCount: 9, failedCount: 0 });
  const mixed = summaryEntry(2, 10, { thinkingCount: 2, toolCount: 9, failedCount: 1 });

  assert.equal(buildProcessGroupLayout([toolOnly], new Set(), { showThinking: true, showTools: false }).anchors.size, 0);
  assert.equal(buildProcessGroupLayout([mixed], new Set(), { showThinking: false, showTools: false }).anchors.size, 0);

  const thinkingOnlyLayout = buildProcessGroupLayout([mixed], new Set(), { showThinking: true, showTools: false });
  assert.equal(thinkingOnlyLayout.anchors.size, 1);
  const group = thinkingOnlyLayout.anchors.get(0);
  assert.equal(group.thinkingCount, 2);
  assert.equal(group.toolCount, 0);
  assert.equal(group.failedCount, 0);

  const html = await renderUi(h(ProcessStepGroup, { group, showThinking: true, showTools: false }));
  assert.match(html, /2 段思考过程/);
  assert.equal(html.includes('次操作'), false);
});

test('appendTrailingThinkingToGroup 与 mergeLiveProcessGroup 保留 lazyRanges、耗时与已完成计数', async () => {
  const layout = buildProcessGroupLayout(
    [summaryEntry(2, 151, { thinkingCount: 1, toolCount: 150, failedCount: 0, durationMs: 5000 })],
    new Set(),
    { showThinking: true, showTools: true },
  );
  const baseGroup = layout.anchors.get(0);
  const withTrailing = appendTrailingThinkingToGroup(baseGroup, {
    key: 'tail-thinking',
    kind: 'thinking',
    text: '',
    entryId: '152',
    thinkingChars: 120,
    durationMs: 1500,
  });
  assert.equal(withTrailing.lazyRanges?.length, 1);
  assert.equal(withTrailing.thinkingCount, 2);
  assert.equal(withTrailing.durationMs, 6500);

  const liveGroup = mergeLiveProcessGroup({
    trailingGroup: baseGroup,
    liveTools: [{ callId: 'c1', name: 'bash', status: 'running' }],
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });
  assert.equal(liveGroup.lazyRanges?.length, 1);
  assert.equal(liveGroup.toolCount, 151);

  const html = await renderUi(h(ProcessStepGroup, { group: liveGroup, showThinking: true, showTools: true }));
  assert.match(html, /已完成 150 次，进行中 1 项/);
});

test('applyTranscriptTopicWindow 按 process-summary 的 startSeq 判断话题边界，不误裁也不留旧话题', () => {
  const current = {
    entries: [],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 100,
  };
  const reset = { id: '100', conversationId: 'conv-1', kind: 'pi.reset', role: 'divider', text: '', ts: 1, seq: 100 };
  const oldSummary = summaryEntry(50, 99);
  const newSummary = summaryEntry(101, 120);

  const { window } = applyTranscriptTopicWindow(
    current,
    { entries: [oldSummary, reset, newSummary], topicSeq: 100 },
    1000,
  );
  assert.deepEqual(
    window.entries.map((e: any) => e.id),
    ['100', 'pg:101-120'],
  );
});
