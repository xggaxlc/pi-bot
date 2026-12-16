/**
 * 外部 MCP 接入的界面文案：来源统一显示「外部接入」、不露裸 id、不显示 Bot 头像；
 * 设置页 MCP 分区展示 OAuth 2.1 已授权客户端入口、接入地址与 Claude Code / Codex 示例；
 * 登录后回跳路径只接受同源 `/oauth/authorize?...`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { BotMessageEntryRow, TaskCardEntryRow } = await importWeb<{
  BotMessageEntryRow: any;
  TaskCardEntryRow: any;
}>('features/chat/entry/StructuredEntryRows');
const { describeBotMessage } = await importWeb<{ describeBotMessage: any }>('features/chat/entry/rowModel');
const { describeBotMessageTitle } = await importWeb<{ describeBotMessageTitle: any }>('features/chat/area/chatTitles');
const { McpTabView } = await importWeb<{ McpTabView: any }>('features/settings/McpTab');
const { resolveSafeOAuthReturnPath } = await importWeb<{ resolveSafeOAuthReturnPath: (search: string) => string | null }>(
  'lib/auth',
);
const { EXTERNAL_MCP_SOURCE_ID } = await import('../src/contracts/external-mcp.js');

const BOT = { id: 'bot-target', name: '目标 Bot', title: '测试' };

test('describeBotMessage：外部来源显示「外部接入」，不露裸 id', async () => {
  const info = describeBotMessage(
    { role: 'bot-message', from: EXTERNAL_MCP_SOURCE_ID, to: BOT.id, direction: 'request', text: '你好' } as any,
    BOT.id,
    (id?: string) => (id === BOT.id ? BOT : undefined),
  );
  assert.equal(info.peerName, '外部接入');
  assert.equal(info.peerBot, undefined);
  assert.equal(info.isOutgoing, false);

  const title = describeBotMessageTitle(
    { role: 'bot-message', from: EXTERNAL_MCP_SOURCE_ID, to: BOT.id, direction: 'request', text: '你好' } as any,
    BOT.id,
    (id?: string) => (id === BOT.id ? BOT : undefined),
  );
  assert.ok(title.includes('外部接入'), `弹窗标题必须折算为「外部接入」，实际：${title}`);
  assert.equal(title.includes(EXTERNAL_MCP_SOURCE_ID), false, '弹窗标题不得暴露裸 id');
});

test('BotMessageEntryRow / TaskCardEntryRow：外部来源显示中性文字，不出现裸 id 与 Bot 头像', async () => {
  const messageHtml = await renderUi(
    h(BotMessageEntryRow, {
      entry: {
        id: 'e1',
        conversationId: 'c1',
        kind: 'app.bot-message',
        role: 'bot-message',
        from: EXTERNAL_MCP_SOURCE_ID,
        to: BOT.id,
        direction: 'request',
        text: '外部消息',
        ts: 1000,
        seq: 1,
      },
      activeBotId: BOT.id,
      allBots: [BOT],
    }),
  );
  assert.ok(messageHtml.includes('外部接入'));
  assert.equal(messageHtml.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(messageHtml.includes('data-avatar-surface'), false, '外部来源不显示 Bot 头像');

  const cardHtml = await renderUi(
    h(TaskCardEntryRow, {
      entry: {
        id: 'e2',
        conversationId: 'c1',
        kind: 'app.task-card',
        role: 'task-card',
        from: EXTERNAL_MCP_SOURCE_ID,
        to: BOT.id,
        cardDirection: 'inbound',
        title: '外部派来的任务',
        taskId: 't1',
        status: 'running',
        ts: 1000,
        seq: 2,
      },
      allBots: [BOT],
    }),
  );
  assert.ok(cardHtml.includes('正在处理来自'));
  assert.ok(cardHtml.includes('外部接入'));
  assert.equal(cardHtml.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(cardHtml.includes('data-avatar-surface'), false);
});

test('WorkCard：inbound 外部来源显示「来自 外部接入」与中性图标，不露裸 id 不显示 Bot 头像', async () => {
  const html = await renderUi(
    h(WorkCard, {
      card: {
        taskId: 't1',
        title: '外部任务',
        direction: 'inbound',
        peerBotId: EXTERNAL_MCP_SOURCE_ID,
        status: 'running',
        latest: '正在处理',
        stages: [],
        decisions: [],
      },
      allBots: [BOT],
    }),
  );
  assert.ok(html.includes('来自'));
  assert.ok(html.includes('外部接入'));
  assert.equal(html.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(html.includes('data-avatar-surface'), false);
});

test('McpTabView：包含「外部接入（MCP）」OAuth 授权管理、接入地址与 Claude Code / Codex 示例', async () => {
  const html = await renderUi(
    h(McpTabView, {
      servers: [],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: () => {},
      onAdd: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onTest: () => {},
      onToggleTools: () => {},
      secrets: [],
      secretsLoading: false,
    }),
  );
  assert.ok(html.includes('外部接入（MCP）'));
  assert.ok(html.includes('https://&lt;host&gt;/mcp') || html.includes('https://<host>/mcp'));
  assert.ok(html.includes('Claude Code'));
  assert.ok(html.includes('Codex'));
  assert.ok(html.includes('claude mcp add --transport http pi-bot'));
  assert.ok(html.includes('list_bots'));
  assert.ok(html.includes('external-mcp-clients'));
  assert.ok(html.includes('external-mcp-copy-endpoint'));
  assert.ok(html.includes('external-mcp-claude-example'));
  assert.ok(html.includes('external-mcp-codex-example'));
  assert.equal(html.includes('external-mcp-create'), false, '不再有新建静态令牌按钮');
  assert.equal(html.includes('pbm_'), false, '不再有静态令牌示例');
});

test('resolveSafeOAuthReturnPath：只放行同源 /oauth/authorize 回跳', () => {
  assert.equal(
    resolveSafeOAuthReturnPath('?next=%2Foauth%2Fauthorize%3Fclient_id%3Dabc%26state%3D1'),
    '/oauth/authorize?client_id=abc&state=1',
  );
  assert.equal(resolveSafeOAuthReturnPath('?next=//evil.com/oauth/authorize'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=https://evil.com/oauth/authorize'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=/api/bots'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=/oauth/authorize\\@evil.com'), null);
  assert.equal(resolveSafeOAuthReturnPath(''), null);
});
