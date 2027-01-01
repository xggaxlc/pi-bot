/**
 * 记忆 UX 简化与入口统一回归测试：
 *
 * 1. `CapabilitiesSection` 侧边栏摘要使用「核心记忆 / 常用记忆 / 专题笔记」，不出现技术术语；
 * 2. `MemoryManagerModal` 及其子组件使用用户友好文案（无 L1/L3/冻结快照/MEMORY.md/USER.md），
 *    容量 >= 80% 显示友好提示，「整篇编辑」收为次级入口；
 * 3. `App.tsx` 将 `EditBotModal` 的「打开记忆管理」接到懒加载 `MemoryManagerModal`。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, webRoot } from './helpers/web.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const Dialog = requireFromWeb('@radix-ui/react-dialog');
const { CapabilitiesSection } = await importWeb<{ CapabilitiesSection: any }>('features/inspector/CapabilitiesSection');
const { MemoryManagerModal } = await importWeb<{ MemoryManagerModal: any }>('features/dialogs/MemoryManagerModal');
const { MemoryModalHeader } = await importWeb<{ MemoryModalHeader: any }>('features/dialogs/memory/MemoryModalHeader');
const { MemoryCapacityTabs } = await importWeb<{ MemoryCapacityTabs: any }>('features/dialogs/memory/MemoryCapacityTabs');
const { MemoryEntriesPanel } = await importWeb<{ MemoryEntriesPanel: any }>('features/dialogs/memory/MemoryEntriesPanel');
const { MemoryTopicsPanel } = await importWeb<{ MemoryTopicsPanel: any }>('features/dialogs/memory/MemoryTopicsPanel');
const { MemoryHistoryPanel } = await importWeb<{ MemoryHistoryPanel: any }>('features/dialogs/memory/MemoryHistoryPanel');

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const JARGON = ['L1 事实条目', 'L3 主题文件', 'L3 主题', '冻结快照', 'MEMORY.md', 'USER.md', '警戒线'];
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ');

test('CapabilitiesSection：侧边栏记忆卡片展示友好摘要且无技术黑话', async () => {
  const html = await renderUi(
    h(CapabilitiesSection, {
      activeBot: BOT,
      conversationId: 'conv-1',
      defaultOpen: true,
      initialMemory: { used: 3600, limit: 4500, entriesCount: 12, topicsCount: 3 },
    }),
  );
  const text = visibleText(html);

  assert.ok(text.includes('核心记忆'));
  assert.ok(text.includes('3600'));
  assert.ok(text.includes('4500 字符'));
  assert.ok(text.includes('80%'));
  assert.ok(text.includes('12 条常用记忆'));
  assert.ok(text.includes('3 篇专题笔记'));
  for (const term of ['事实条目', '记忆主题', 'L1', 'L3']) {
    assert.equal(text.includes(term), false, `CapabilitiesSection 不应包含技术术语「${term}」`);
  }
});

test('MemoryManagerModal：弹窗头部、容量标签、条目列表、专题笔记与变更记录文案简化完整', async () => {
  const modalHtml = await renderUi(
    h(MemoryManagerModal, { open: true, onOpenChange: () => {}, activeBot: BOT, conversationId: 'conv-1' }),
  );
  const modalText = visibleText(modalHtml);
  assert.ok(modalHtml.includes('role="dialog"'));
  assert.ok(modalText.includes('记忆管理 · ALPHA'));
  assert.ok(modalText.includes('常用记忆（当前 Bot 独享）'));
  assert.ok(modalText.includes('核心记忆 (0)'));
  assert.ok(modalText.includes('专题笔记 (0)'));
  assert.ok(modalText.includes('变更记录 (0)'));
  for (const term of JARGON) {
    assert.equal(modalText.includes(term), false, `MemoryManagerModal 不应出现技术术语「${term}」`);
  }

  const headerUserHtml = await renderUi(
    h(
      Dialog.Root,
      { open: true },
      h(
        Dialog.Content,
        null,
        h(MemoryModalHeader, {
          botName: 'ALPHA',
          scope: 'user',
          loading: false,
          onScopeChange: () => {},
          onRefresh: () => {},
        }),
      ),
    ),
  );
  const headerUserText = visibleText(headerUserHtml);
  assert.ok(headerUserText.includes('Bot 记忆'));
  assert.ok(headerUserText.includes('全局偏好'));
  for (const term of JARGON) {
    assert.equal(headerUserText.includes(term), false, `MemoryModalHeader 不应出现「${term}」`);
  }

  const capBotNearHtml = await renderUi(
    h(MemoryCapacityTabs, {
      scope: 'bot',
      used: 3800,
      limit: 4500,
      pct: 84,
      nearCap: true,
      entriesCount: 5,
      topicsCount: 2,
      historyCount: 1,
      tab: 'entries',
      rawMode: false,
      onTabChange: () => {},
      onToggleRawMode: () => {},
      onStartAddEntry: () => {},
    }),
  );
  assert.ok(capBotNearHtml.includes('常用记忆（当前 Bot 独享）'));
  assert.ok(capBotNearHtml.includes('容量快满了，建议合并相似条目或移入专题笔记'));
  assert.ok(capBotNearHtml.includes('新增记忆'));
  assert.equal(capBotNearHtml.includes('整篇编辑'), false, '「整篇编辑」不应放在顶部主工具栏');

  const capUserHtml = await renderUi(
    h(MemoryCapacityTabs, {
      scope: 'user',
      used: 200,
      limit: 2500,
      pct: 8,
      nearCap: false,
      entriesCount: 1,
      topicsCount: 0,
      historyCount: 0,
      tab: 'entries',
      rawMode: false,
      onTabChange: () => {},
      onToggleRawMode: () => {},
      onStartAddEntry: () => {},
    }),
  );
  assert.ok(capUserHtml.includes('全局偏好（所有 Bot 共享）'));
});

test('MemoryEntriesPanel / MemoryTopicsPanel / MemoryHistoryPanel：整篇编辑收纳为次级入口且无文件名暴露', async () => {
  const entriesHtml = await renderUi(
    h(MemoryEntriesPanel, {
      scope: 'bot',
      limit: 4500,
      entries: ['用户偏好中文回复'],
      rawMode: false,
      rawDraft: '',
      rawError: null,
      onRawDraftChange: () => {},
      onEnterRaw: () => {},
      onCancelRaw: () => {},
      onSaveRaw: () => {},
      adding: false,
      addDraft: '',
      addError: null,
      onStartAdd: () => {},
      onAddDraftChange: () => {},
      onCancelAdd: () => {},
      onSaveAdd: () => {},
      editingIndex: null,
      editDraft: '',
      editError: null,
      onStartEdit: () => {},
      onEditDraftChange: () => {},
      onCancelEdit: () => {},
      onSaveEdit: () => {},
      onRequestDelete: () => {},
      savingEntry: false,
      deleteError: null,
    }),
  );
  assert.ok(entriesHtml.includes('用户偏好中文回复'));
  assert.ok(entriesHtml.includes('整篇编辑'), '「整篇编辑」应作为次级入口保留在条目面板底部');

  const topicsEmptyHtml = await renderUi(
    h(MemoryTopicsPanel, {
      topics: [],
      selectedTopic: null,
      creatingTopic: false,
      newTopicName: '',
      onNewTopicNameChange: () => {},
      topicText: '',
      topicLimit: 8000,
      topicLoading: false,
      topicSaving: false,
      topicError: null,
      topicSavedHint: false,
      onStartCreateTopic: () => {},
      onSelectTopic: () => {},
      onTopicTextChange: () => {},
      onSaveTopic: () => {},
      onRequestDeleteTopic: () => {},
    }),
  );
  assert.ok(topicsEmptyHtml.includes('新建专题笔记'));
  assert.equal(topicsEmptyHtml.includes('topics/*.md'), false, '不应向用户暴露内部目录路径');
  for (const term of JARGON) {
    assert.equal(topicsEmptyHtml.includes(term), false, `MemoryTopicsPanel 不应出现「${term}」`);
  }

  const topicsSelectedHtml = await renderUi(
    h(MemoryTopicsPanel, {
      topics: ['deploy.md'],
      selectedTopic: 'deploy.md',
      creatingTopic: false,
      newTopicName: '',
      onNewTopicNameChange: () => {},
      topicText: '# 部署约定\n- 走 release 分支',
      topicLimit: 8000,
      topicLoading: false,
      topicSaving: false,
      topicError: null,
      topicSavedHint: false,
      onStartCreateTopic: () => {},
      onSelectTopic: () => {},
      onTopicTextChange: () => {},
      onSaveTopic: () => {},
      onRequestDeleteTopic: () => {},
    }),
  );
  assert.equal(topicsSelectedHtml.includes('topics/deploy.md'), false, '标题栏不应暴露 topics/ 路径前缀');
  assert.ok(topicsSelectedHtml.includes('保存笔记'));

  const historyHtml = await renderUi(
    h(MemoryHistoryPanel, {
      history: [],
      historyError: null,
      undoingId: null,
      onUndo: () => {},
      onBackToEntries: () => {},
    }),
  );
  assert.ok(historyHtml.includes('返回记忆列表'));

  const historyItemsHtml = await renderUi(
    h(MemoryHistoryPanel, {
      history: [
        {
          id: 101,
          ts: 1_700_000_000_000,
          scope: 'bot',
          owner: 'bot-a',
          op: 'topic:ops-safety.md',
          before: '# 旧标题\n旧内容第一行\n旧内容第二行',
          after: '# 命令安全与运维踩坑\n第一行\n第二行\n第三行内容完整可见',
          actor: 'bot-a',
          source: 'tool',
          conversationId: 'conv-1',
        },
      ],
      historyError: null,
      undoingId: null,
      onUndo: () => {},
      onBackToEntries: () => {},
    }),
  );
  assert.equal(historyItemsHtml.includes('line-clamp-'), false, '变更记录预览不应使用 line-clamp 截断导致半行裁切');
  assert.ok(historyItemsHtml.includes('overflow-y-auto'), '变更记录预览区应支持纵向滚动');
  assert.ok(historyItemsHtml.includes('查看全文'), '变更记录应提供点开放大查看全文入口');
  assert.ok(historyItemsHtml.includes('第三行内容完整可见'));
  for (const term of JARGON) {
    assert.equal(historyItemsHtml.includes(term), false, `MemoryHistoryPanel 不应出现「${term}」`);
  }

  const whitespaceAfterHtml = await renderUi(
    h(MemoryHistoryPanel, {
      history: [
        {
          id: 102,
          ts: 1_700_000_001_000,
          scope: 'bot',
          owner: 'bot-a',
          op: 'replace',
          before: '删除前的记忆正文',
          after: '   \n\t  ',
          actor: 'user',
          source: 'manual',
          conversationId: 'conv-1',
        },
      ],
      historyError: null,
      undoingId: null,
      onUndo: () => {},
      onBackToEntries: () => {},
    }),
  );
  assert.ok(whitespaceAfterHtml.includes('删除前的记忆正文'), 'after 仅为空白字符时预览应回退展示 before');
});

test('AppModalsHost.tsx：EditBotModal 的 onOpenMemory 已接入懒加载 MemoryManagerModal', () => {
  const appSource = readWebSource('app/AppModalsHost.tsx');
  assert.match(appSource, /<EditBotModal[\s\S]*onOpenMemory=\{modals\.handleOpenBotMemory\}/);
  assert.match(appSource, /<MemoryManagerModal[\s\S]*conversationId=\{modals\.memoryModalTarget\.conversationId\}/);
});

test('新话题 reset 后仍保留 conversationId，侧边栏记忆卡片不会在首条消息前掉空', () => {
  const appSource = readWebSource('app/App.tsx');
  assert.match(appSource, /<ChatArea[\s\S]*conversationId=\{conversationId\}/, 'App.tsx 必须把 conversationId 传给 ChatArea');

  const chatAreaSource = readWebSource('features/chat/ChatArea.tsx');
  assert.match(
    chatAreaSource,
    /const activeConversationId = conversationId \|\| liveState\?\.conversationId \|\| entries\[0\]\?\.conversationId \|\| null;/,
    'ChatArea 必须优先使用显式传入的 conversationId，避免 reset 后 entries/liveState 为空导致侧边栏记忆变空',
  );

  const actionsSource = readWebSource('app/useThreadActions.ts');
  assert.match(actionsSource, /preResetWatermark/, 'handleResetThread 需按 reset 前水位清理旧条目，避免抹掉已先经 SSE 到达的 pi.reset');
  assert.match(
    actionsSource,
    /store\.get\(\)\.threads\.conversationId !== conversationId/,
    'handleResetThread 在 async 请求返回后需校验当前会话未切换，避免串台覆盖',
  );
});
