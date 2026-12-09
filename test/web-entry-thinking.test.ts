import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { entryHasThinking, entryHasDeferredText, entryContentPath } = await importWeb<{
  entryHasThinking: (entry: { thinking?: string; thinkingChars?: number }) => boolean;
  entryHasDeferredText: (entry: { text?: string; textChars?: number }) => boolean;
  entryContentPath: (cid: string, eid: string) => string;
}>('lib/entryThinking');

const { shouldRenderChatEntry, hasActiveTurnHeader } = await importWeb<{
  shouldRenderChatEntry: (entry: any, options?: { showThinking?: boolean }) => boolean;
  hasActiveTurnHeader: (entries: any[], options: { showThinking: boolean; showTools: boolean }) => boolean;
}>('features/chat/entry/rowModel');

const { resolveMessageStreamingState } = await importWeb<{
  resolveMessageStreamingState: (params: any) => {
    showThinkingCard: boolean;
    reasoningText: string | null;
  };
}>('features/chat/MessageRenderer');

const { describeMessageBody } = await importWeb<{
  describeMessageBody: (entry: any, options?: { showThinking?: boolean }) => { renderer: boolean; thinkingChars?: number };
}>('lib/taskExecutionView');

const { buildProcessGroupLayout, processGroupEqual } = await importWeb<{
  buildProcessGroupLayout: (entries: any[], hidden: Set<number>, opts: { showThinking: boolean; showTools: boolean }) => {
    anchors: Map<number, any>;
    hidden: Set<number>;
  };
  processGroupEqual: (a?: any, b?: any) => boolean;
}>('lib/processGroup');

const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { ToolExecutionCard } = await importWeb<{ ToolExecutionCard: any }>('features/chat/ToolExecutionCard');
const { mergeEntries } = await importWeb<{ mergeEntries: (prev: any[], incoming: any[]) => any[] }>('lib/entryOrder');
const { resetStore, store } = await importWeb<any>('store/state');
const { setConversationId, setEntries, patchEntryThinking, patchEntryText } = await importWeb<any>('app/appStore');

test('entryHasThinking：thinking 正文或 thinkingChars 都算有思考', () => {
  assert.equal(entryHasThinking({}), false);
  assert.equal(entryHasThinking({ thinking: '   ' }), false);
  assert.equal(entryHasThinking({ thinkingChars: 0 }), false);
  assert.equal(entryHasThinking({ thinking: '想了想' }), true);
  assert.equal(entryHasThinking({ thinkingChars: 12 }), true);
});

test('shouldRenderChatEntry：只有 thinkingChars 的思考回合在开启思考时仍要画', () => {
  const entry = { role: 'assistant', text: '', thinkingChars: 8 };
  assert.equal(shouldRenderChatEntry(entry, { showThinking: false }), false);
  assert.equal(shouldRenderChatEntry(entry, { showThinking: true }), true);
});

test('resolveMessageStreamingState：仅有 thinkingChars 时也显示思考卡', () => {
  const hidden = resolveMessageStreamingState({ content: '回复', thinkingChars: 20, showThinking: false });
  assert.equal(hidden.showThinkingCard, false);
  const shown = resolveMessageStreamingState({ content: '回复', thinkingChars: 20, showThinking: true });
  assert.equal(shown.showThinkingCard, true);
  assert.equal(shown.reasoningText, null);
});

test('describeMessageBody：thinkingChars 让思考回合进入轨迹', () => {
  const off = describeMessageBody({ role: 'assistant', text: '', thinkingChars: 9 }, { showThinking: false });
  assert.equal(off.renderer, false);
  const on = describeMessageBody({ role: 'assistant', text: '', thinkingChars: 9 }, { showThinking: true });
  assert.equal(on.renderer, true);
  assert.equal(on.thinkingChars, 9);
});

test('hasActiveTurnHeader：只有 thinkingChars 的思考回合也算本轮已有头部', () => {
  const entries = [
    { id: '1', seq: 1, conversationId: 'c1', kind: 'app.chat', role: 'user', text: 'hi', ts: 1 },
    { id: '2', seq: 2, conversationId: 'c1', kind: 'pi.assistant', role: 'assistant', text: '', thinkingChars: 15, ts: 2 },
  ];
  assert.equal(hasActiveTurnHeader(entries, { showThinking: true, showTools: false }), true);
  assert.equal(hasActiveTurnHeader(entries, { showThinking: false, showTools: false }), false);
});

test('ProcessStepGroup：item 携带 conversationId/entryId/textChars；单思考分支走按需拉取而非裸 text', async () => {
  const entries = [
    {
      id: 'e1',
      seq: 1,
      conversationId: 'task-conv-9',
      kind: 'pi.assistant',
      role: 'assistant',
      text: '',
      thinkingChars: 42,
      ts: 1,
    },
  ];
  const layout = buildProcessGroupLayout(entries, new Set(), { showThinking: true, showTools: false });
  const group = layout.anchors.get(0);
  assert.ok(group);
  assert.equal(group.items[0].conversationId, 'task-conv-9');
  assert.equal(group.items[0].entryId, 'e1');
  assert.equal(group.items[0].thinkingChars, 42);

  const changed = {
    ...group,
    items: [{ ...group.items[0], conversationId: 'other-conv' }],
  };
  assert.equal(processGroupEqual(group, changed), false, 'processGroupEqual 必须感知 conversationId 变化');

  const html = await renderUi(h(ProcessStepGroup, { group, defaultOpen: true }));
  assert.ok(html.includes('已完成深度思考'));

  const src = readWebSource('features/chat/process-step-group/details.tsx');
  assert.ok(src.includes('SingleThinkingContent'), 'isSingleThinking 必须复用延迟加载组件');
  assert.ok(src.includes('SingleToolContent'), 'isSingleTool 必须复用延迟加载组件');
  assert.ok(src.includes('item.conversationId || store.get().threads.conversationId'), '优先读条目自带 conversationId');
});

test('ToolExecutionCard & mergeEntries：textChars 可展开并保留已展开正文', async () => {
  assert.equal(entryHasDeferredText({ text: '', textChars: 25 }), true);
  assert.equal(entryHasDeferredText({ text: '', textChars: 0 }), false);
  assert.equal(entryContentPath('c1', 'e1'), '/api/threads/c1/entries/e1/content');

  const deferredHtml = await renderUi(
    h(ToolExecutionCard, { toolName: 'bash', text: '', textChars: 120, entryId: 'e1', conversationId: 'c1' }),
  );
  assert.ok(deferredHtml.includes('详情'), '有 textChars 时必须显示「详情」入口');

  const loaded = {
    id: 't1',
    conversationId: 'c1',
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'bash',
    text: '完整工具输出',
    ts: 1,
    seq: 5,
  };
  const projected = { ...loaded, text: '', textChars: 6 };
  const merged = mergeEntries([loaded], [projected]);
  assert.equal(merged[0].text, '完整工具输出');
  assert.equal(merged[0].textChars, undefined);
});

test('patchEntryThinking / patchEntryText 按 conversationId 隔离，不误写主 DM store', () => {
  resetStore();
  setConversationId('dm-1');
  setEntries([
    {
      id: 'shared-id',
      conversationId: 'dm-1',
      kind: 'pi.assistant',
      role: 'assistant',
      text: '主对话回复',
      thinkingChars: 10,
      ts: 1,
      seq: 1,
    },
    {
      id: 'tool-1',
      conversationId: 'dm-1',
      kind: 'pi.tool-result',
      role: 'tool',
      toolName: 'bash',
      text: '',
      textChars: 8,
      ts: 2,
      seq: 2,
    },
  ]);

  // 来自其它会话（例如任务弹窗）的补丁不得命中主 DM
  patchEntryThinking('shared-id', '任务思考', 'task-conv-9');
  patchEntryText('tool-1', '任务输出', 'task-conv-9');
  assert.equal(store.get().threads.entries[0].thinking, undefined);
  assert.equal(store.get().threads.entries[1].text, '');

  // 同会话才写回并清掉 chars 标记
  patchEntryThinking('shared-id', '主对话思考', 'dm-1');
  patchEntryText('tool-1', '主对话输出', 'dm-1');
  assert.equal(store.get().threads.entries[0].thinking, '主对话思考');
  assert.equal(store.get().threads.entries[0].thinkingChars, undefined);
  assert.equal(store.get().threads.entries[1].text, '主对话输出');
  assert.equal(store.get().threads.entries[1].textChars, undefined);
});

test('按需加载失败时提供就地重试交互（思考与工具详情）', () => {
  const mrSrc = readWebSource('features/chat/MessageRenderer.tsx');
  const pgSrc = readWebSource('features/chat/process-step-group/details.tsx');
  const tecSrc = readWebSource('features/chat/ToolExecutionCard.tsx');
  assert.match(mrSrc, /thinkingRetryNonce[\s\S]*?>\s*(?:重试|\{t\(['"]chat\.md\.retry['"]\)\})\s*<\/button>/);
  assert.match(pgSrc, /retryNonce[\s\S]*?>\s*(?:重试|\{t\(['"]common\.retry['"]\)\})\s*<\/button>/);
  assert.match(tecSrc, /retryNonce[\s\S]*?>\s*(?:重试|\{t\(['"](?:common\.retry|chat\.md\.retry)['"]\)\})\s*<\/button>/);
});
