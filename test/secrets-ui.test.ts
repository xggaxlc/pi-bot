import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { SecretRequestCard } = await importWeb<{ SecretRequestCard: any }>('features/chat/SecretRequestCard');
const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
const { BotSecretsSection } = await importWeb<{ BotSecretsSection: any }>('components/BotSecretsSection');

const BOT = { id: 'dev', name: 'DevBot' };

test('SecretRequestCard renders pending password input safely and never renders plaintext', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '101',
        keyName: 'OPENAI_API_KEY',
        label: 'OpenAI API Key',
        reason: '需要调用模型接口生成测试报告',
        status: 'pending',
        createdAt: 1_700_000_000_000,
      },
      showId: true,
    }),
  );

  assert.match(html, /data-secret-request-card=""/);
  assert.match(html, /data-secret-request-status="pending"/);
  assert.match(html, /OpenAI API Key/);
  assert.match(html, /OPENAI_API_KEY/);
  assert.match(html, /需要调用模型接口生成测试报告/);
  assert.match(html, /#101/);
  assert.match(html, /type="password"/);
  assert.match(html, /autocomplete="new-password"/i);
  assert.match(html, /spellcheck="false"/i);
  assert.match(html, /安全提交/);
  assert.match(html, /拒绝/);
  assert.match(html, /显示凭据/);
  assert.match(html, /仅存于本机隔离凭据库/);
  assert.doesNotMatch(html, /加密保存/);
});

test('SecretRequestCard renders resolved provided and declined states without password input', async () => {
  const providedHtml = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '102',
        keyName: 'NPM_TOKEN',
        label: 'npm 发布令牌',
        reason: '发布包到私有仓库',
        status: 'provided',
        createdAt: 1_700_000_000_000,
        resolvedAt: 1_700_000_005_000,
      },
    }),
  );
  assert.match(providedHtml, /data-secret-request-status="provided"/);
  assert.match(providedHtml, /已安全保存凭据/);
  assert.match(providedHtml, /NPM_TOKEN/);
  assert.doesNotMatch(providedHtml, /type="password"/);
  assert.doesNotMatch(providedHtml, /安全提交/);

  const declinedHtml = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '103',
        keyName: 'PROD_DB_PASS',
        label: '生产库密码',
        reason: '检查数据',
        status: 'declined',
        createdAt: 1_700_000_000_000,
        resolvedAt: 1_700_000_006_000,
      },
    }),
  );
  assert.match(declinedHtml, /data-secret-request-status="declined"/);
  assert.match(declinedHtml, /已拒绝提供凭据/);
  assert.match(declinedHtml, /PROD_DB_PASS/);
  assert.doesNotMatch(declinedHtml, /type="password"/);
});

test('ChatEntryRow renders role=secret-request via SecretRequestCard', async () => {
  const html = await renderUi(
    h(ChatEntryRow, {
      entry: {
        id: '201',
        conversationId: 'conv-1',
        kind: 'app.secret-request',
        role: 'secret-request',
        text: '',
        ts: 1_700_000_000_000,
        seq: 1,
        secretRequest: {
          id: '201',
          keyName: 'GH_TOKEN',
          label: 'GitHub Token',
          reason: '读取仓库 PR 信息',
          status: 'pending',
          createdAt: 1_700_000_000_000,
        },
      },
      activeBot: BOT,
      allBots: [BOT],
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.match(html, /data-secret-request-card=""/);
  assert.match(html, /GitHub Token/);
  assert.match(html, /GH_TOKEN/);
});

test('BotSecretsSection renders safe vault form without nested <form> tag', async () => {
  const html = await renderUi(h(BotSecretsSection, { botId: 'dev', active: false }));
  assert.match(html, /隔离凭据库/);
  assert.match(html, /type="password"/);
  assert.match(html, /autocomplete="new-password"/i);
  assert.match(html, /spellcheck="false"/i);
  assert.match(html, /保存凭据/);
  assert.doesNotMatch(html, /<form[\s>]/i);
});

test('EditBotModal, ChatEntryRow, and useAppEvents are wired to secrets components and SSE', () => {
  const modalSource = readWebSource('components/EditBotModal.tsx') + '\n' + readWebSource('features/bot-editor/SecuritySkillsTab.tsx');
  assert.match(modalSource, /SecuritySkillsTab/);
  assert.match(modalSource, /BotSecretsSection/);

  const rowSource = readWebSource('features/chat/ChatEntryRow.tsx');
  assert.match(rowSource, /SecretRequestCard/);
  assert.match(rowSource, /secret-request/);

  const sseSource = readWebSource('app/useAppEvents.ts');
  assert.match(sseSource, /secret_request_resolved/);

  const cardSource = readWebSource('features/chat/SecretRequestCard.tsx');
  assert.match(cardSource, /conflictReq/);

  const sectionSource = readWebSource('components/BotSecretsSection.tsx');
  assert.match(sectionSource, /\}, \[botId, active\]\);/);
});
