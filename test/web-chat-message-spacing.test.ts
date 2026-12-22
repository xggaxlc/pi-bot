import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatArea } = await importWeb<{ ChatArea: any }>('features/chat/ChatArea');
const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
const { MessageFooterSlot } = await importWeb<{ MessageFooterSlot: any }>('features/extensions/MessageFooterSlot');

const BOT = { id: 'bot-a', name: '平台维护' };
const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: `msg-${seq}`,
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0 + seq * 1000,
    seq,
    ...over,
  };
};

const perfMetricsExt = {
  id: 'perf-metrics',
  name: 'Perf Metrics',
  version: '1.0.0',
  enabled: true,
  source: 'builtin',
  scope: { scope: 'global' },
  ui: {
    messageFooter: {
      items: [
        { label: '缓存', template: '{{pct(telemetry.cacheHitRatio)}}', tone: 'success' },
        { label: '首字', template: '{{ms(telemetry.ttftMs)}}', tone: 'info' },
        { label: '工具', template: '{{telemetry.toolCallCount}} 次', tone: 'neutral' },
      ],
    },
  },
};

test('MessageFooterSlot renders trailingActions inline when badges exist and returns empty when no badges match', async () => {
  const withBadges = await renderUi(
    h(MessageFooterSlot, {
      extensions: [perfMetricsExt],
      botId: 'bot-a',
      telemetry: { cacheHitRatio: 0.998, ttftMs: 5600, toolCallCount: 1 },
      trailingActions: h('span', { 'data-inline-actions': 'true' }, 'ACTIONS'),
    }),
  );
  assert.match(withBadges, /data-ext-message-footer=""/);
  assert.match(withBadges, /缓存/);
  assert.match(withBadges, /data-inline-actions="true"/);

  const withoutBadges = await renderUi(
    h(MessageFooterSlot, {
      extensions: [perfMetricsExt],
      botId: 'bot-a',
      telemetry: {},
      trailingActions: h('span', { 'data-inline-actions': 'true' }, 'ACTIONS'),
    }),
  );
  assert.equal(withoutBadges, '');
});

test('MessageBubbleRow places copy/reply inline inside MessageFooterSlot when telemetry badges are visible, and floats without badges', async () => {
  const entries = [
    entry({ role: 'user', text: '请排查一下' }),
    entry({ role: 'assistant', text: '', thinking: '先看看' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok' }),
    entry({
      role: 'assistant',
      text: '合并无冲突。现在实测 P1-1。',
      replyable: true,
      telemetry: { cacheHitRatio: 0.998, ttftMs: 5600, toolCallCount: 1 },
    }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok2' }),
    entry({
      role: 'assistant',
      text: '没有底栏指标的中间回复。',
      replyable: true,
    }),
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
      extensions: [perfMetricsExt],
      onReply: () => {},
      onSelectBot: () => {},
    }),
  );

  // 用户消息复制按钮使用 msg-actions-float-user，不在气泡下方占死高度
  assert.match(html, /class="msg-actions-float-user msg-actions-reveal/);
  // 同轮中间回复带 data-turn-continuation="true"，由 .chat-stream 收缩回合内段距
  assert.match(html, /data-turn-continuation="true"/);
  // 带指标徽标的助手回复：复制/回复按钮直接嵌在 data-ext-message-footer 行内，不再另起一行 msg-actions-float-bot
  const footerStart = html.indexOf('data-ext-message-footer=""');
  assert.ok(footerStart >= 0);
  const footerEnd = html.indexOf('data-process-group=""', footerStart);
  assert.ok(footerEnd > footerStart);
  const footerSegment = html.slice(footerStart, footerEnd);
  assert.match(footerSegment, /复制全文/);
  assert.match(footerSegment, /回复消息/);
  assert.equal(footerSegment.includes('msg-actions-float-bot'), false);
  // 无指标徽标的助手回复：使用 msg-actions-float-bot（桌面 hover 浮现、不占流式垂直空行）
  assert.match(html, /class="msg-actions-float-bot msg-actions-reveal/);
});

test('ChatArea & LiveBubble align turn-continuation markers and chat-stream spacing', async () => {
  const html = await renderUi(
    h(ChatArea, {
      activeBot: { ...BOT, model: { provider: 'fake', modelId: 'm1' } },
      allBots: [BOT],
      availableModels: [],
      entries: [
        entry({ role: 'user', text: '你好' }),
        entry({ role: 'assistant', text: '先查一下。' }),
      ],
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: '继续输出中',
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

  assert.match(html, /class="chat-stream /);
  assert.match(html, /data-messages-end="true"/);

  const liveContinuationHtml = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: '继续输出中',
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: true,
      hideHeader: true,
      onSelectBot: () => {},
    }),
  );
  assert.match(liveContinuationHtml, /data-live-bubble=""[^>]*data-turn-continuation="true"/);

  const css = readWebSource('index.css');
  assert.match(css, /\.chat-stream > :not\(\[hidden\]\) ~ \[data-turn-continuation="true"\]/);
  assert.match(css, /@media \(hover: hover\)[\s\S]*\.msg-actions-float-bot/);
});

test('MessageBubbleRow hideHeader aligns hover box with content column, and ProcessStepGroup uses quiet trace styling', async () => {
  const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
  const { StatusTag } = await importWeb<{ StatusTag: any }>('features/chat/ToolInvocationPanel');

  const entries = [
    entry({ role: 'user', text: '测试对齐' }),
    entry({ role: 'assistant', text: '首段回复。' }),
    entry({ kind: 'pi.tool-result', role: 'tool', toolName: 'bash', text: 'ok', durationMs: 25 }),
    entry({ role: 'assistant', text: '同轮后续回复。' }),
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

  // hideHeader 行不再使用 -mx-2 + pl-[3.25rem] 把 hover 灰框拉到头像空列
  assert.match(html, /data-turn-continuation="true"[^>]*class="[^"]*ml-9 -mr-2 px-2 py-0\.5/);
  assert.equal(html.includes('pl-[3.25rem]'), false);

  // ProcessStepGroup 折叠栏弱化为低对比轨迹条，StatusTag subtle 模式下「完成」使用柔和中性样式
  const subtleDone = await renderUi(h(StatusTag, { status: 'done', subtle: true }));
  assert.match(subtleDone, /完成/);
  assert.equal(subtleDone.includes('text-emerald-700'), false);

  const subtleFailed = await renderUi(h(StatusTag, { status: 'done', failed: true, subtle: true }));
  assert.match(subtleFailed, /失败/);
  assert.match(subtleFailed, /text-rose-700/);

  const pgHtml = await renderUi(
    h(ProcessStepGroup, {
      group: {
        id: 'g1',
        thinkingCount: 0,
        toolCount: 1,
        failedCount: 0,
        toolLabels: ['执行本地命令'],
        items: [{ key: 't1', kind: 'tool', toolName: 'bash', text: 'ok', status: 'done', durationMs: 25 }],
      },
    }),
  );
  assert.match(pgHtml, /text-\[11\.5px\] text-\[var\(--text-muted\)\]/);
  assert.equal(pgHtml.includes('text-emerald-700'), false);
});

test('telemetry-only assistant entry renders footer badges alone without blank bubble/avatar, and renders nothing without badges', async () => {
  const entries = [
    entry({ role: 'user', text: '帮我查一下' }),
    entry({ kind: 'app.acp-tool', role: 'tool', toolName: 'read', text: 'ok' }),
    entry({
      kind: 'app.acp-reply',
      role: 'assistant',
      text: '',
      telemetry: { durationMs: 1200, ttftMs: 420, toolCallCount: 2 },
    }),
  ];

  const withBadges = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      extensions: [perfMetricsExt],
      onReply: () => {},
      onSelectBot: () => {},
    }),
  );
  assert.match(withBadges, /data-telemetry-only="true"/);
  assert.match(withBadges, /data-ext-message-footer=""/);
  assert.match(withBadges, /首字/);
  assert.match(withBadges, /工具/);
  assert.equal(withBadges.includes('msg-actions-float-bot'), false);
  // 纯 footer 行不画额外头像与时间头
  const telemetryChunk = withBadges.slice(withBadges.indexOf('data-telemetry-only="true"'));
  assert.equal(telemetryChunk.includes('msg-row-hover'), false);
  assert.equal(telemetryChunk.includes('BotAvatarIcon'), false);
  assert.equal(telemetryChunk.includes(BOT.name), false);

  const withoutBadges = await renderUi(
    h(ChatMessageList, {
      entries,
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      liveState: null,
      showThinking: true,
      showTools: true,
      extensions: [],
      onReply: () => {},
      onSelectBot: () => {},
    }),
  );
  assert.equal(withoutBadges.includes('data-telemetry-only="true"'), false);
  assert.equal(withoutBadges.includes('data-ext-message-footer=""'), false);
});
