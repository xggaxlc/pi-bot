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
  // 凭据框走统一的 SecretInput：不是 password 框（否则浏览器会存/填密码），打码 + 三家忽略属性齐全
  const inputTag = html.match(/<input\b[^>]*data-secret-input[^>]*>/)?.[0] ?? '';
  assert.ok(inputTag, '凭据卡应渲染 SecretInput');
  assert.match(inputTag, /type="text"/);
  assert.doesNotMatch(inputTag, /type="password"/);
  assert.match(inputTag, /-webkit-text-security:\s*disc/i);
  assert.match(inputTag, /autocomplete="off"/i);
  assert.match(inputTag, /autocorrect="off"/i);
  assert.match(inputTag, /autocapitalize="off"/i);
  assert.match(inputTag, /spellcheck="false"/i);
  assert.match(inputTag, /data-1p-ignore="true"/);
  assert.match(inputTag, /data-lpignore="true"/);
  assert.match(inputTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示凭据"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, '凭据卡应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
  assert.doesNotMatch(html, /type="password"/);
  assert.match(html, /安全提交/);
  assert.match(html, /拒绝/);
  assert.match(html, /显示凭据/);
  assert.match(html, /<h4[^>]*>OpenAI API Key<\/h4>/);
  assert.match(html, /<code[^>]*>.*OPENAI_API_KEY.*<\/code>/);
  assert.match(html, /仅存于本机隔离凭据库/);
  assert.doesNotMatch(html, /加密保存/);
});

test('SecretRequestCard renders keyName as heading when label is omitted and handles absent reason', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '101b',
        keyName: 'DEPLOY_SSH_PASSPHRASE',
        status: 'pending',
        createdAt: 1_700_000_000_000,
      },
    }),
  );
  assert.match(html, /<h4[^>]*>.*DEPLOY_SSH_PASSPHRASE.*<\/h4>/);
  assert.match(html, /待输入/);
  assert.match(html, /仅存于本机隔离凭据库/);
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
  const valueTag = html.match(/<input\b[^>]*aria-label="凭据值"[^>]*>/)?.[0] ?? '';
  assert.ok(valueTag, '凭据值输入框缺失');
  assert.match(valueTag, /type="text"/);
  assert.doesNotMatch(valueTag, /type="password"/);
  assert.match(valueTag, /-webkit-text-security:\s*disc/i);
  assert.match(valueTag, /autocomplete="off"/i);
  assert.match(valueTag, /spellcheck="false"/i);
  assert.match(valueTag, /data-1p-ignore="true"/);
  assert.match(valueTag, /data-lpignore="true"/);
  assert.match(valueTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示凭据值"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, '凭据值应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
  assert.doesNotMatch(html, /type="password"/);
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
