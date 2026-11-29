import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import { findEventListenerHandler, findMounts, jsxAttrText } from './helpers/web-ast.js';
import type { FollowUpView } from '../src/contracts/followup.js';

installSsrDialogPortal();

const { FollowUpPanel, formatFollowUpCountdown, formatFollowUpTime } = await importWeb<{
  FollowUpPanel: any;
  formatFollowUpCountdown: (fireAt: number, nowMs: number) => string;
  formatFollowUpTime: (fireAt: number, nowMs: number) => string;
}>('features/chat/area/FollowUpPanel');

const { FollowUpsSection } = await importWeb<{ FollowUpsSection: any }>('features/inspector/FollowUpsSection');
const { BotHandoffDialog } = await importWeb<{ BotHandoffDialog: any }>('features/chat/BotHandoffDialog');

const NOW = Date.UTC(2026, 10, 21, 10, 0, 0);

const SINGLE_FOLLOWUP: FollowUpView[] = [
  {
    id: 'fu_1',
    botId: 'bot-1',
    conversationId: '101',
    reason: '检查构建流水线是否通过',
    fireAt: NOW + 5 * 60_000,
    status: 'pending',
    createdAt: NOW - 10_000,
  },
];

const MULTI_FOLLOWUPS: FollowUpView[] = [
  {
    id: 'fu_late',
    botId: 'bot-1',
    conversationId: '101',
    reason: '下午再复核上线指标',
    fireAt: NOW + 2 * 3600_000,
    status: 'pending',
    createdAt: NOW - 20_000,
  },
  {
    id: 'fu_soon',
    botId: 'bot-1',
    conversationId: '101',
    reason: '检查构建流水线是否通过',
    fireAt: NOW + 45_000,
    status: 'pending',
    createdAt: NOW - 5_000,
  },
];

test('formatFollowUpCountdown 与 formatFollowUpTime：覆盖秒/分/小时/天与已到点', () => {
  assert.equal(formatFollowUpCountdown(NOW - 1000, NOW), '即将触发');
  assert.equal(formatFollowUpCountdown(NOW, NOW), '即将触发');
  assert.equal(formatFollowUpCountdown(NOW + 25_000, NOW), '25 秒后');
  assert.equal(formatFollowUpCountdown(NOW + 5 * 60_000, NOW), '5 分钟后');
  assert.equal(formatFollowUpCountdown(NOW + 90 * 60_000, NOW), '1 小时 30 分后');
  assert.equal(formatFollowUpCountdown(NOW + 2 * 3600_000, NOW), '2 小时后');
  assert.equal(formatFollowUpCountdown(NOW + 26 * 3600_000, NOW), '1 天 2 小时后');
  assert.equal(formatFollowUpCountdown(NOW + 48 * 3600_000, NOW), '2 天后');

  const timeText = formatFollowUpTime(NOW + 5 * 60_000, NOW);
  assert.match(timeText, /\d{2}:\d{2}/, '时间应格式化为包含 HH:mm 的字符串');
});

test('FollowUpPanel 空态：无跟进提醒时不渲染任何占位（零 DOM）', async () => {
  assert.equal(await renderUi(h(FollowUpPanel, { followUps: [], nowMs: NOW })), '');
  assert.equal(await renderUi(h(FollowUpsSection, { followUps: [], nowMs: NOW })), '');
});

test('FollowUpPanel 单条收起态：渲染倒计时、原因、详情按钮与快捷取消按钮', async () => {
  const noop = async () => {};
  const html = await renderUi(
    h(FollowUpPanel, { followUps: SINGLE_FOLLOWUP, nowMs: NOW, onCancelFollowUp: noop }),
  );

  assert.ok(html.includes('data-followup-panel'), '应渲染外层 data-followup-panel 容器');
  assert.ok(html.includes('跟进提醒'), '应显示标题跟进提醒');
  assert.ok(html.includes('5 分钟后'), '应显示倒计时');
  assert.ok(html.includes('检查构建流水线是否通过'), '应显示跟进原因');
  assert.ok(html.includes('aria-expanded="false"'), '默认收起态');
  assert.ok(html.includes('详情'), '单条收起态按钮文案应为 详情');
  assert.ok(html.includes('data-followup-quick-cancel'), '单条且可取消时应渲染快捷取消按钮');
  assert.equal(html.includes('data-followup-list'), false, '收起态不渲染完整列表');
});

test('FollowUpPanel 多条收起态与展开态：按 fireAt 升序展示最近一条与全部条目', async () => {
  const noop = async () => {};
  const collapsed = await renderUi(
    h(FollowUpPanel, { followUps: MULTI_FOLLOWUPS, nowMs: NOW, onCancelFollowUp: noop }),
  );
  assert.ok(collapsed.includes('跟进提醒 2'), '多条时标题应带数量');
  assert.ok(collapsed.includes('45 秒后'), '摘要应优先显示最早触发的一条');
  assert.ok(collapsed.includes('检查构建流水线是否通过'), '摘要原因应为最早一条');
  assert.ok(collapsed.includes('查看全部'), '多条收起态按钮文案应为 查看全部');
  assert.equal(collapsed.includes('data-followup-quick-cancel'), false, '多条时不渲染模糊的单条快捷取消');

  const expanded = await renderUi(
    h(FollowUpPanel, { followUps: MULTI_FOLLOWUPS, nowMs: NOW, defaultExpanded: true, onCancelFollowUp: noop }),
  );
  assert.ok(expanded.includes('aria-expanded="true"'));
  assert.ok(expanded.includes('data-followup-list'));
  assert.ok(expanded.includes('data-followup-cancel="fu_soon"'));
  assert.ok(expanded.includes('data-followup-cancel="fu_late"'));
  assert.ok(
    expanded.indexOf('data-followup-item="fu_soon"') < expanded.indexOf('data-followup-item="fu_late"'),
    '展开列表必须按 fireAt 升序排列',
  );
});

test('FollowUpsSection 工作台模块：展示待触发计数、倒计时、原因与取消按钮', async () => {
  const noop = async () => {};
  const html = await renderUi(
    h(FollowUpsSection, { followUps: MULTI_FOLLOWUPS, nowMs: NOW, onCancelFollowUp: noop }),
  );
  assert.ok(html.includes('data-inspector-section="follow-ups"'));
  assert.ok(html.includes('2 待触发'));
  assert.ok(html.includes('45 秒后'));
  assert.ok(html.includes('下午再复核上线指标'));
  assert.ok(html.includes('data-inspector-followup="fu_soon"'));
  assert.ok(html.includes('data-inspector-followup="fu_late"'));
});

test('BotHandoffDialog：独立任务会话存在跟进提醒时在弹窗内渲染 FollowUpPanel', async () => {
  const html = await renderUi(
    h(BotHandoffDialog, {
      open: true,
      onOpenChange: () => {},
      task: {
        id: 't_fu',
        title: '发布验证工单',
        spec: '验证构建',
        priority: 'normal',
        status: 'running',
        fromBotId: 'bot-a',
        fromConversationId: '10',
        toBotId: 'bot-b',
        conversationId: '20',
        taskConversationId: '200',
        runtimeTaskId: '99',
        depth: 1,
        progress: '',
        result: '',
        error: '',
        createdAt: NOW,
        updatedAt: NOW,
        completedAt: null,
      },
      fromBot: { id: 'bot-a', name: 'PM', model: { provider: 'fake', modelId: 'm1' } } as any,
      toBot: { id: 'bot-b', name: 'Dev', model: { provider: 'fake', modelId: 'm1' } } as any,
      allBots: [],
      availableModels: [],
      initialFollowUps: SINGLE_FOLLOWUP,
    }),
  );
  assert.ok(html.includes('data-followup-panel'), '独立任务会话弹窗应渲染 FollowUpPanel');
  assert.ok(html.includes('检查构建流水线是否通过'));
});

test('前端接线检查：ChatArea / RightTaskPanel / useAppEvents / App 完整串联 followUps', () => {
  const chatArea = readWebSource('features/chat/ChatArea.tsx');
  assert.match(chatArea, /const hasFollowUps = Boolean\(liveState\?\.followUps && liveState\.followUps\.length > 0\);/);
  const [followUpMount] = findMounts('features/chat/ChatArea.tsx', 'FollowUpPanel', { withAncestors: true });
  assert.ok(followUpMount, 'ChatArea 必须挂载 FollowUpPanel');
  assert.equal(followUpMount.condition, 'hasFollowUps');
  assert.equal(
    jsxAttrText('features/chat/ChatArea.tsx', followUpMount.node, 'followUps'),
    'liveState!.followUps!',
  );
  assert.equal(
    jsxAttrText('features/chat/ChatArea.tsx', followUpMount.node, 'onCancelFollowUp'),
    'onCancelFollowUp',
  );

  const [sectionMount] = findMounts('features/board/RightTaskPanel.tsx', 'FollowUpsSection', { withAncestors: true });
  assert.ok(sectionMount, 'RightTaskPanel 必须挂载 FollowUpsSection');
  assert.equal(
    jsxAttrText('features/board/RightTaskPanel.tsx', sectionMount.node, 'followUps'),
    'liveState.followUps',
  );

  assert.ok(
    findEventListenerHandler('app/useAppEvents.ts', 'followup'),
    'useAppEvents 必须监听 followup（穷举映射里的 handler 亦算接线）',
  );

  const [chatAreaInApp] = findMounts('app/App.tsx', 'ChatArea', { withAncestors: true });
  assert.equal(
    jsxAttrText('app/App.tsx', chatAreaInApp?.node, 'onCancelFollowUp'),
    'threadActions.handleCancelFollowUp',
    'App 必须把 handleCancelFollowUp 接给 ChatArea',
  );
});
